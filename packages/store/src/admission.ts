import { BASE_BYTES, CHECK_BYTES, CONTENT_ALLOWANCE_BYTES, STAGED_FILE_BYTES, EDIT_BYTES, EXISTING_TREE_BYTES, DEFAULT_METER_ITEMS, EDITED_ENTRY_BYTES, PUSH_BYTES, READ_HELD_PER_BYTE, TIP_READ_BYTES, TREE_READ_BYTES, deflateBound, fileLimit, CLONE_WAIT_MS, DRAIN_DEADLINE_MS, FETCH_BODY_TIMEOUT_MS, GC_PLAN_BYTES, GC_WAIT_MS, GC_WALK_BYTES, LEAST_ENTRY_BYTES, NEGOTIATION_BYTES, PACK_INDEX_ENTRY_BYTES, PUSH_BATCH_BYTES, PUSH_BODY_TIMEOUT_MS, PUSH_HELD_BYTES, PUSH_IDLE_TIMEOUT_MS, PUSH_OBJECTS_IN_FLIGHT, REQUEST_WAIT_MS, RUN_BYTES, SELECT_BYTES, SINGLE_BODY_BUFFER_BYTES, STEP_BYTES, WALK_BYTES, BASES_AHEAD_BYTES, WHOLE_BASE_BATCH_BYTES } from "./limits.js";
import type { CommitSize } from "./commit.js";
import type { TreesOnPaths } from "./trees.js";
import type { Listing } from "./staged.js";
import type { Limits } from "./seams.js";

export type Release = () => void;

export type AdmissionKind = "push" | "unbundle" | "fetch" | "gc" | "updateRefs" | "clone";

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
        + 2 * Math.max(STEP_BYTES, limits.maxFileBytes) + CHECK_BYTES + RUN_BYTES + BASES_AHEAD_BYTES + WHOLE_BASE_BATCH_BYTES;
    case "unbundle":
      return worstCase("push", limits) + bodyBytes(limits.maxPushBytes);
    case "fetch":
      return NEGOTIATION_BYTES + Math.max(WALK_BYTES, SELECT_BYTES + RUN_BYTES);
    case "gc":
      return GC_WALK_BYTES + GC_PLAN_BYTES;
    case "updateRefs":
      return CHECK_BYTES + limits.maxRefBytes;
    case "clone":
      return worstCase("fetch", limits) + worstCase("unbundle", limits);
  }
}

interface TierBudget {
  edit: number;
  treeBytes: number;
  tipBytes: number;
}

export interface TierOne extends TierBudget {
  name: "one";
}

export interface TierTwo extends TierBudget {
  name: "two";
}

export type Tier = TierOne | TierTwo;

export interface Tiers {
  one: TierOne;
  two: TierTwo;
}

export type Budget = keyof TierBudget;

const compressing = (bytes: number) => bytes + 2 * deflateBound(bytes);

export function commitTiers(size: CommitSize, limits: Limits): Tiers {
  const trees = Math.min(PUSH_BYTES, size.trees * limits.maxFileBytes);

  return {
    one: { name: "one", edit: Math.min(EDIT_BYTES, 2 * (size.newState + EXISTING_TREE_BYTES)), treeBytes: TREE_READ_BYTES, tipBytes: TIP_READ_BYTES },
    two: { name: "two", edit: editing(size.newState, DEFAULT_METER_ITEMS, trees), treeBytes: trees, tipBytes: limits.maxFileBytes },
  };
}

const editing = (newState: number, entries: number, trees: number) => 2 * (newState + entries * EDITED_ENTRY_BYTES + 4 * trees);

export function tierForTrees(size: CommitSize, limits: Limits, seen: TreesOnPaths, treesRefused: boolean): TierTwo {
  const { one, two } = commitTiers(size, limits);
  const trees = Math.min(PUSH_BYTES, seen.bytes + seen.below * limits.maxFileBytes);
  const entries = Math.min(DEFAULT_METER_ITEMS, Math.ceil(trees / LEAST_ENTRY_BYTES));
  const onlyTheRootRead = !treesRefused && seen.opened + seen.below <= 1;
  const read = onlyTheRootRead ? one.treeBytes : (seen.opened + seen.below) * limits.maxFileBytes;

  return { name: "two", edit: Math.min(two.edit, Math.max(one.edit, editing(size.newState, entries, trees))), treeBytes: Math.min(two.treeBytes, read), tipBytes: Math.min(two.tipBytes, one.tipBytes) };
}

export function tierReservation(size: CommitSize, limits: Limits, tier: Tier): number {
  checkAdmissionLimits(limits);

  const maxFile = fileLimit(limits.maxFileBytes);
  const largest = Math.min(size.largest, maxFile);
  const tip = READ_HELD_PER_BYTE * Math.min(tier.tipBytes, limits.maxFileBytes);
  const written = tier.edit + Math.max(READ_HELD_PER_BYTE * Math.min(tier.treeBytes, limits.maxFileBytes), 2 * PUSH_BATCH_BYTES + compressing(largest));
  const checked = tier.edit + READ_HELD_PER_BYTE * Math.max(RUN_BYTES, largest, Math.min(Math.ceil(tier.edit / 4), maxFile));

  return size.declared + size.staging + Math.max(tip, written, checked);
}

export function attemptReservation(size: CommitSize, limits: Limits, tier: Tier): number {
  return tierReservation({ ...size, declared: size.declared + CONTENT_ALLOWANCE_BYTES, largest: Math.max(size.largest, CONTENT_ALLOWANCE_BYTES) }, limits, tier);
}

export function listedReservation(listing: Listing, limits: Limits): number {
  const size = { declared: listing.pathBytes, staging: listing.keys.length * STAGED_FILE_BYTES, trees: listing.trees, largest: 0, newState: listing.newState };

  return attemptReservation(size, limits, commitTiers(size, limits).one);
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
  readonly #held = new WeakMap<Release, { bytes: number }>();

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

  tryEnter(bytes: number): Release | null {
    if (!Number.isFinite(bytes) || bytes < 0) throw new RangeError(`invalid reservation size: ${bytes}`);

    if (this.#queue.length > 0 || this.#used + bytes > this.budget) return null;

    this.#used += bytes;

    return this.#releaser(bytes);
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

  shrink(release: Release, bytes: number): void {
    const held = this.#held.get(release);

    if (held === undefined || !Number.isFinite(bytes) || bytes < 0 || bytes > held.bytes) throw new RangeError(`a reservation can shrink only while held, and only to fewer bytes: ${bytes}`);

    this.#used -= held.bytes - bytes;
    held.bytes = bytes;
    this.#serve();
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
    const held = { bytes };

    const release = () => {
      if (!this.#held.delete(release)) return;

      this.#used -= held.bytes;
      this.#serve();
    };

    this.#held.set(release, held);

    return release;
  }
}
