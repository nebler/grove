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

/** The limits of a walk: the most memory it may hold of its own between calls, in bytes, a whole number from 0 to `MAX_SIZE`. */
export interface WalkLimits {
  maxBytes: number;
}

/** Which objects a walk goes through: `history`, a commit's parents and a tag's object, never a commit's tree; or `everything`, every commit, tree and tag, and the blobs trees and tags name. */
export type Scope = "history" | "everything";

/**
 * Which of some targets the refs reach, through commits and tags (a commit's parents, a tag's
 * object, never a commit's tree): a fetch's search for its wants and haves; or, over everything,
 * what the refs reach of every commit, tree and tag and the blobs they name, for gc to ask of each
 * stored object whether it keeps it (`mark`). Driven by the caller, who looks up the ids it hands
 * out and answers each. Its errors are the core's `walk.*`: a limit (`walk.too_large`), a body
 * that cannot be read (`walk.bad_commit`, `walk.bad_tree`, `walk.bad_tag`, the input's), or the
 * caller's misuse (`walk.unasked`, an id not handed out or answered already, `walk.late_tips`,
 * and `walk.partial`, an answer over everything that is not a body, a blob or missing, the
 * host's), which break the walk: from then on every call but `work` and
 * `close` throws `walk.broken`, whatever bytes it is given, an empty page, batch or list of ids
 * too (an argument of the wrong type, or a number of ids that is no size, is still refused as
 * that, before the walk is asked), and `work` says what was done. A batch of answers the core refuses has given the answers before the
 * bad one, and counted their work (and the bad one's answer, where the walk took it and then could
 * not read or hold its body). Asking what it reached before it is done (`walk.unfinished`), asking
 * a walk over history to mark (`walk.not_everything`), a stored object `mark` refuses
 * (`walk.unfollowed`), and ids, answers or stored objects not packed as below
 * (`<binding>.bad_ids`, `<binding>.bad_answers`, `<binding>.bad_stored`) change nothing: the walk
 * goes on.
 *
 * Ids cross packed: 40 lowercase hex digits each, one after another, with nothing between;
 * anything else is `<binding>.bad_ids`. A batch of answers is one buffer of records, one an
 * answer: the id in 40 lowercase hex digits, then one byte, `m` (no such object), `s` (the
 * caller's budget ran out at it: the walk stops there; over everything, `walk.partial`), `b` (a
 * blob, there and not read), or `c`, `r` or `t` (its body follows, a commit's, a tree's or a
 * tag's, inflated), and for a body its length in 8 bytes, a little-endian number, then the body.
 * The whole buffer is read before any answer is given: one not packed so is
 * `<binding>.bad_answers` and gives none. Stored objects to mark are one buffer of records too,
 * one an object: its id in 40 lowercase hex digits, then its type in one byte, `c`, `r`, `t` or
 * `b`; anything else is `<binding>.bad_stored`, and marks none.
 *
 * It holds at most `maxBytes` of its own; the addon tells V8 of it. After a panic in the addon
 * (`napi.panic`), or ids a step handed out that could not be made a JavaScript value, every call
 * throws `<binding>.poisoned`; a call made while another call on the same walk runs throws
 * `<binding>.busy` and changes nothing.
 */
export class ReachWalk {
  /**
   * The limits come first, as a `PackIngest`'s do, then the scope (`history` if none; any other string is `<binding>.bad_scope`), then
   * the targets. Throws `walk.too_large` if the targets cannot be held. Over everything the targets change nothing but what `reached` is
   * asked of them: `tips` never says to stop.
   */
  constructor(limits: WalkLimits, targets: Uint8Array, scope?: Scope);
  /** Takes a page of the refs' ids, in the order the refs are listed; true once every target is among the ids met, and the caller may read no more refs (over everything, never). */
  tips(page: Uint8Array): boolean;
  /** At most `maxIds` ids to look up (at least one), packed; `"wait"` until more of those out are answered; or `"done"`. */
  step(maxIds: number): Uint8Array | "wait" | "done";
  /** Answers a batch of ids the walk handed out, packed as above, in one call. */
  answer(answers: Uint8Array): void;
  /** For each of `ids` (packed), whether the walk reached it: a byte each, 1 or 0. Only once a step has said `"done"` (else `walk.unfinished`). */
  reached(ids: Uint8Array): Uint8Array;
  /**
   * gc's verdict on each of `stored` (packed as above): a byte each, 1 to keep it, 0 to delete it. Only once a step has said `"done"` (else
   * `walk.unfinished`), of a walk over everything (else `walk.not_everything`). A stored commit, tree or tag that trees name only as a file
   * is `walk.unfollowed`: the walk never read it, so what is below it was not met, and gc must delete nothing.
   */
  mark(stored: Uint8Array): Uint8Array;
  /** The work done: ids taken from the refs, answers taken and names read, and gc's verdicts given (one for each stored object `mark` is asked of), which grows with the objects read and the ids they name. */
  work(): number;
  /** Frees the walk now. Every later call, `close` too, throws `<binding>.closed`; closing one thrown away does not. */
  close(): void;
}

