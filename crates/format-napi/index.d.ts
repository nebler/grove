// The addon's exports, written by hand to match src/lib.rs. An error the core or the addon made
// is an `Error` with the core's `code` (such as `pack.bad_checksum`), `causeCode` when it wraps
// another error, `blame` (whose fault: `input`, `limit` or `host`), `isLimit`, and the core's
// message; a panic in the core is an `Error` whose code
// is `napi.panic`. A value the addon cannot take (a number that is not a whole number from 0 to
// 2^53 - 1, or more than its field holds) is an `Error` whose code is `napi.bad_number`. An
// argument of the wrong type is refused by napi's own glue before the addon sees it: an `Error`
// whose code is napi's status (such as `InvalidArg` or `StringExpected`), with no `blame` and no `isLimit`.
// Bytes in a typed array over a SharedArrayBuffer, which another thread may write, are refused by
// the loader (index.js) at every export that takes bytes: an `Error` whose code is
// `napi.shared_buffer`, blamed on the host, not a limit.

export type Kind = "blob" | "tree" | "commit" | "tag";

/** The id of an object of type `kind` with content `data`: 40 lowercase hex digits. */
export function hashObject(kind: Kind, data: Uint8Array): string;

/** Checks a commit, tree or tag as `git fsck --strict` does; throws the first problem (codes `fsck.*`). A blob passes. */
export function checkObject(kind: Kind, data: Uint8Array): void;

/** The blobs a tree names `.gitmodules` or `.gitattributes` (as any filesystem reads those names), and not as links. Throws `napi.out_of_memory`, blamed on the host, if their list cannot be held. */
export function specialFiles(tree: Uint8Array): { id: string; kind: "gitmodules" | "gitattributes" }[];

/** Checks `blob` as the special file `kind`; throws the first problem. */
export function checkSpecial(kind: "gitmodules" | "gitattributes", blob: Uint8Array): void;

/** Whether a filesystem reads `name` as `.git`. */
export function isDotGit(name: Uint8Array): boolean;

/**
 * What bounds the reading of a request's body, as the core counts it: each pkt-line one (a flush
 * and a delim too), and its bytes (4 for a flush or a delim). Each a whole number from 0 to
 * 2^53 - 1. Past the bytes is `pktline.too_much`, past the lines `pktline.too_many_lines`, both
 * limits; a line that crosses both is `pktline.too_much`.
 */
export interface Bound {
  lines: number;
  bytes: number;
}

/**
 * What reading a body counted against its bound: every line it read, flushes and delims included,
 * and their bytes. A reading that fails says it too, as its error's `spent`: what it had counted
 * when it was refused (a line refused for its length or for the bound not counted, a line cut
 * short counted), or all it read when what failed came after (a request the core refused for what
 * it asks, or a copy the addon had no memory for).
 */
export interface Spent {
  lines: number;
  bytes: number;
}

/**
 * Where a reading of a request writes what it counted, `[lines, bytes]`, as soon as the core
 * returns, before the addon makes any JavaScript value: a `Float64Array` of two, read by the
 * caller whatever the call then throws (a setter on `Object.prototype` may throw as the result is
 * made, and the addon cannot put `spent` on what it throws). Optional: without it, `spent` alone.
 */
export type Counted = Float64Array;

/** A push's command: move `name` from `old` to `new` (`null`: no ref). `text` is the name as a string if it is UTF-8, else `null`. */
export interface PushCommand {
  old: string | null;
  new: string | null;
  name: Uint8Array;
  text: string | null;
}

/**
 * A push's body read: its commands (a push from a shallow clone's `shallow` lines checked and
 * skipped), what follows the first command's NUL, where the pack begins and what was counted.
 * Errors: the core's `pktline.*` and `request.*`.
 */
export function readPush(bound: Bound, body: Uint8Array, counted?: Counted): { commands: PushCommand[]; capabilities: Uint8Array; end: number; spent: Spent };

/** A protocol v2 request's body read. Ids are 40 lowercase hex digits, whatever case the client wrote. */
export function readFetchV2(bound: Bound, body: Uint8Array, counted?: Counted):
  | { command: "ls-refs"; peel: boolean; symrefs: boolean; unborn: boolean; spent: Spent }
  | { command: "fetch"; wants: string[]; haves: string[]; done: boolean; ofsDelta: boolean; thinPack: boolean; includeTag: boolean; spent: Spent }
  | { command: "end"; spent: Spent };

/**
 * For each of `names` (each followed by a NUL, in one buffer), whether the ls-refs `body` asks for
 * it: a byte each, 1 or 0. The body is read again, within `bound`; one that is not an ls-refs is
 * `napi.not_ls_refs`, names not each ending in a NUL `napi.bad_names`, both the host's.
 */
export function refsWanted(bound: Bound, body: Uint8Array, names: Uint8Array): Uint8Array;

