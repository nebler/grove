// What one request may make grove do: the one place untrusted work is bounded. A meter is made
// at the door (gitHttp, or a Repository method) and carried by the request's Db (db.ts), whose
// reads charge it before they read. Three counters:
// - bytes: what a request reads or inflates, and each body a push's check walks in memory;
// - items: what it takes one by one (pkt-lines, refs, ids, the file API's tree entries, a diff's
//   entries, commits of a log);
// - reach: how far below the refs a fetch looks for a want or a have. Running out of reach is
//   not an error: what wasn't found counts as not reached.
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

  /**
   * A meter of its own with this one's limits and what this one has left now: for a second
   * reading under GROVE_FORMAT=both (format/switch/check.ts), which must not charge the request again,
   * and whose refusal must say the request's limit in the request's words.
   */
  copy(): Meter {
    const m = new Meter(this.#limit);

    for (const c of ["bytes", "items", "reach"] as const) m.#left[c] = this.#left[c];

    return m;
  }

  /**
   * The LimitError `charge` throws when `c` runs out, for work that was counted against what this
   * meter had left by a reader that refused it itself (the Rust's, given `left("bytes")` as its
   * total): the request is told the same words whoever counted.
   */
  exhausted(c: Counter, cause: Error): LimitError {
    return new LimitError(SAY[c](this.#limit[c]), { cause });
  }
}

/** A push: its pack inflated (each entry twice, and each delta's result), its thin-pack bases and the bodies its graph check walks. */
const PUSH_BYTES = 1 << 30;

/** A fetch: its planning and its pack, a clone of a repository up to this. */
const FETCH_BYTES = 2 ** 32;

/**
 * How far below the refs a want or have is looked for: about a million commits. One no ref
 * reaches (a deleted branch's commit, until gc) would otherwise cost a walk of the whole history.
 */
const REACH_BYTES = 256 << 20;

/** A push's pkt-lines, and a host call's items: a diff of a tree of 100,000 files against an empty one fits. */
const ITEMS = 1 << 18;

/** A fetch's refs (each name at most 4 KiB) and pkt-lines (150,000 haves fit). */
const FETCH_ITEMS = 1 << 20;

export const pushMeter = () => new Meter({ bytes: PUSH_BYTES, items: ITEMS, reach: 0 });

export const fetchMeter = () => new Meter({ bytes: FETCH_BYTES, items: FETCH_ITEMS, reach: REACH_BYTES });

/** A host's call (the file API, ref moves): its input may be a user's. */
export const callMeter = () => new Meter({ bytes: PUSH_BYTES, items: ITEMS, reach: 0 });

/**
 * A host's read that returns a body whole (`read`, `readBlob`, `readCommit`, `readTree`): the
 * caller buffers what it gets, so an object over this is refused from its stored size, before
 * it is inflated. A `log`'s returned commits are held to the same size together (history.ts). Twice
 * Cloudflare's file limit, so the trees on a path's way fit beside the largest file a push stores.
 */
export const READ_BYTES = 64 << 20;

export const readMeter = () => new Meter({ bytes: READ_BYTES, items: ITEMS, reach: 0 });

/** The store's own jobs over the whole repository (gc, a fork's seal), never a request's. */
export const unmetered = () => new Meter({ bytes: Infinity, items: Infinity, reach: Infinity });