/** A special file as a check hands it out: `gitmodules` or `gitattributes`. */
export type SpecialFile = "gitmodules" | "gitattributes";

/**
 * The check a push makes before a ref moves: that everything its new target reaches is there, of
 * the type its name says, and well formed by `git fsck --strict`, its `.gitmodules` and
 * `.gitattributes` too; the core's `walk::Check`, driven by the caller, who looks up the ids it
 * hands out and answers each. The roots of one call share one graph: each is handed in once the
 * last is settled (`root`), stepped until it settles, and asked its verdict (`refusal`), what it
 * takes out of quarantine (`checked`) and what it reached (`reached`).
 *
 * Ids cross packed, as a `ReachWalk`'s do: 40 lowercase hex digits each, one after another; a root
 * is one such id, anything else `<binding>.bad_ids`. A batch of answers is one buffer of records,
 * one an answer: the id in 40 lowercase hex digits, then one byte, `m` (no such object), `b` (a
 * blob in quarantine, not read), `w` and a type's byte, `c`, `r`, `t` or `b` (an object out of
 * quarantine, which an earlier push found whole: the walk stops there), or `c`, `r` or `t` (its
 * body follows, a commit's, a tree's or a tag's, inflated, of an object in quarantine), and for a
 * body its length in 8 bytes, a little-endian number, then the body. The whole buffer is read
 * before any answer is given: one not packed so is `<binding>.bad_answers` and gives none. The
 * special files a step hands out (`specials`) are one buffer of records too: an id in 40 lowercase
 * hex digits and a byte, `m` (`.gitmodules`) or `a` (`.gitattributes`); a blob comes once for each
 * name. Each is answered in a call of its own, in one of two ways, so that what the store is to keep
 * cannot be misread: `kept`, with the verdict the store keeps, returns nothing (nothing new is to
 * be kept); `judge`, with the blob's bytes, returns what is to be kept, `null` for no problem or
 * the problem's text.
 *
 * Its errors are the core's `walk.*`: a limit (`walk.too_large`, which a tree's object check's
 * scratch counts toward too), the caller's misuse (`walk.unasked`, `walk.partial`,
 * `walk.root_open`, `walk.no_root`, `walk.unsettled`), an object the check could not make
 * (`walk.unchecked`), a graph with an object below itself (`walk.cycle`, the input's), and the
 * binding's (`<binding>.bad_ids`, `<binding>.bad_answers`, `<binding>.bad_kind`,
 * `<binding>.bad_special`, `<binding>.bad_text`). Every core error but `walk.unsettled` breaks the
 * check: from then on every call but `work` and `close` throws `walk.broken`, whatever it is given.
 * A verdict that refuses a root is no error: `refusal` says it, in the words a pusher is told
 * (`missing commit <id>`, `tree <id>: bad mode`, `blob <id>: disallowed submodule url`).
 *
 * It holds at most `maxBytes` of its own; the addon tells V8 of it. After a panic in the addon
 * (`napi.panic`), or ids a step handed out that could not be made a JavaScript value, every call
 * throws `<binding>.poisoned`; a call made while another call on the same check runs throws
 * `<binding>.busy` and changes nothing.
 */
