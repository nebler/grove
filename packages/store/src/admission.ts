import { BASE_BYTES, CHECK_BYTES, EDIT_BYTES, EXISTING_TREE_BYTES, MAX_COMMIT_PATHS, READ_HELD_PER_BYTE, STAGED_FILE_BYTES, TIP_READ_BYTES, TREE_READ_BYTES, deflateBound, fileLimit, CLONE_WAIT_MS, DRAIN_DEADLINE_MS, FETCH_BODY_TIMEOUT_MS, GC_PLAN_BYTES, GC_WAIT_MS, GC_WALK_BYTES, NEGOTIATION_BYTES, PACK_INDEX_ENTRY_BYTES, PUSHED_BODY_BYTES, PUSH_BATCH_BYTES, PUSH_BODY_TIMEOUT_MS, PUSH_HELD_BYTES, PUSH_IDLE_TIMEOUT_MS, PUSH_OBJECTS_IN_FLIGHT, REQUEST_WAIT_MS, RUN_BYTES, SELECT_BYTES, SINGLE_BODY_BUFFER_BYTES, STEP_BYTES, WALK_BYTES } from "./limits.js";
import type { CommitSize } from "./commit.js";
import type { Limits } from "./seams.js";

export type Release = () => void;

export type AdmissionKind = "push" | "unbundle" | "fetch" | "gc" | "commit" | "updateRefs" | "clone";

export interface AdmissionOptions {
  requestWaitMs?: number;
  cloneWaitMs?: number;
  gcWaitMs?: number;
  drainMs?: number;
  fetchBodyMs?: number;
  pushBodyMs?: number;
  pushIdleMs?: number;
}

interface Waiter {
  bytes: number;
  grant: () => void;
}

export function checkAdmissionLimits(limits: Limits): void {
  if (!Number.isFinite(limits.maxPushBytes) || limits.maxPushBytes < 0) {
    throw new RangeError(`admission requires a finite non-negative limits.maxPushBytes, got ${limits.maxPushBytes}`);
  }

  if (!Number.isFinite(limits.maxRefBytes) || limits.maxRefBytes < 0) {
    throw new RangeError(`admission requires a finite non-negative limits.maxRefBytes, got ${limits.maxRefBytes}`);
  }

  if (!Number.isFinite(limits.maxObjects) || limits.maxObjects < 0) {
    throw new RangeError(`admission requires a finite non-negative limits.maxObjects, got ${limits.maxObjects}`);
  }

  if (!Number.isFinite(limits.maxFileBytes) || limits.maxFileBytes < 0) {
    throw new RangeError(`admission requires a finite non-negative limits.maxFileBytes, got ${limits.maxFileBytes}`);
  }
}

const bodyBytes = (max: number) => (max <= SINGLE_BODY_BUFFER_BYTES ? max : 2 * max);

export function worstCase(kind: AdmissionKind, limits: Limits): number {
  checkAdmissionLimits(limits);

  switch (kind) {
    case "push":
      return limits.maxRefBytes + PUSH_HELD_BYTES + limits.maxObjects * PACK_INDEX_ENTRY_BYTES + BASE_BYTES + PUSH_OBJECTS_IN_FLIGHT * limits.maxFileBytes
        + STEP_BYTES + PUSHED_BODY_BYTES + CHECK_BYTES + RUN_BYTES;
    case "unbundle":
      return worstCase("push", limits) + bodyBytes(limits.maxPushBytes);
    case "fetch":
      return NEGOTIATION_BYTES + Math.max(WALK_BYTES, SELECT_BYTES + RUN_BYTES);
    case "gc":
      return GC_WALK_BYTES + GC_PLAN_BYTES;
    case "commit":
      return commitReservation({ declared: limits.maxPushBytes, staging: MAX_COMMIT_PATHS * STAGED_FILE_BYTES, largest: fileLimit(limits.maxFileBytes), newState: EDIT_BYTES }, limits);
    case "updateRefs":
      return CHECK_BYTES + limits.maxRefBytes;
    case "clone":
      return worstCase("fetch", limits) + worstCase("unbundle", limits);
  }
}

