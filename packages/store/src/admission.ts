import { PUSHED_BODY_BYTES } from "./connected.js";
import { CHECK_BYTES } from "./format/checked.js";
import { BASE_BYTES, STEP_BYTES } from "./format/ingest.js";
import { GC_WALK_BYTES } from "./format/marked.js";
import { WALK_BYTES } from "./format/reached.js";
import { SELECT_BYTES } from "./format/selected.js";
import { PLAN_BYTES } from "./gc.js";
import { BATCH_BYTES } from "./receive.js";
import type { Limits } from "./seams.js";
import { RUN_BYTES } from "./sql.js";

export type Release = () => void;

export type AdmissionKind = "push" | "fetch" | "gc" | "commit" | "updateRefs" | "clone";

/** The most a fetch's body may hold: its wants and haves, a few MiB even for a repository with many refs. */
export const NEGOTIATION_BYTES = 8 << 20;

// How long gc waits for the requests under way before it answers "deferred": well inside a host's
// action timeout (RivetKit's default is 60 s), so gc itself has the rest.
export const GC_WAIT_MS = 15_000;

// A fetch whose pack nobody reads for this long is aborted, so that its share doesn't keep gc waiting.
export const STREAM_IDLE_MS = 30_000;

const REQUEST_WAIT_MS = 10_000;
const DRAIN_DEADLINE_MS = 5_000;
const FETCH_BODY_TIMEOUT_MS = 10_000;
const PUSH_BODY_TIMEOUT_MS = 8 * 60_000;
const PUSH_IDLE_TIMEOUT_MS = 30_000;
const CLONE_IDLE_MARGIN_MS = 5_000;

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
}

export function worstCase(kind: AdmissionKind, limits: Limits): number {
  checkAdmissionLimits(limits);

  switch (kind) {
    case "push":
      return 2 * limits.maxPushBytes + BASE_BYTES + PUSHED_BODY_BYTES + CHECK_BYTES + STEP_BYTES + BATCH_BYTES;
    case "fetch":
      return NEGOTIATION_BYTES + Math.max(WALK_BYTES, SELECT_BYTES + RUN_BYTES);
    case "gc":
      return GC_WALK_BYTES + PLAN_BYTES;
    case "commit":
      return limits.maxPushBytes + CHECK_BYTES;
    case "updateRefs":
      return CHECK_BYTES + limits.maxRefBytes;
    case "clone":
      return worstCase("fetch", limits) + worstCase("push", limits);
  }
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
    this.cloneWaitMs = opts.cloneWaitMs ?? Math.max(0, STREAM_IDLE_MS - CLONE_IDLE_MARGIN_MS);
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
    return this.#enterRaw(bytes, waitMs, () => this.#releaser(bytes));
  }

  enterSplit(firstBytes: number, secondBytes: number, waitMs = this.requestWaitMs): Promise<[Release, Release] | null> {
    if (!Number.isFinite(firstBytes) || firstBytes < 0 || !Number.isFinite(secondBytes) || secondBytes < 0) {
      return Promise.reject(new RangeError(`invalid split reservation size: ${firstBytes}, ${secondBytes}`));
    }

    return this.#enterRaw(firstBytes + secondBytes, waitMs, () => [this.#releaser(firstBytes), this.#releaser(secondBytes)]);
  }

  #enterRaw<T>(bytes: number, waitMs: number, make: () => T): Promise<T | null> {
    if (!Number.isFinite(bytes) || bytes < 0) return Promise.reject(new RangeError(`invalid reservation size: ${bytes}`));

    if (bytes > this.budget) return Promise.resolve(null);

    if (this.#queue.length === 0 && this.#used + bytes <= this.budget) {
      this.#used += bytes;

      return Promise.resolve(make());
    }

    if (!(waitMs > 0)) return Promise.resolve(null);

    return new Promise((resolve) => {
      const waiter: Waiter = {
        bytes,
        grant: () => {
          clearTimeout(timer);
          resolve(make());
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