export class CheckWalk {
  /** A check that holds at most `limits.maxBytes` of its own between calls. */
  constructor(limits: WalkLimits);
  /** Hands in the next root, one packed id, which must be a `mustBe` where that is given (a branch's: `commit`). Throws `walk.root_open` before the last root is settled. */
  root(id: Uint8Array, mustBe?: Kind): void;
  /** At most `maxIds` ids to look up (at least one), packed; `"wait"` until more of those out are answered; `"special"` once the walk is over and its special files are handed out (`specials`), until each is answered; or `"settled"` (`refusal`). */
  step(maxIds: number): Uint8Array | "wait" | "special" | "settled";
  /** Answers a batch of ids the check handed out, packed as above, in one call. */
  answer(answers: Uint8Array): void;
  /** The special files the last step that said `"special"` handed out, packed as above; none at any other time. */
  specials(): Uint8Array;
  /** Answers a special file with the verdict the store keeps: `problem`, its text in UTF-8, or no problem where it is not given. Nothing new is to be kept. */
  kept(id: Uint8Array, kind: SpecialFile, problem?: Uint8Array | null): void;
  /** Answers a special file with the blob's bytes, which the check reads as that file: what the store is to keep, `null` for no problem or the problem's text. A blob too large to read is refused by its length, and the WebAssembly binding does not copy it in. */
  judge(id: Uint8Array, kind: SpecialFile, blob: Uint8Array): string | null;
  /** The settled root's refusal, the text a pusher is told, or `null` where it is whole; `walk.unsettled` before it is settled. */
  refusal(): string | null;
  /** What the settled root takes out of quarantine, packed, in the order found; from then on the check counts them out of quarantine. `walk.unsettled` unless it was settled whole. */
  checked(): Uint8Array;
  /** For each of `ids` (packed), whether the settled root reached it, in the TypeScript's sense: a byte each, 1 or 0. `walk.unsettled` unless it was settled whole. */
  reached(ids: Uint8Array): Uint8Array;
  /** Forgets everything the check met, as the store forgets its graph once a meter runs out: the next root starts from nothing. */
  forget(): void;
  /** The work done: each root, each id handed out or passed over, each answer, name, special file and verdict, each object listed as checked; it grows with the objects and names, not the paths. */
  work(): number;
  /** Frees the check now. Every later call, `close` too, throws `<binding>.closed`; closing one thrown away does not. */
  close(): void;
}

/** What a selection asks: one of the store's lookups each (`look`, `expand`, `commits`, `trees`, `tags`, whose ids `ids` gives), the tag refs, to wait, or nothing more. */
export type SelectAsk = "look" | "expand" | "commits" | "trees" | "tagRefs" | "tags" | "wait" | "done";

/**
 * Which objects a fetch sends: what its wants reach that its common commits do not, the trees and
 * blobs the client has at the border (`known`), and with include-tag the annotated tags of what is
 * sent; the core's `walk::Select`, driven by the caller, who makes the lookup each step names and
 * answers each id it hands out. Once a step says `"done"`, its `plan` makes a `PlanWalk` of it.
 *
 * Ids cross packed, as a `ReachWalk`'s do: 40 lowercase hex digits each, one after another;
 * anything else is `<binding>.bad_ids`. A step names its lookup, and `ids` gives the ids it handed
 * out, as often as it is called, until the next step. `look` is the lookup of the ids, then the
 * bodies of the commits and tags found; `expand` (a clone's round) the ids and their ancestors
 * through the parents index, whose rows go back in pages (`page`); `commits` and `tags` the bodies
 * of those of that type; `trees` the bodies of the commits, trees and tags; `tagRefs` the tag refs'
 * ids, in the refs' order, in pages. A batch of answers is one buffer of records, one an answer:
 * the id in 40 lowercase hex digits, then one byte, `m` (no such object, or none of the type the
 * lookup asks for), `u` and a type's byte, `c`, `r`, `t` or `b` (there, its body not read), or `c`,
 * `r` or `t` (its body follows, a commit's, a tree's or a tag's, inflated), and for a body its
 * length in 8 bytes, a little-endian number, then the body. The whole buffer is read before any
 * answer is given: one not packed so is `<binding>.bad_answers` and gives none.
 *
 * Its errors are the core's `walk.*`: a limit (`walk.too_large`); stored data that cannot be sent
 * (`walk.bad_commit`, `walk.bad_tree`, `walk.bad_tag`; `walk.absent`, an object the wants reach
 * that is not there and the client does not have; `walk.file_and_tree`, an id trees name both as
 * a file and as a directory, the input's); the caller's misuse (`walk.unasked`, an id not handed
 * out or answered already; `walk.unasked_page`; `walk.partial`, an answer it cannot go on from,
 * the host's); which break the selection: from then on every call but `work` and `close` throws
 * `walk.broken`. Asking what it selected before it is done (`walk.unfinished`), and ids or answers
 * not packed as above, change nothing.
 *
 * It holds at most `maxBytes` of its own; the addon tells V8 of it. After a panic in the binding
 * every call throws `<binding>.poisoned`; a call made while another call on the same selection
 * runs throws `<binding>.busy` and changes nothing.
 */
