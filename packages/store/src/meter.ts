// What one request may make grove do. Made at the door (gitHttp, or a Repository method) and
// carried by the request's Db (db.ts), whose reads charge it before they read: bytes a request
// reads or inflates, and items it walks (pkt-lines, refs, tree entries, commits). `reach` is the
// one counter whose end is not an error: past it, a fetch's want or have counts as not reached.
import { LimitError } from "./errors.js";

export type Counter = "bytes" | "items" | "reach";

export type Allowance = Record<Counter, number>;

const mib = (n: number) => `${n / 2 ** 20} MiB`;

const SAY: Record<Counter, (limit: number) => string> = {
  bytes: (l) => `the request inflates to over ${mib(l)}`,
  items: (l) => `over ${l} pkt-lines, refs, tree entries or commits`,
  reach: (l) => `over ${mib(l)} of commits and tags to look through`,
};

export class Meter {
  readonly #limit: Allowance;
  readonly #left: Allowance;

  constructor(allowance: Allowance) {
    this.#limit = { ...allowance };
    this.#left = { ...allowance };
  }

  /** Takes `n`, or throws LimitError and takes nothing. NaN never fits. */
  charge(c: Counter, n: number): void {
    if (!this.take(c, n)) throw new LimitError(SAY[c](this.#limit[c]));
  }

  /** Takes `n` if it fits; false, taking nothing, if it doesn't. */
  take(c: Counter, n: number): boolean {
    if (!(n >= 0 && n <= this.#left[c])) return false;

    this.#left[c] -= n;

    return true;
  }

  left(c: Counter): number {
    return this.#left[c];
  }
}

/** A push: its pack inflated (each byte twice, deltas' results too), thin bases and its connectivity walk read. */
const PUSH_BYTES = 1 << 30;

/** A fetch: its planning and its pack, a clone of a repository up to this. */
const FETCH_BYTES = 2 ** 32;

/**
 * How far below the refs a want or have is looked for. One no ref reaches (a deleted branch's
 * commit, until gc) would otherwise cost a walk of the whole history. About a million commits.
 */
const REACH_BYTES = 256 << 20;

/** A push's pkt-lines; a host's call: a diff of a 100,000-file tree against an empty one fits. */
const ITEMS = 1 << 18;

/** A fetch's refs (each name at most 4 KiB) and pkt-lines (150,000 haves fit). */
const FETCH_ITEMS = 1 << 20;

export const pushMeter = () => new Meter({ bytes: PUSH_BYTES, items: ITEMS, reach: 0 });

export const fetchMeter = () => new Meter({ bytes: FETCH_BYTES, items: FETCH_ITEMS, reach: REACH_BYTES });

/** A host's call (the file API, ref moves): its input may be a user's. */
export const callMeter = () => new Meter({ bytes: PUSH_BYTES, items: ITEMS, reach: 0 });

/** The store's own jobs over the whole repository (gc, a fork's seal), never a request's. */
export const unmetered = () => new Meter({ bytes: Infinity, items: Infinity, reach: Infinity });
