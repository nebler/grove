// Which implementation of the format layer runs: the TypeScript beside this file, or the Rust
// crate (crates/format) through its Node addon (crates/format-napi). GROVE_FORMAT chooses, read
// once when this module loads:
//
// - `ts`, or unset: the TypeScript. The addon is never loaded, so a clone without Rust runs.
// - `rust`: the addon. If it cannot be loaded, loading this module fails at once.
// - `both`: both run and the Rust's answer is used. Where the two differ (another value, or one
//   throws and the other does not), the difference is counted, the last 100 are kept in
//   `differences`, and each is logged once as a Node warning with the code
//   GROVE_FORMAT_DIFFERENCE (the store's log seam is per repository and does not reach here; on
//   the server the warning is in the container's log). A difference is never thrown.
//
// This is the only file that imports the addon. Through it go `hashObject`, a push's reading of
// its pack (`ingestPack`) and the checks a ref move makes of what it reaches (`fsckObject`,
// `specialFiles`, `specialFileProblem`) and of a path (`isDotGit`). When a push checks its
// objects does not change with the mode: it stores them in quarantine as it reads the pack, and
// the walk that decides whether a ref may move checks the objects it reaches.
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { InputError, LimitError } from "../errors.js";
import { Meter } from "../meter.js";
import { isDotGit as tsIsDotGit } from "./dotnames.js";
import { fsckObject as tsFsckObject, specialFiles as tsSpecialFiles } from "./fsck.js";
import { type SpecialFile, specialFileProblem as tsSpecialFileProblem } from "./gitmodules.js";
import { type ObjectType, hashObject as tsHashObject } from "./objects.js";
import { BASE_BYTES, type Lookup, type PackLimits, type Resolved, ingestPack as tsIngestPack } from "./pack-read.js";
import type { StoredDelta, StoredObject } from "./pack.js";

export type Mode = "ts" | "rust" | "both";

type HashObject = (kind: ObjectType, data: Uint8Array) => string;

/**
 * What a pack's reading hands the store for each object: as `ingestPack` in pack-read.ts. The
 * Rust's reading also says whether the object came whole (`whole`), its body then the entry's own
 * stream; the TypeScript's says nothing of it, and the store does not read it.
 */
export type Sink = (o: StoredObject, delta: StoredDelta | undefined, data: Buffer, whole?: boolean) => Promise<void>;

type IngestPack = (pack: Buffer, lookup: Lookup, sink: Sink, limits: PackLimits, meter: Meter) => Promise<number>;

type Special = { oid: string; kind: SpecialFile };

/** The calls that go through this switch. */
export type Call = "hashObject" | "ingestPack" | "fsckObject" | "specialFiles" | "specialFileProblem" | "isDotGit";

/** The most differences kept; the count goes on past it. */
const KEPT = 100;

/** One call whose two answers differ: what it was asked (a type or kind, and a size), and what each answered. */
export interface Difference {
  call: Call;
  kind: string;
  size: number;
  ts: string;
  rust: string;
}

/** The differences `both` found: how many in all, and the last 100. */
export class Differences {
  count = 0;
  readonly last: Difference[] = [];
  readonly #log: (d: Difference) => void;

  constructor(log: (d: Difference) => void) {
    this.#log = log;
  }

  add(d: Difference) {
    this.count += 1;
    this.last.push(d);

    if (this.last.length > KEPT) this.last.shift();

    this.#log(d);
  }
}

/** The mode GROVE_FORMAT's value names; any other value is an error naming the three. */
export function modeOf(value: string | undefined): Mode {
  if (value === undefined || value === "ts") return "ts";

  if (value === "rust" || value === "both") return value;

  throw new Error(`GROVE_FORMAT is "${value}": it must be ts (the default), rust or both`);
}

/** What a call answered: a value, or what it threw. */
type Outcome<T> = { threw: false; value: T } | { threw: true; error: Error };