export class SelectWalk {
  /** The limits come first, then the wants and the common commits (packed), each any number of times. Throws `walk.too_large` if the ids cannot be held. */
  constructor(limits: WalkLimits, wants: Uint8Array, common: Uint8Array, includeTag: boolean);
  /** What the selection needs next: a lookup of at most `maxIds` ids (at least one), the tag refs, `"wait"` until a page or an answer comes, or `"done"`. */
  step(maxIds: number): SelectAsk;
  /** The ids the last step handed out, packed; none after `tagRefs`, `wait` or `done`. */
  ids(): Uint8Array;
  /** Answers a batch of ids the selection handed out, packed as above, in one call. */
  answer(answers: Uint8Array): void;
  /** A page of the answer to `expand` (the ancestors' rows, in order) or to `tagRefs` (packed ids); `last` for the last, which may be empty. */
  page(ids: Uint8Array, last: boolean): void;
  /** What the fetch sends, each once, packed, in order. Only once a step has said `"done"` (else `walk.unfinished`). */
  selected(): Uint8Array;
  /** The trees and blobs the client has, packed, in the order of the ids: what a thin pack's deltas may use as bases. Only once done. */
  known(): Uint8Array;
  /** How many ids `selected` and `known` would give, as two numbers, without copying them out. Only once done. */
  counts(): Float64Array;
  /**
   * The plan of the pack of what was selected, a thin pack's where `thin`, which takes the selection: from then on it is closed
   * (`<binding>.closed`). A selection not done throws `walk.unfinished` and is kept; one a plan cannot be made of (`walk.too_large`) is thrown away,
   * every call but `close` then throwing `<binding>.poisoned`. The one way to make a `PlanWalk`: no export takes one of
   * the binding's classes as an argument.
   */
  plan(thin: boolean): PlanWalk;
  /** The work done: ids taken, answers taken and names read, commits marked had and tags peeled; it grows with the objects and names, not the paths. */
  work(): number;
  /** Frees the selection now. Every later call, `close` too, throws `<binding>.closed`; closing one thrown away does not. */
  close(): void;
}

/** What a plan asks or hands out: the bases of `ids`, to wait, the pack's next `entries`, or nothing more. */
export type PlanAsk = "bases" | "wait" | "send" | "done";

/**
 * The plan of a fetch's pack: which of the objects selected go as the delta they were stored as,
 * and in what order; the core's `walk::Plan`, made by a finished selection's `plan`, never by
 * `new` (its class is not exported, and `new` of it throws). It asks the base each id handed out is stored as a delta of
 * (`bases`), and once the last is answered it is made: `objects` and `deltas` say the pack's counts,
 * before the first entry; then it hands out the pack's entries in order (`send`).
 *
 * Ids cross packed, as a `SelectWalk`'s do. A batch of bases is one buffer of records of 80 bytes:
 * the id handed out, then the base's id, or 40 zeros where it is stored whole; anything else is
 * `<binding>.bad_answers`, and gives none. Entries cross alike: each id, then its base's id (in the
 * pack before it, or, in a thin pack, one the client has), or 40 zeros where it goes whole.
 *
 * Its errors are the core's `walk.*`: a limit (`walk.too_large`), the caller's misuse
 * (`walk.unasked`), which break the plan, after which every call but `work` and `close` throws
 * `walk.broken`; and asking its counts before it is made (`walk.unfinished`), which changes
 * nothing. It holds at most the selection's `maxBytes` of its own; poisoned, busy and closed as a
 * `SelectWalk`.
 */
export interface PlanWalk {
  /** At most `maxIds` ids whose bases to look up (`ids`), `"wait"` until they are answered, at most `maxIds` entries of the pack (`entries`), or `"done"`. */
  step(maxIds: number): PlanAsk;
  /** The ids the last step said `bases` for, packed; none at any other time. */
  ids(): Uint8Array;
  /** The entries the last step said `send` for, packed as above; none at any other time. */
  entries(): Uint8Array;
  /** Answers a batch of the ids handed out with their bases, packed as above, in one call. */
  answer(bases: Uint8Array): void;
  /** How many objects the pack holds: every one selected. Only once made (else `walk.unfinished`). */
  objects(): number;
  /** How many of them go as deltas. Only once made. */
  deltas(): number;
  /** The work done, the selection's included: answers taken, links of chains followed and entries handed out. */
  work(): number;
  /** Frees the plan now. Every later call, `close` too, throws `<binding>.closed`; closing one thrown away does not. */
  close(): void;
}
