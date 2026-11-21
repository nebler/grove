import { MAX_RESERVATION } from "./body.js";
import { PUSHED_BODY_BYTES } from "./connected.js";
import { CHECK_BYTES } from "./format/checked.js";
import { BASE_BYTES, STEP_BYTES } from "./format/ingest.js";
import { GC_WALK_BYTES } from "./format/marked.js";
import { SELECT_BYTES } from "./format/selected.js";
import { PLAN_BYTES } from "./gc.js";
import { BATCH_BYTES } from "./receive.js";
import type { Limits } from "./seams.js";
import { RUN_BYTES } from "./sql.js";

export type Release = () => void;

export type AdmissionKind = "push" | "fetch" | "gc" | "commit" | "updateRefs";

export const REQUEST_WAIT_MS = 10_000;
export const CLONE_WAIT_MS = 25_000;
export const GC_WAIT_MS = 15_000;

export interface AdmissionOptions {
  requestWaitMs?: number;
  cloneWaitMs?: number;
  gcWaitMs?: number;
}

interface Waiter {
  bytes: number;
  grant: (release: Release) => void;
}

const bodyLimit = (limit: number) => (Number.isFinite(limit) ? limit : MAX_RESERVATION);

export function worstCase(kind: AdmissionKind, limits: Limits): number {
  switch (kind) {
    case "push":
      return 2 * bodyLimit(limits.maxPushBytes) + BASE_BYTES + PUSHED_BODY_BYTES + CHECK_BYTES + STEP_BYTES + BATCH_BYTES;
    case "fetch":
      return SELECT_BYTES + RUN_BYTES;
    case "gc":
      return GC_WALK_BYTES + PLAN_BYTES;
    case "commit":
      return bodyLimit(limits.maxPushBytes) + CHECK_BYTES;
    case "updateRefs":
      return CHECK_BYTES + (Number.isFinite(limits.maxRefBytes) ? limits.maxRefBytes : 0);
  }
}

export class Admission {
  readonly budget: number;
  readonly requestWaitMs: number;
  readonly cloneWaitMs: number;
  readonly gcWaitMs: number;
  #used = 0;
  readonly #queue: Waiter[] = [];

  constructor(budgetBytes: number, opts: AdmissionOptions = {}) {
    if (!Number.isFinite(budgetBytes) || budgetBytes < 0) throw new RangeError(`invalid admission budget: ${budgetBytes}`);

    this.budget = budgetBytes;
    this.requestWaitMs = opts.requestWaitMs ?? REQUEST_WAIT_MS;
    this.cloneWaitMs = opts.cloneWaitMs ?? CLONE_WAIT_MS;
    this.gcWaitMs = opts.gcWaitMs ?? GC_WAIT_MS;
  }

  get used(): number {
    return this.#used;
  }

  get waiting(): number {
    return this.#queue.length;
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
        grant: (release) => {
          clearTimeout(timer);
          resolve(release);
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
      next.grant(this.#releaser(next.bytes));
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