function outcome<T>(call: () => T): Outcome<T> {
  try {
    return { threw: false, value: call() };
  } catch (error) {
    return { threw: true, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

async function settled<T>(call: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { threw: false, value: await call() };
  } catch (error) {
    return { threw: true, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/** What was thrown, as a difference shows it: its code or class, and its message. */
function shownError(error: Error): string {
  if ("code" in error) return `throws ${String(error.code)}: ${error.message}`;

  return `throws ${error.name}: ${error.message}`;
}

/** An outcome as a difference shows it: the value, or what was thrown. */
function shown<T>(o: Outcome<T>, show: (value: T) => string): string {
  return o.threw ? shownError(o.error) : show(o.value);
}

/** `hashObject` that runs both and answers with `rust`'s, recording where the two differ. */
export function both(ts: HashObject, rust: HashObject, differences: Differences): HashObject {
  return (kind, data) => {
    const t = outcome(() => ts(kind, data));
    const r = outcome(() => rust(kind, data));
    const differ = t.threw !== r.threw || (!t.threw && !r.threw && t.value !== r.value);

    if (differ) differences.add({ call: "hashObject", kind, size: data.length, ts: shown(t, String), rust: shown(r, String) });

    if (r.threw) throw r.error;

    return r.value;
  };
}

/** How one synchronous call is compared under `both`: what it was asked, when two answers agree, and how one is shown. */
interface Comparison<T> {
  call: Call;
  kind: string;
  size: number;
  agree: (ts: T, rust: T) => boolean;
  show: (value: T) => string;
}

/** Runs `ts` and `rust`, answers with `rust`'s, and records a difference: one throws and the other does not, or the answers disagree. */
function compared<T>(c: Comparison<T>, ts: () => T, rust: () => T, differences: Differences): T {
  const t = outcome(ts);
  const r = outcome(rust);
  const differ = t.threw !== r.threw || (!t.threw && !r.threw && !c.agree(t.value, r.value));

  if (differ) differences.add({ call: c.call, kind: c.kind, size: c.size, ts: shown(t, c.show), rust: shown(r, c.show) });

  if (r.threw) throw r.error;

  return r.value;
}

/**
 * Whether two problems a check found agree: both none, or the same text. The TypeScript's text
 * may add the input at fault after the Rust's (`bad mode 100645`, `disallowed submodule url: -x`),
 * which the Rust leaves out: those agree on the text before it.
 */
export function sameProblem(ts: string | null, rust: string | null): boolean {
  if (ts === null || rust === null) return ts === rust;

  return ts === rust || ts.startsWith(`${rust} `) || ts.startsWith(`${rust}: `);
}

const problemShown = (p: string | null) => p ?? "no problem";

type Addon = typeof import("grove-format-napi");

/** The most a JavaScript number counts exactly: what the store's "no limit" (Infinity) becomes for the core, which takes no infinity. */
const NO_LIMIT_BYTES = Number.MAX_SAFE_INTEGER;

/** The most entries a pack's header can count: the store's "no limit" on objects. */
const NO_LIMIT_OBJECTS = 2 ** 32 - 1;

/**
 * What a step of the Rust's reading costs at most, its objects' bytes kept and inflated (or one
 * object): 8 MiB, the size at which receive.ts cuts its transactions (BATCH_BYTES). The two count
 * differently: a transaction counts what is stored (compressed bytes and a row's overhead), a step
 * also what each object inflates to, so a step hands on at most a transaction's worth, often less.
 */
const STEP_BYTES = 8 << 20;

/**
 * A store's setting as the core takes it. The addon refuses a limit that is not a whole number,
 * or past what its field holds (napi.bad_number), and stays strict. A fraction is floored here:
 * every size and count the store compares with a limit is a whole number, so one is within 2.5
 * exactly when it is within 2, as the TypeScript finds it. A setting larger than the core takes,
 * Infinity included, is clamped to the largest it takes, which no read can reach: no JavaScript
 * number counts bytes exactly past 2^53 - 1, and no pack's header counts more than 2^32 - 1
 * objects. A negative or NaN setting is left for the addon to refuse.
 */
const bytesLimit = (n: number) => Math.min(Math.floor(n), NO_LIMIT_BYTES);

const objectsLimit = (n: number) => Math.min(Math.floor(n), NO_LIMIT_OBJECTS);

/**
 * The core's limits for a read with the store's `limits` and `meter`, so that the same pushes are
 * refused: the per-file limit and the count as pack-read.ts checks them, everything a read
 * inflates within what the meter has left, and the bases held at once within pack-read.ts's
 * BASE_BYTES. The pack's own length is checked by receive.ts (maxPushBytes) before it is read.
 */
export function coreLimits(limits: PackLimits, meter: Meter) {
  return {
    maxPackBytes: NO_LIMIT_BYTES,
    maxObjectBytes: bytesLimit(limits.maxObjectBytes),
    maxObjects: objectsLimit(limits.maxObjects),
    maxTotalBytes: bytesLimit(meter.left("bytes")),
    maxBaseBytes: BASE_BYTES,
  };
}

/**
 * An error the addon threw as the store's own, as the TypeScript's would be, by whose fault the
 * core says it is (`blame`): a limit's, a LimitError; the pusher's input, an InputError; each
 * with the Rust's message and its `code`. The host's own (memory the host could not give, a
 * panic, a reader thrown away after one, an invariant the core found broken, zlib failing to
 * compress, a value the addon could not take), whatever code it travels under, stays the addon's
 * Error, which a push reports as a pack that could not be stored and logs. napi's own errors,
 * for an argument of the wrong type (`InvalidArg`, `StringExpected`), have no `blame`: they are a
 * bug of this store, never the pusher's input, and are thrown as they are.
 */
export function translated(error: Error): Error {
  if (!("code" in error) || !("blame" in error)) return error;

  const code = String(error.code);

  if (error.blame === "limit") return Object.assign(new LimitError(error.message, { cause: error }), { code });

  if (error.blame === "input") return Object.assign(new InputError(error.message, { cause: error }), { code });

  return error;
}

/** Runs a call into the addon, throwing what it throws as the store's error. */
function rustCall<T>(call: () => T): T {
  try {
    return call();
  } catch (e) {
    throw translated(e instanceof Error ? e : new Error(String(e)));
  }
}

/** A view of `bytes` as a Buffer, not a copy. */
const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/**
 * Lets Node's event loop turn. The addon's constructor (the first pass) and each step run without
 * a break, so the reading yields after each, and a push blocks the loop for one of them at a time.
 */
const yielded = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A blob's bytes are never handed on: the store keeps only a blob's type. */
const NO_DATA = Buffer.alloc(0);

/**
 * `ingestPack` through the addon: the same objects to `sink` (a blob's data empty), the same bases
 * asked of `lookup`, the work charged to `meter`, after each call on the reader, failed or not.
 * The addon's constructor refuses no pack: a pack refused in the first pass is the first step's
 * error, and what the first pass charged is charged then. The reader is closed on every path, so
 * its copy of the pack is freed when the read is over, not when V8 collects the reader.
 */
export function rustIngestPack(addon: Addon): IngestPack {
  return async (pack, lookup, sink, limits, meter) => {
    // The core's total is what the meter had left, so its refusal of the total is the meter's
    // running out, and is reported in the meter's words: its own would name what was left. The
    // code is what says which refusal it is, a stable name made to be acted on so; the error the
    // meter makes keeps it.
    const readerCall = <T>(call: () => T): T => {
      try {
        return rustCall(call);
      } catch (e) {
        if (e instanceof LimitError && "code" in e && e.code === "pack.total_too_large") throw Object.assign(meter.exhausted("bytes", e), { code: e.code });

        throw e;
      }
    };

    const reader = readerCall(() => new addon.PackIngest(coreLimits(limits, meter), pack));

    try {
      await yielded();

      // What of the reader's charges is accounted for: put on the meter, or, for a base given,
      // charged by `lookup` as it read it.
      let metered = 0;

      // Runs a call on the reader, then puts on the meter what the reader charged during it,
      // whether the call returned or threw: a refused read did the work it charged before it
      // refused (a refusal in the first pass is the first step's). `given` is a base `lookup`
      // charged already. A reader thrown away (after a panic, a batch it could not hand on, or
      // V8 not told what it holds) still says what it had charged when a call into it last
      // returned: only what a call that panicked charged during it is lost. If the call threw,
      // its error is the one thrown. If it returned but what the reader charged cannot be read,
      // that failure, the host's, is thrown: the read goes no further uncharged.
      const charged = <T>(call: () => T, given = false): T => {
        const result = outcome(() => readerCall(call));
        const now = outcome(() => readerCall(() => reader.charged()));

        if (!now.threw) {
          if (!given) meter.charge("bytes", now.value - metered);

          metered = now.value;
        }

        if (result.threw) throw result.error;

        if (now.threw) throw now.error;

        return result.value;
      };

      for (;;) {
        const { objects, next } = charged(() => reader.step(STEP_BYTES));

        await yielded();

        for (const o of objects) {
          const z = asBuffer(o.body);
          const delta = o.delta ? { base: o.delta.base, size: o.delta.size, z: asBuffer(o.delta.body) } : undefined;

          await sink({ oid: o.id, type: o.kind, size: o.size, z }, delta, o.data ? asBuffer(o.data) : NO_DATA, o.whole);
        }

        if ("done" in next) return next.done;

        if ("need" in next) {
          const base = await lookup(next.need);

          if (base) charged(() => reader.giveBase(base.type, base.data), true);
          else charged(() => reader.noBase());
        }
      }
    } finally {
      readerCall(() => reader.close());
    }
  };
}

const sha1 = (bytes: Uint8Array) => createHash("sha1").update(bytes).digest("hex");

interface InflateInfo {
  buffer: Buffer;
  engine: { bytesWritten: number; close(): void };
}

// With `info: true` zlib returns the engine beside the output, which says how many bytes of the
// input the stream took (Node's zlib docs); @types/node only declares the Buffer.
const inflateWithInfo: (b: Uint8Array, o: { info: true }) => Buffer | InflateInfo = inflateSync;

/**
 * What `z` inflates to, as a hash: comparing a resolved body across two deflaters. The stream must
 * take the whole body: zlib stops at the stream's end and ignores bytes after it, which a store
 * would keep and the pack writer send on as they are. Never throws: a body that does not inflate,
 * or has bytes after its stream, is a difference, not a failure of the store.
 */
function inflatedHash(z: Uint8Array): string {
  try {
    const r = inflateWithInfo(z, { info: true });

    if (!("engine" in r)) return "a body zlib gave no engine for";

    const used = r.engine.bytesWritten;

    r.engine.close();

    return used === z.length ? sha1(r.buffer) : `a body with ${z.length - used} bytes after its stream`;
  } catch {
    return "a body that does not inflate";
  }
}

/**
 * What both readings must agree on of an object: its id, type and size, its delta's base, size and
 * bytes, the object its body inflates to (`inflated`, a hash), and the inflated bytes handed on for
 * the push's own graph check (`data`): a commit's, a tree's or a tag's, and for a blob none from
 * the Rust (the TypeScript hands a blob's on, which the store does not keep).
 */
function objectLine(o: StoredObject, delta: StoredDelta | undefined, inflated: string, data: string): string {
  const arrived = delta ? `delta on ${delta.base}, ${delta.size} bytes, ${sha1(delta.z)}` : "no delta";

  return `${o.oid} ${o.type} ${o.size} ${arrived}, its body inflating to ${inflated}, ${data}`;
}

/** The inflated bytes a reading handed on, as `objectLine` shows them: a blob's are never kept, so the Rust must hand on none. */
const dataShown = (o: StoredObject, data: Buffer, rust: boolean) => {
  if (o.type !== "blob") return `its data ${sha1(data)}`;

  return rust && data.length > 0 ? `a blob's ${data.length} bytes handed on` : "no data";
};

/**
 * The pairs of `rust` (an id and a body, as often as each came) that match none of `ts`'s, each
 * of `ts`'s matching once. `ts`'s are counted by id and body, and counted down as they match, so
 * a pack of many copies of one object costs a look-up a copy, not a search of the copies.
 */
export function unmatched(rust: [string, string][], ts: [string, string][]): [string, string][] {
  const left = new Map<string, number>();
  const out: [string, string][] = [];

  for (const [oid, body] of ts) left.set(`${oid} ${body}`, (left.get(`${oid} ${body}`) ?? 0) + 1);

  for (const [oid, body] of rust) {
    const n = left.get(`${oid} ${body}`) ?? 0;

    if (n > 0) left.set(`${oid} ${body}`, n - 1);
    else out.push([oid, body]);
  }

  return out;
}

/** What a reading came to: the pack's count and every object's line, sorted (the two read in different orders). */
interface Read {
  count: number;
  lines: string[];
}

const readShown = (r: Read) => `${r.count} objects`;

/**
 * `ingestPack` under `both`: the Rust reads the pack and its objects are stored, then the
 * TypeScript reads it too and stores nothing; if the store's sink or lookup throws, the reading
 * stops there and nothing is compared. Otherwise the two must agree, object by object and as
 * often as each comes (a pack may hold one object twice), on what `objectLine` shows, and on the
 * count; or both refuse the pack, for a limit or not alike. A resolved delta's body is compared by
 * what it inflates to, not by its bytes (two deflaters), and must be one stream to its last byte.
 * An object the Rust says came whole must have a body byte for byte the same as one the
 * TypeScript handed on for that id, each body matched once. The TypeScript's reading is charged to a meter of its own with what the
 * request's had left, and its bases are only those the Rust's reading was given: the store's
 * lookup charges the request's meter, so it is never called again, and a base the Rust did not
 * ask for is none.
 */
export function bothIngestPack(rust: IngestPack, differences: Differences): IngestPack {
  return async (pack, lookup, sink, limits, meter) => {
    const left = meter.left("bytes");
    const given = new Map<string, Resolved | null>();
    const rustLines: string[] = [];
    // The bodies of the objects the Rust says came whole, one for each time it handed one on.
    const rustWhole: [string, string][] = [];
    // What the store's own sink and lookup threw: a failure of the store, not of a reading.
    const stores = new Set<unknown>();

    const storing = async <T>(call: () => Promise<T>) => {
      try {
        return await call();
      } catch (e) {
        stores.add(e);
        throw e;
      }
    };

    const remembered: Lookup = async (oid) => {
      const base = await storing(() => lookup(oid));

      given.set(oid, base);

      return base;
    };

    const r = await settled(() => rust(pack, remembered, async (o, delta, data, whole) => {
      rustLines.push(objectLine(o, delta, inflatedHash(o.z), dataShown(o, data, true)));

      if (whole) rustWhole.push([o.oid, sha1(o.z)]);

      await storing(() => sink(o, delta, data));
    }, limits, meter));

    // The store failed under the Rust's reading: there is nothing to compare.
    if (r.threw && stores.has(r.error)) throw r.error;

    const own = new Meter({ bytes: left, items: Infinity, reach: Infinity });
    const tsLines: string[] = [];
    // Every body the TypeScript handed on without a delta, with its id, as often as it came.
    const tsBodies: [string, string][] = [];

    const replayed: Lookup = async (oid) => {
      const base = given.get(oid) ?? null;

      if (base) own.charge("bytes", base.data.length);

      return base;
    };

    const tsSink: Sink = async (o, delta, data) => {
      tsLines.push(objectLine(o, delta, sha1(data), dataShown(o, data, false)));

      if (!delta) tsBodies.push([o.oid, sha1(o.z)]);
    };

    const t = await settled(() => tsIngestPack(pack, replayed, tsSink, limits, own));

    // Each whole body of the Rust's without a match among the TypeScript's is a difference.
    const unmatchedWhole = unmatched(rustWhole, tsBodies);

    if (unmatchedWhole.length > 0) {
      // The first body the TypeScript handed on for each id: reversed, the first is set last.
      const first = new Map(tsBodies.toReversed());

      for (const [oid, body] of unmatchedWhole) {
        tsLines.push(`${oid} came whole, its body ${first.get(oid) ?? "none"}`);
        rustLines.push(`${oid} came whole, its body ${body}`);
      }
    }

    const read = (o: Outcome<number>, lines: string[]): Outcome<Read> => (o.threw ? o : { threw: false, value: { count: o.value, lines: lines.toSorted() } });
    const agree = (a: Read, b: Read) => a.count === b.count && a.lines.length === b.lines.length && a.lines.every((line, i) => line === b.lines[i]);
    const limit = (o: Outcome<number>) => o.threw && o.error instanceof LimitError;
    const tRead = read(t, tsLines);
    const rRead = read(r, rustLines);
    const differ = t.threw !== r.threw || limit(t) !== limit(r) || (!tRead.threw && !rRead.threw && !agree(tRead.value, rRead.value));

    if (differ) differences.add({ call: "ingestPack", kind: "pack", size: pack.length, ...firstDifference(tRead, rRead) });

    if (r.threw) throw r.error;

    return r.value;
  };
}

/** What each implementation answered, as a difference shows it. */
interface Answers {
  ts: string;
  rust: string;
}

/** The two readings as a difference shows them: what was thrown, or the first object one has and the other has not. */
function firstDifference(t: Outcome<Read>, r: Outcome<Read>): Answers {
  if (t.threw || r.threw) return { ts: shown(t, readShown), rust: shown(r, readShown) };

  const i = t.value.lines.findIndex((line, at) => line !== r.value.lines[at]);
  const at = i < 0 ? t.value.lines.length : i;

  return { ts: `${readShown(t.value)}; ${t.value.lines[at] ?? "no more"}`, rust: `${readShown(r.value)}; ${r.value.lines[at] ?? "no more"}` };
}

/** A check through the addon: the problem's text, or null; memory or a panic is thrown, never a problem. */
function rustProblem(check: () => void): string | null {
  try {
    check();

    return null;
  } catch (e) {
    const error = translated(e instanceof Error ? e : new Error(String(e)));

    if (error instanceof InputError) return error.message;

    throw error;
  }
}

async function loadAddon(mode: Mode) {
  try {
    return await import("grove-format-napi");
  } catch (e) {
    throw new Error(`GROVE_FORMAT=${mode} needs the Node addon, which did not load: build it with scripts/build-addon.sh`, { cause: e });
  }
}

const mode = modeOf(process.env.GROVE_FORMAT);
const addon = mode === "ts" ? undefined : await loadAddon(mode);

/** The differences found in this process under `both`; none under the other modes. */
export const differences = new Differences((d) =>
  process.emitWarning(`${d.call}(${d.kind}, ${d.size} bytes): the TypeScript gives ${d.ts}, the Rust ${d.rust}`, { code: "GROVE_FORMAT_DIFFERENCE" }),
);

/** The id of an object of type `kind` with content `data`, from the implementation GROVE_FORMAT chose. */
export const hashObject: HashObject = addon === undefined ? tsHashObject : mode === "both" ? both(tsHashObject, addon.hashObject, differences) : addon.hashObject;

/**
 * Reads a pushed pack and hands every object to `sink`, as pack-read.ts's `ingestPack` does,
 * from the implementation GROVE_FORMAT chose. The Rust hands a blob's data on empty: the store
 * keeps only a blob's type.
 */
export const ingestPack: IngestPack =
  addon === undefined ? tsIngestPack : mode === "both" ? bothIngestPack(rustIngestPack(addon), differences) : rustIngestPack(addon);

/** Why a commit, tree or tag is not well formed by `git fsck --strict`'s rules, or null. */
export function fsckObject(type: ObjectType, data: Buffer): string | null {
  if (addon === undefined) return tsFsckObject(type, data);

  const rust = () => rustProblem(() => addon.checkObject(type, data));

  if (mode !== "both") return rust();

  return compared({ call: "fsckObject", kind: type, size: data.length, agree: sameProblem, show: problemShown }, () => tsFsckObject(type, data), rust, differences);
}

const specialShown = (files: Special[]) => (files.length ? files.map((f) => `${f.oid} ${f.kind}`).join(", ") : "none");

/** The blobs a well-formed tree names .gitmodules or .gitattributes (as files), whose content git checks too. */
export function specialFiles(tree: Buffer): Iterable<Special> {
  if (addon === undefined) return tsSpecialFiles(tree);

  const rust = () => rustCall(() => addon.specialFiles(tree)).map((f) => ({ oid: f.id, kind: f.kind }));

  if (mode !== "both") return rust();

  const agree = (a: Special[], b: Special[]) => specialShown(a) === specialShown(b);

  return compared({ call: "specialFiles", kind: "tree", size: tree.length, agree, show: specialShown }, () => [...tsSpecialFiles(tree)], rust, differences);
}

/** What a .gitmodules or .gitattributes says that git refuses, or null. */
export function specialFileProblem(kind: SpecialFile, blob: Buffer): string | null {
  if (addon === undefined) return tsSpecialFileProblem(kind, blob);

  const rust = () => rustProblem(() => addon.checkSpecial(kind, blob));

  if (mode !== "both") return rust();

  return compared({ call: "specialFileProblem", kind, size: blob.length, agree: sameProblem, show: problemShown }, () => tsSpecialFileProblem(kind, blob), rust, differences);
}

/** Whether a filesystem reads `name` as `.git`. */
export function isDotGit(name: Buffer): boolean {
  if (addon === undefined) return tsIsDotGit(name);

  const rust = () => rustCall(() => addon.isDotGit(name));

  if (mode !== "both") return rust();

  return compared({ call: "isDotGit", kind: "name", size: name.length, agree: (a, b) => a === b, show: String }, () => tsIsDotGit(name), rust, differences);
}
