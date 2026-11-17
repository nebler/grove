// What one request, or one call, may make grove do. Everything untrusted input reaches is charged
// here before it is done: made once per request from the limits, at the door (gitHttp, or the
// host calling a Repository method), and passed to every parser and read below it as a required
// parameter, so no path runs without one. guarantees.md §2 lists each counter.
import { LimitError } from "./errors.js";
import type { Limits } from "./seams.js";

export type Kind =
  /** Bytes of input held: a request's body after gunzip, a commit's input, a copy's page. */
  | "body"
  /** pkt-lines read, flushes and empty ones too. */
  | "lines"
  /** Bytes of pkt-lines read: a push's ref update commands, a fetch's commands. */
  | "commands"
  /** A push's pack entries, by the count its header claims. */
  | "objects"
  /** Bytes inflated: pack entries, deltas' results, and every stored object a call inflates. */
  | "inflate"
  /** Bytes of stored (compressed) objects and deltas read. */
  | "read"
  /** Bytes of .gitmodules and .gitattributes parsed, not checked before. */
  | "special"
  /** Bytes of commits and tags read below the refs, looking for a fetch's wants and haves. */
  | "reach"
  /** Tree entries a call parses, again as a diff revisits them, and commits a log walks. */
  | "entries"
  /** Refs read a page at a time: an advertisement, ls-refs, a fetch's walks from the refs. */
  | "refs";

export type Allowance = Record<Kind, number>;

const mib = (n: number) => `${n / 2 ** 20} MiB`;

const SAY: Record<Kind, (limit: number) => string> = {
  body: (l) => `the request is over the limit of ${mib(l)}`,
  lines: (l) => `over ${l} pkt-lines`,
  commands: (l) => `ref updates over ${l / 1024} KiB`,
  objects: (l) => `over the limit of ${l} objects in one push`,
  inflate: (l) => `the request inflates to over ${mib(l)}`,
  read: (l) => `the request reads over ${mib(l)} stored`,
  special: (l) => `over ${mib(l)} of .gitmodules and .gitattributes to check`,
  reach: (l) => `over ${mib(l)} of commits and tags to look through`,
  entries: (l) => `over ${l} tree entries or commits to visit`,
  refs: (l) => `over ${l} refs to read`,
};

export class Budget {
  readonly #limit: Allowance;
  readonly #left: Allowance;

  constructor(allowance: Allowance) {
    this.#limit = { ...allowance };
    this.#left = { ...allowance };
  }

  /** Takes `n` of `kind`, or throws LimitError and takes nothing. NaN never fits. */
  charge(kind: Kind, n: number): void {
    if (!this.take(kind, n)) throw new LimitError(SAY[kind](this.#limit[kind]));
  }

  /** Takes `n` of `kind` if it fits; false, taking nothing, if it doesn't. */
  take(kind: Kind, n: number): boolean {
    if (!(n >= 0 && n <= this.#left[kind])) return false;

    this.#left[kind] -= n;

    return true;
  }

  left(kind: Kind): number {
    return this.#left[kind];
  }
}

/** pkt-lines one request may hold: 150,000 haves fit, and each line costs a view and a string. */
export const MAX_LINES = 1 << 18;

/** What a push inflates and reads in all: its pack's objects and deltas, then its connectivity walk. */
export const INFLATE_BYTES = 1 << 30;

/** A fetch's commands: its wants and haves, a few MiB even for a repository with many refs. */
export const NEGOTIATION_BYTES = 8 << 20;

/** What a fetch inflates (its planning) and reads (its pack): a clone of a repository up to this. */
export const FETCH_BYTES = 2 ** 32;

/** Special files a call parses that weren't checked before: their verdicts are kept. */
export const SPECIAL_BYTES = 64 << 20;

/**
 * How far below the refs a want or have is looked for. One no ref reaches (a deleted branch's
 * commit, until gc) would otherwise cost a walk of the whole history; past this it counts as
 * unreachable. 256 MiB is about a million commits.
 */
export const REACH_BYTES = 256 << 20;

/** Tree entries a diff visits, or commits a log walks: a diff of a 100,000-file tree against an empty one fits. */
export const MAX_ENTRIES = 250_000;

/** Refs one request reads: each name is at most 4 KiB, so at most 4 GiB of names, as a fetch's `read`. */
export const MAX_REFS = 1 << 20;

const NONE: Allowance = { body: 0, lines: 0, commands: 0, objects: 0, inflate: 0, read: 0, special: 0, reach: 0, entries: 0, refs: 0 };

/** A push over git's HTTP. */
export const pushBudget = (l: Limits) => new Budget({
  ...NONE, body: l.maxPushBytes, lines: MAX_LINES, commands: l.maxRefBytes, objects: l.maxObjects,
  inflate: INFLATE_BYTES, read: INFLATE_BYTES, special: SPECIAL_BYTES,
});

/** A fetch (or ls-refs) over git's HTTP. */
export const fetchBudget = () => new Budget({
  ...NONE, body: NEGOTIATION_BYTES, lines: MAX_LINES, commands: NEGOTIATION_BYTES, inflate: FETCH_BYTES, read: FETCH_BYTES, reach: REACH_BYTES, refs: MAX_REFS,
});

/**
 * A host's call: the file API, `updateRefs` (its moves as a push's ref updates: `commands`), the
 * refs, a copy's page. Its input may be a user's: a host makes one for each request it serves.
 */
export const callBudget = (l: Limits) => new Budget({
  ...NONE, body: l.maxPushBytes, commands: l.maxRefBytes, inflate: INFLATE_BYTES, read: INFLATE_BYTES, special: SPECIAL_BYTES, reach: REACH_BYTES,
  entries: MAX_ENTRIES, refs: MAX_REFS,
});

/**
 * Unbounded: only for the store's own jobs over the whole repository, never a request's: gc, a
 * fork's seal, a copy's export and its last step (the source checked it all). Each still reads a run at a time.
 */
export const unboundedJob = () => new Budget({
  body: Infinity, lines: Infinity, commands: Infinity, objects: Infinity, inflate: Infinity, read: Infinity, special: Infinity, reach: Infinity, entries: Infinity, refs: Infinity,
});
