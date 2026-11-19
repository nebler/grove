// The interface of both bindings of grove's Rust crate: the Node addon (crates/format-napi) and the
// WebAssembly binding (crates/format-wasm), each of which holds this file byte for byte
// (test/bindings/interface.test.ts fails if the two differ), written by hand to match their src/lib.rs.
// A caller cannot tell which binding it has but by the codes of the binding's own errors, `napi.*`
// in the addon and `wasm.*` in the WebAssembly binding (below, `<binding>.*`).
//
// An error the core or a binding made is an `Error` with the core's `code` (such as
// `pack.bad_checksum`), `causeCode` when it wraps another error, `blame` (whose fault: `input`,
// `limit` or `host`), `isLimit`, and the core's message. A value a binding cannot take (a number
// that is not a whole number from 0 to 2^53 - 1, or more than its field holds) is an `Error` whose
// code is `<binding>.bad_number`, blamed on the host. An argument of the wrong type is an `Error`
// with no `blame` and no `isLimit`, whose code is napi's status for it in both bindings: `InvalidArg`
// (bytes that are not a Uint8Array, a limit that is missing), `StringExpected` (a kind, a special
// file) or `NumberExpected` (a limit, a budget). In the addon napi's own glue makes it before the
// addon sees the argument. The code and the absence of `blame` are what a caller may act on; the
// message is each binding's own. Limits that are null or undefined throw the engine's `TypeError`,
// with no code, in both. Bytes in a typed array over a SharedArrayBuffer, which
// another thread may write, are refused by the loader (index.js, instance.js) at every export that
// takes bytes: an `Error` whose code is `<binding>.shared_buffer`, blamed on the host, not a limit.
//
// What one binding's host does to it that the other's cannot: a panic in the addon is an `Error`
// whose code is `napi.panic`; a WebAssembly instance that traps (a panic, on that target) throws
// `wasm.trap` from the call that trapped, and `wasm.dead` from every later call on an object that
// instance made (but `charged`, which says what it said last), and the next call gets a fresh
// instance.

export type Kind = "blob" | "tree" | "commit" | "tag";

/**
 * The largest size a binding takes for `maxPackBytes`, `maxObjectBytes`, `maxBaseBytes` and a step's
 * `budget`: 2^53 - 1 in the addon, 2^32 - 1 in the WebAssembly binding, whose sizes are 32 bits.
 * Anything over it, `Infinity` included, is refused (`<binding>.bad_number`), never taken as the
 * largest: a caller that wants no limit clamps to this, knowingly. `maxTotalBytes` takes up to
 * 2^53 - 1 in both.
 */
export const MAX_SIZE: number;

/** The id of an object of type `kind` with content `data`: 40 lowercase hex digits. */
export function hashObject(kind: Kind, data: Uint8Array): string;

/** Checks a commit, tree or tag as `git fsck --strict` does; throws the first problem (codes `fsck.*`). A blob passes. */
export function checkObject(kind: Kind, data: Uint8Array): void;

/** The blobs a tree names `.gitmodules` or `.gitattributes` (as any filesystem reads those names), and not as links. The addon throws `napi.out_of_memory`, blamed on the host, if their list cannot be held. */
export function specialFiles(tree: Uint8Array): { id: string; kind: "gitmodules" | "gitattributes" }[];

/** Checks `blob` as the special file `kind`; throws the first problem. */
export function checkSpecial(kind: "gitmodules" | "gitattributes", blob: Uint8Array): void;

/** Whether a filesystem reads `name` as `.git`. */
export function isDotGit(name: Uint8Array): boolean;

/**
 * The core's limits of a read, field for field. Each must be a whole number from 0 to 2^53 - 1
 * (`Infinity` is refused), `maxObjects` at most 2^32 - 1, and the three sizes at most `MAX_SIZE`.
 * There is no "no limit": the widest a caller can ask for is `MAX_SIZE` bytes and 2^32 - 1
 * objects, more than a pack's header can count.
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
 * buffer is JavaScript's own: the addon moves the core's vector out into it, the WebAssembly
 * binding copies it out of the module's memory.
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
 * ends (a step returns `done`, or a call throws) or `close` is called; the addon tells V8 of it
 * meanwhile. After an error, every call throws that error again; after a batch the binding could
 * not make into JavaScript values, or a panic in the addon (code `napi.panic`), every call but
 * `charged` throws `<binding>.poisoned`. A call made while another call on the same reader runs
 * (from JavaScript that call ran, such as a setter on `Object.prototype`) throws `<binding>.busy`
 * and changes nothing.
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
   * `<binding>.poisoned` or `<binding>.closed`: a reader thrown away or closed says it too, all but what a call that panicked charged.
   * Like every method, it throws `<binding>.busy` while another call on this reader runs. Once its WebAssembly instance trapped, it says
   * what the reader had charged when its last call before the trap returned, as the addon's says it after a panic.
   */
  charged(): number;
  /** Frees the reader and its copy of the pack now. Every later call but `charged`, `close` too, throws `<binding>.closed`; closing one thrown away does not. */
  close(): void;
}