export const editBudget = (size: CommitSize) => Math.min(EDIT_BYTES, 2 * (size.newState + EXISTING_TREE_BYTES));

const compressing = (bytes: number) => bytes + 2 * deflateBound(bytes);

export function commitReservation(size: CommitSize, limits: Limits): number {
  checkAdmissionLimits(limits);

  const largest = Math.min(size.largest, fileLimit(limits.maxFileBytes));
  const edit = editBudget(size);
  const tip = READ_HELD_PER_BYTE * TIP_READ_BYTES;
  const written = edit + Math.max(READ_HELD_PER_BYTE * TREE_READ_BYTES, 2 * PUSH_BATCH_BYTES + compressing(largest));
  const checked = edit + READ_HELD_PER_BYTE * Math.max(RUN_BYTES, largest, Math.ceil(edit / 4));

  return size.declared + size.staging + Math.max(tip, written, checked);
}

export function minBudget(limits: Limits): number {
  return worstCase("clone", limits) + worstCase("fetch", limits);
}

export class Admission {
  readonly budget: number;
  readonly requestWaitMs: number;
  readonly cloneWaitMs: number;
  readonly gcWaitMs: number;
  readonly drainMs: number;
  readonly fetchBodyMs: number;
  readonly pushBodyMs: number;
  readonly pushIdleMs: number;
  #used = 0;
  readonly #queue: Waiter[] = [];

  constructor(budgetBytes: number, opts: AdmissionOptions = {}) {
    if (!Number.isFinite(budgetBytes) || budgetBytes < 0) throw new RangeError(`invalid admission budget: ${budgetBytes}`);

    this.budget = budgetBytes;
    this.requestWaitMs = opts.requestWaitMs ?? REQUEST_WAIT_MS;
    this.cloneWaitMs = opts.cloneWaitMs ?? CLONE_WAIT_MS;
    this.gcWaitMs = opts.gcWaitMs ?? GC_WAIT_MS;
    this.drainMs = opts.drainMs ?? DRAIN_DEADLINE_MS;
    this.fetchBodyMs = opts.fetchBodyMs ?? FETCH_BODY_TIMEOUT_MS;
    this.pushBodyMs = opts.pushBodyMs ?? PUSH_BODY_TIMEOUT_MS;
    this.pushIdleMs = opts.pushIdleMs ?? PUSH_IDLE_TIMEOUT_MS;
  }

  get used(): number {
    return this.#used;
  }

  enter(bytes: number, waitMs = this.requestWaitMs): Promise<Release | null> {
    if (!Number.isFinite(bytes) || bytes < 0) return Promise.reject(new RangeError(`invalid reservation size: ${bytes}`));

    if (bytes > this.budget) return Promise.resolve(null);

    if (this.#queue.length === 0 && this.#used + bytes <= this.budget) {
      this.#used += bytes;

      return Promise.resolve(this.#releaser(bytes));
    }

    if (!(waitMs > 0)) return Promise.resolve(null);

    return new Promise((resolve) => {
      const waiter: Waiter = {
        bytes,
        grant: () => {
          clearTimeout(timer);
          resolve(this.#releaser(bytes));
        },
      };

      const timer = waitMs === Infinity ? undefined : setTimeout(() => {
        const index = this.#queue.indexOf(waiter);

        if (index < 0) return;

        this.#queue.splice(index, 1);
        resolve(null);
        this.#serve();
      }, waitMs);

      this.#queue.push(waiter);
      this.#serve();
    });
  }

  #serve() {
    while (this.#queue.length > 0) {
      const next = this.#queue[0];

      if (next === undefined || this.#used + next.bytes > this.budget) return;

      this.#queue.shift();
      this.#used += next.bytes;
      next.grant();
    }
  }

  #releaser(bytes: number): Release {
    let held = true;

    return () => {
      if (!held) return;

      held = false;
      this.#used -= bytes;
      this.#serve();
    };
  }
}