/** A v0/v1 fetch's body read: its wants, how its negotiation ended (`done`; `pending`, answered with a NAK; `absent`, none, answered with nothing), and how it wants the pack. */
export function readFetchV1(bound: Bound, body: Uint8Array, counted?: Counted): { wants: string[]; negotiation: "done" | "pending" | "absent"; ofsDelta: boolean; framing: "raw" | { packet: number }; spent: Spent };

/** git's check of a pushed ref's name, in a command that deletes the ref (`deleting`) or any other. */
export function validRefName(name: Uint8Array, deleting: boolean): boolean;

/**
 * What the server answers `GET info/refs?service=<service>`. `head` and `refs` are packed as
 * index.js says, above its `advertisement`; anything else is `napi.bad_refs`, an unknown service
 * `napi.bad_service`.
 */
export function advertisement(service: "git-upload-pack" | "git-receive-pack", v2: boolean, head: Uint8Array, refs: Uint8Array): Uint8Array;

/** `data` as one pkt-line; over 65,516 bytes is `pktline.too_long`, the host's. */
export function pkt(data: Uint8Array): Uint8Array;

/** `data` in side-band packets of at most `packet` bytes on `band`, one after another in one buffer. */
export function sideband(band: number, data: Uint8Array, packet: number): Uint8Array;

/** The flush-pkt, `0000`. */
export const FLUSH: Uint8Array;

/** The delim-pkt, `0001`. */
export const DELIM: Uint8Array;

/**
 * The core's limits of a read, field for field. Each must be a whole number from 0 to 2^53 - 1
 * (`Infinity` is refused), and `maxObjects` at most 2^32 - 1. There is no "no limit": the
 * widest a caller can ask for is 2^53 - 1 bytes and 2^32 - 1 objects, more than a pack's header
 * can count.
 */
export interface PackLimits {
  maxPackBytes: number;
  maxObjectBytes: number;
  maxObjects: number;
  maxTotalBytes: number;
  maxBaseBytes: number;
}

/** What a step read, and what comes next: more, a base the pack lacks (its id), or the end with the count of entries. */
export interface Batch {
  objects: Ingested[];
  next: { more: true } | { need: string } | { done: number };
}

/**
 * One object as a store keeps it: its compressed bytes (a whole entry's own stream; a delta's
 * result deflated), the delta it arrived as, and the inflated bytes of all but a blob. Every
 * buffer is the addon's memory, moved out to JavaScript: the core copied it once where it had
 * allocated more than its length, and the addon copies nothing.
 */
export interface Ingested {
  id: string;
  kind: Kind;
  size: number;
  body: Uint8Array;
  /** Whether it came whole: `body` is then its entry's stream as it is in the pack. A delta that makes its own base has neither this nor `delta`. */
  whole: boolean;
  delta?: { base: string; size: number; body: Uint8Array };
  data?: Uint8Array;
}

/**
 * A push's pack, read a batch at a time. It copies the pack, and holds the copy until the read
 * ends (a step returns `done`, or a call throws) or `close` is called; V8 is told of it
 * meanwhile. After an error, every call throws that error again; after a panic (code
 * `napi.panic`), or a batch the addon could not make into JavaScript values, every call but
 * `charged` throws `napi.poisoned`. A call made while another call on the same reader runs (from JavaScript that call
 * ran, such as a setter on `Object.prototype`) throws `napi.busy` and changes nothing.
 */
export class PackIngest {
  /**
   * The limits come first: reading them may run a getter, which must not be able to change the pack before it is copied.
   * A pack the core refuses does not throw here: the first `step` throws its error, and `charged` says what was read before the refusal.
   */
  constructor(limits: PackLimits, pack: Uint8Array);
  /**
   * The next objects, until their cost (each one's bytes kept and its size inflated, the copy of a whole commit's, tree's or tag's
   * bytes handed on, and for a delta's result the buffer it is deflated into) reaches `budget`; an object costing more comes alone.
   * A delta's instructions, held while it is applied, are not in the cost: the per-file limit bounds them.
   */
  step(budget: number): Batch;
  /** Answers a need with the base, which the reader copies and hashes. */
  giveBase(kind: Kind, data: Uint8Array): void;
  /** Answers a need: there is no such object. */
  noBase(): void;
  /**
   * The bytes the read has cost so far, as `maxTotalBytes` counts them, when a call into the reader last returned. It never throws
   * `napi.poisoned` or `napi.closed`: a reader thrown away or closed says it too, all but what a call that panicked charged.
   * Like every method, it throws `napi.busy` while another call on this reader runs.
   */
  charged(): number;
  /** Frees the reader and its copy of the pack now. Every later call but `charged`, `close` too, throws `napi.closed`; closing one thrown away after a panic does not. */
  close(): void;
}
