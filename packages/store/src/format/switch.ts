// Which implementation of the format layer runs: the TypeScript beside this file, or the Rust
// crate (crates/format) through its Node addon (crates/format-napi). GROVE_FORMAT chooses, read
// once when this module loads:
//
// - unset, or empty: the Rust, if the addon loads; if it is not there (a clone where nobody ran
//   scripts/build-addon.sh, or a machine with no Rust), the TypeScript, and the switch says so
//   once, as a Node warning with the code GROVE_FORMAT_FALLBACK. So a clone without Rust runs.
//   An addon that is there and does not load fails this module's loading, as under `rust`.
// - `ts`: the TypeScript. The addon is never loaded.
// - `rust`: the addon. If it cannot be loaded, loading this module fails at once.
// - `both`: both run and the Rust's answer is used, but for gc's marking, where only what both
//   call dead is deleted (`bothMark`). Where the two differ (another value, or one
//   throws and the other does not), the difference is counted, the last 100 are kept in
//   `differences`, and each is logged once as a Node warning with the code
//   GROVE_FORMAT_DIFFERENCE (the store's log seam is per repository and does not reach here; on
//   the server the warning is in the container's log). A difference is never thrown.
//
// This is the only file that imports the addon. Through it go `hashObject`, a push's reading of
// its pack (`ingestPack`) and the checks a ref move makes of what it reaches (`fsckObject`,
// `specialFiles`, `specialFileProblem`) and of a path (`isDotGit`). When a push checks its
// objects does not change with the mode: it stores them in quarantine as it reads the pack, and
// the walk that decides whether a ref may move checks the objects it reaches. Through it go too
// what a client asks (a push's commands, `readPush`; a fetch's request, `readFetchV2` and
// `readFetchV1`; a ref's name, `validRefName`), what the server says it can do (`advertisement`),
// and every pkt-line the server writes (`pkt`, `sideband`, `FLUSH`, `DELIM`); and a fetch's walk
// for which of its haves and wants the refs reach (`reached`, driven in reached.ts); and gc's
// marking of what it keeps (`mark`, driven in marked.ts).
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { InputError, LimitError } from "../errors.js";
import { type Allowance, type Counter, Meter } from "../meter.js";
import { isDotGit as tsIsDotGit } from "./dotnames.js";
import { fsckObject as tsFsckObject, specialFiles as tsSpecialFiles } from "./fsck.js";
import { type SpecialFile, specialFileProblem as tsSpecialFileProblem, submoduleInputs } from "./gitmodules.js";
import type { Db } from "../db.js";
import type { Row, Sql, SqlValue } from "../sql.js";
import { type ObjectType, type RawEntry, ZERO, rawEntries, hashObject as tsHashObject } from "./objects.js";
import { BASE_BYTES, type Lookup, type PackLimits, type Resolved, ingestPack as tsIngestPack } from "./pack-read.js";
import type { StoredDelta, StoredObject } from "./pack.js";
import { DELIM as TS_DELIM, FLUSH as TS_FLUSH, pkt as tsPkt, sideband as tsSideband } from "./pktline.js";
import { type CheckStore, type Checked, type NewCheck, type NewChecks, rustChecks, tsChecks } from "./checked.js";
import { type Mark, type Marking, type Verdict, closeAfterError, closeAll, rustMark, tsMark } from "./marked.js";
import { type NewWalk, type Reached, rustReached, tsReached } from "./reached.js";
import { validRefName as tsValidRefName } from "./refname.js";
import {
  type AdvertisedRef,
  type FetchV1,
  type FetchV2,
  type Head,
  type Push,
  type PushCommand,
  type RefPrefixes,
  type Service,
  advertisement as tsAdvertisement,
  readFetchV1 as tsReadFetchV1,
  readFetchV2 as tsReadFetchV2,
  readPush as tsReadPush,
} from "./request.js";

export type Mode = "ts" | "rust" | "both";

type HashObject = (kind: ObjectType, data: Uint8Array) => string;

/**
 * What a pack's reading hands the store for each object: as `ingestPack` in pack-read.ts. Each
 * reading also says whether the object came whole (`whole`), its body then the entry's own
 * stream; the store does not read it.
 */
export type Sink = (o: StoredObject, delta: StoredDelta | undefined, data: Buffer, whole?: boolean) => Promise<void>;

type IngestPack = (pack: Buffer, lookup: Lookup, sink: Sink, limits: PackLimits, meter: Meter) => Promise<number>;

type Special = { oid: string; kind: SpecialFile };

/** The calls that go through this switch. */
export type Call =
  | "hashObject"
  | "ingestPack"
  | "reached"
  | "mark"
  | "check"
  | "fsckObject"
  | "specialFiles"
  | "specialFileProblem"
  | "isDotGit"
  | "readPush"
  | "readFetchV2"
  | "refsWanted"
  | "readFetchV1"
  | "validRefName"
  | "advertisement"
  | "pkt"
  | "sideband"
  | "FLUSH"
  | "DELIM";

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

/**
 * The mode GROVE_FORMAT's value names, or undefined when it is unset or empty (the default, which
 * depends on whether the addon loads); any other value is an error naming the three.
 */
export function modeOf(value: string | undefined): Mode | undefined {
  if (value === undefined || value === "") return undefined;

  if (value === "ts" || value === "rust" || value === "both") return value;

  throw new Error(`GROVE_FORMAT is "${value}": it must be rust (the default, where the addon is built), ts or both`);
}

/**
 * The mode this process runs and why: GROVE_FORMAT chose it, or it was unset and the addon
 * loaded (`default`, the Rust), or it was unset and the addon is not there (`fallback`, the
 * TypeScript, with why).
 */
export type InForce = { mode: Mode; why: "chosen" } | { mode: "rust"; why: "default" } | { mode: "ts"; why: "fallback"; cause: string };

/** `inForce` as the start line says it: `format rust (the default)`, `format ts: the addon is not built`. */
export function formatShown(f: InForce): string {
  switch (f.why) {
    case "chosen":
      return `format ${f.mode}`;
    case "default":
      return "format rust (the default)";
    case "fallback":
      return `format ts: ${f.cause}`;
  }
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
 * The objects each says came whole must be the same, by id and body byte for byte, as often as
 * each came: a body one hands on more often than the other is a difference, whichever it is. The
 * TypeScript's reading is charged to a meter of its own with what the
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
    // Every body the TypeScript says came whole, with its id, as often as it came.
    const tsBodies: [string, string][] = [];

    const replayed: Lookup = async (oid) => {
      const base = given.get(oid) ?? null;

      if (base) own.charge("bytes", base.data.length);

      return base;
    };

    const tsSink: Sink = async (o, delta, data, whole) => {
      tsLines.push(objectLine(o, delta, sha1(data), dataShown(o, data, false)));

      if (whole) tsBodies.push([o.oid, sha1(o.z)]);
    };

    const t = await settled(() => tsIngestPack(pack, replayed, tsSink, limits, own));

    // Each whole body of one side without a match among the other's is a difference. Each side's
    // leftovers are written on its own side, so a leftover can never meet its like on the other.
    for (const [oid, body] of unmatched(rustWhole, tsBodies)) rustLines.push(`${oid} came whole, its body ${body}`);

    for (const [oid, body] of unmatched(tsBodies, rustWhole)) tsLines.push(`${oid} came whole, its body ${body}`);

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

/**
 * A binding's walks as reached.ts's driver takes them: each call's error made the store's
 * (`translated`), so that a walk past its memory is a LimitError, and a stored commit or tag it
 * cannot read an InputError with the core's code (`walk.bad_commit`, `walk.bad_tag`), which refuses
 * that fetch with git's ERR line, as a limit does.
 */
export const walksOf =
  (binding: Pick<Addon, "ReachWalk">): NewWalk =>
  (limits, targets, scope) => {
    const walk = rustCall(() => new binding.ReachWalk(limits, targets, scope));

    return {
      tips: (page) => rustCall(() => walk.tips(page)),
      step: (maxIds) => rustCall(() => walk.step(maxIds)),
      answer: (answers) => rustCall(() => walk.answer(answers)),
      reached: (ids) => rustCall(() => walk.reached(ids)),
      mark: (stored) => rustCall(() => walk.mark(stored)),
      work: () => rustCall(() => walk.work()),
      close: () => rustCall(() => walk.close()),
    };
  };

/** A binding's push check as checked.ts's driver takes it: each call's error made the store's (`translated`). */
export const checksOf =
  (binding: Pick<Addon, "CheckWalk">): NewCheck =>
  (limits) => {
    const check = rustCall(() => new binding.CheckWalk(limits));

    return {
      root: (id, mustBe) => rustCall(() => check.root(id, mustBe)),
      step: (maxIds) => rustCall(() => check.step(maxIds)),
      answer: (answers) => rustCall(() => check.answer(answers)),
      specials: () => rustCall(() => check.specials()),
      kept: (id, kind, problem) => rustCall(() => check.kept(id, kind, problem)),
      judge: (id, kind, blob) => rustCall(() => check.judge(id, kind, blob)),
      refusal: () => rustCall(() => check.refusal()),
      checked: () => rustCall(() => check.checked()),
      reached: (ids) => rustCall(() => check.reached(ids)),
      forget: () => rustCall(() => check.forget()),
      work: () => rustCall(() => check.work()),
      close: () => rustCall(() => check.close()),
    };
  };

/** What a move's check came to, as `both` compares it: the verdict, what leaves quarantine, whether the old target is still reached, and what the meter had left. */
const checkedShown = (c: Checked, left: Allowance) =>
  `${c.ok ? `ok, ${c.checked.length} out of quarantine (${c.checked.join(" ") || "none"}), the old target ${c.oldReached ? "" : "not "}reached` : `refused: ${c.reason}`}, ${left.bytes} bytes, ${left.items} items and ${left.reach} of reach left`;

/**
 * The problems whose TypeScript words name the input at fault after them, and the Rust's do not
 * (the core's `FsckError` stops before the pusher's bytes): each with the type of the object it is
 * found in, what the TypeScript puts between the words and the input, and the inputs of that kind
 * an object holds: a tree's entries' modes or names, a .gitmodules' names or values as git reads
 * them (crates/format/tests/connect_vectors.rs reads the one at the problem's offset; no offset
 * crosses the binding, so each input of the kind is a candidate). A refusal
 * of one of these that differs only so is a change of words, not of verdict (docs/development.md's
 * table of words has a row for each).
 */
const WORDED: [string, ObjectType, string, (object: Buffer) => string[]][] = [
  ["bad mode", "tree", " ", (tree) => entriesOf(tree).map((e) => e.mode)],
  ["bad name", "tree", " ", (tree) => entriesOf(tree).map((e) => `"${e.name.toString("latin1")}"`)],
  ["duplicate entry", "tree", " ", (tree) => entriesOf(tree).map((e) => `"${e.name.toString("latin1")}"`)],
  ["disallowed submodule name", "blob", ": ", (blob) => submoduleInputs(blob, "name")],
  ["disallowed submodule url", "blob", ": ", (blob) => submoduleInputs(blob, "url")],
  ["disallowed submodule path", "blob", ": ", (blob) => submoduleInputs(blob, "path")],
  ["disallowed submodule update setting", "blob", ": ", (blob) => submoduleInputs(blob, "update")],
];

/** A tree's entries, as far as they parse. */
function entriesOf(tree: Buffer): RawEntry[] {
  const out: RawEntry[] = [];

  try {
    for (const e of rawEntries(tree)) out.push(e);
  } catch {
    // A truncated entry ends what can be named.
  }

  return out;
}

/**
 * Of two refusals' texts, which of WORDED's problems they differ in alone; or none. They do where
 * the Rust's is `<type> <id>: <words>` and the TypeScript's is the Rust's, what it puts between,
 * and one of the inputs of that kind `object` (the bytes of the object both name) holds: which may
 * be empty, a submodule of no name. Where the switch has not got the object (null), a difference
 * in text is a difference.
 */
export function wordedAlone(ts: string, rust: string, object: Buffer | null): string | undefined {
  if (object === null) return undefined;

  const named = /^(tree|blob) [0-9a-f]{40}: (.*)$/s.exec(rust);
  const form = WORDED.find(([words, type, between]) => named?.[1] === type && named[2] === words && ts.startsWith(`${rust}${between}`));

  if (form === undefined) return undefined;

  const [words, , between, inputs] = form;

  return inputs(object).includes(ts.slice(rust.length + between.length)) ? words : undefined;
}

/** The id of the object a refusal names (`tree <id>: …`), or null. */
const refusedIn = (reason: string) => /^(?:tree|blob) ([0-9a-f]{40}): /.exec(reason)?.[1] ?? null;

/** The bytes of `oid`, the push's own in memory or read on a meter of their own; null where they cannot be had within it. */
async function objectAt(store: CheckStore, oid: string): Promise<Buffer | null> {
  const pushed = store.pushed(oid)?.data;

  if (pushed !== undefined) return pushed;

  try {
    return await store.aside().blob(oid);
  } catch (e) {
    if (e instanceof LimitError) return null;

    throw e;
  }
}

/** A check's refusal in other words alone, logged with a code of its own: it is no difference, and is not counted with them. */
const wordingLogged = (d: Difference) =>
  process.emitWarning(`${d.call}(${d.kind}, ${d.size} bytes): the TypeScript gives ${d.ts}, the Rust ${d.rust}`, { code: "GROVE_FORMAT_WORDING" });

/** Why a move both checks took is refused where they differ in what it came to (what leaves quarantine, the old target, or a meter). */
const DIFFERED = "the TypeScript's and the Rust's checks differ";

/** A verdict a check would keep on a special file. */
interface KeptVerdict {
  oid: string;
  kind: SpecialFile;
  problem: string | null;
}

/** A store's `keep` that holds each verdict in `into`, by `${oid} ${kind}`, and writes nothing. */
const keepingIn = (into: Map<string, KeptVerdict>) => (oid: string, kind: SpecialFile, problem: string | null) => {
  into.set(`${oid} ${kind}`, { oid, kind, problem });

  return Promise.resolve();
};

/**
 * A push's check under `both`: for each move, the TypeScript checks on a meter of its own, with
 * the request's limits and what it had left (`aside`); then the Rust on the request's meter; each on
 * its own graph of the call. Neither writes a verdict on a special file as it checks: each says what
 * it would keep, and once both have returned, a verdict is kept, in the Rust's words, only where both
 * judged that file alike (both no problem, or both a problem), so that a file the two judge
 * otherwise is never read from a verdict at a later check, but judged again by both. A ref
 * moves only if both say ok and agree on what it came to: for this call, as for gc's marking, the
 * stricter answer is used, not the Rust's, since the walk's verdict is what lets a ref name a graph.
 * Where the two differ in the verdict, the text, what leaves quarantine, whether the old target is
 * reached, or what the meter had left, the difference is counted, the move is refused (with the
 * Rust's text where it refused, the TypeScript's where it alone did, else DIFFERED), and both graphs
 * are forgotten, so that a later move of the call reads again what one of them met and the other
 * did not. Where both refuse, the pusher is told the Rust's text. A refusal that differs
 * only in the input the TypeScript names after the problem (WORDED) is no difference: it is logged
 * with a code of its own, `GROVE_FORMAT_WORDING`, and not counted, and the graphs, which agree, are
 * kept (docs/development.md's table of words). A check that throws (the storage's error, which
 * fails the call) is thrown, the Rust's first.
 */
export function bothChecks(ts: NewChecks, rust: NewChecks, differences: Differences, reworded: (d: Difference) => void = wordingLogged): NewChecks {
  return () => {
    const [tc, rc] = [ts(), rust()];

    return {
      mode: "both",
      async check(store: CheckStore, root, old) {
        // What each would keep, held until both have returned.
        const [tk, rk] = [new Map<string, KeptVerdict>(), new Map<string, KeptVerdict>()];
        const aside = { ...store.aside(), keep: keepingIn(tk) };
        const t = await settled(() => tc.check(aside, root, old));
        const r = await settled(() => rc.check({ ...store, keep: keepingIn(rk) }, root, old));

        if (r.threw) throw r.error;

        if (t.threw) throw t.error;

        // Only a verdict both reached alike is kept, in the Rust's words: one either did not reach,
        // or the other judged otherwise, is judged again by both at the next check.
        for (const [key, v] of rk) {
          const w = tk.get(key);

          if (w !== undefined && (w.problem === null) === (v.problem === null)) await store.keep(v.oid, v.kind, v.problem);
        }

        const [tv, rv] = [t.value, r.value];
        const [ts, rs] = [checkedShown(tv, aside.left()), checkedShown(rv, store.left())];

        if (ts !== rs) {
          const id = !tv.ok && !rv.ok && checkedShown({ ...tv, reason: "" }, aside.left()) === checkedShown({ ...rv, reason: "" }, store.left()) ? refusedIn(rv.reason) : null;
          const words = !tv.ok && !rv.ok && id !== null ? wordedAlone(tv.reason, rv.reason, await objectAt(store, id)) : undefined;
          const d = { call: "check" as const, kind: root.type ?? "object", size: 40, ts, rust: rs };

          // A refusal in other words alone: the two agree, and the graphs are kept.
          if (words !== undefined) reworded(d);
          else {
            differences.add(d);
            tc.forget();
            rc.forget();

            // Any other difference refuses the move: no ref moves, and nothing leaves quarantine.
            return !rv.ok ? rv : !tv.ok ? tv : { ok: false, reason: DIFFERED };
          }
        }

        return rv;
      },
      forget: () => {
        tc.forget();
        rc.forget();
      },
      close: () => closeAll([() => rc.close(), () => tc.close()]),
    };
  };
}

/** What a meter has left of each counter. */
const leftOf = (meter: Meter): Allowance => ({ bytes: meter.left("bytes"), items: meter.left("items"), reach: meter.left("reach") });

/** What `reached` came to, as `both` compares it: the targets reached, sorted, and what the meter had left after. */
interface Walked {
  found: string[];
  left: Allowance;
}

const walkedShown = (w: Walked) => `${w.found.join(" ") || "nothing"} reached, ${w.left.bytes} bytes, ${w.left.items} items and ${w.left.reach} of reach left`;

/**
 * Whether a statement reads objects' bodies. Those it reads by id, which cannot change while a
 * request holds its share of the repository's lock: an object's bytes are its id's, and gc, the
 * one that deletes, waits for the lock alone. So `both`'s second walk reads them again, rather than
 * hold what the first read (up to the meter's `reach` of commits) until it is over.
 */
const readsBodies = (query: string) => query.includes("hex(z)");

/**
 * The most `both` keeps of the rows the Rust's walk got, to answer the TypeScript's walk with
 * (`Answered`), counted as `answerBytes` counts them. A walk that gets more (a want on a deleted
 * branch of a large history: about a million rows) is not compared, so that a mode for testing,
 * which end-to-end runs use on the server, does not hold several hundred MiB outside every limit.
 */
export const REPLAY_BYTES = 32 << 20;

/** The answers a walk got from the database, by statement and parameters, in the order it got them, and their bytes as `answerBytes` counts them; null once those passed the bound, when none is kept. */
interface Answered {
  rows: Map<string, Row[][]> | null;
  bytes: number;
}

const statementKey = (query: string, params: SqlValue[]) => JSON.stringify([query, ...params.map(String)]);

// What V8 holds for a kept answer beside its text, measured on the heap after a collection while
// the rows of a whole walk were kept: 53.2 MiB for a line of 51,000 commits (one row a statement)
// and 13.1 MiB for 20,000 commits read 400 a statement. A count of the rows' text alone (64 bytes
// a row, 8 a value) came to a sixth of the first, and left the statements' keys out.
const STATEMENT_BYTES = 320;
const ROW_BYTES = 352;
const VALUE_BYTES = 32;

/**
 * What keeping one answer is counted as holding: for the statement its key and
 * `STATEMENT_BYTES`, for each row `ROW_BYTES`, and for each value `VALUE_BYTES` and the length
 * of its text. The rows kept are ids, types and sizes (bodies are never kept). Within a tenth of
 * what V8 held in both measurements above, which a test holds to within twice.
 */
export function answerBytes(query: string, params: SqlValue[], rows: Row[]): number {
  let n = STATEMENT_BYTES + statementKey(query, params).length;

  for (const row of rows) {
    n += ROW_BYTES;

    for (const v of Object.values(row)) n += VALUE_BYTES + String(v).length;
  }

  return n;
}

/** `sql`, keeping in `answered` every answer but those that read bodies, until they pass `bound`; then none. */
const recording =
  (answered: Answered, bound: number) =>
  (sql: Sql): Sql => ({
    async execute<R extends Row = Row>(query: string, ...params: SqlValue[]): Promise<R[]> {
      const rows = await sql.execute<R>(query, ...params);
      const kept = answered.rows;

      if (kept && !readsBodies(query)) {
        const key = statementKey(query, params);

        answered.bytes += answerBytes(query, params, rows);

        if (answered.bytes > bound) answered.rows = null;
        else kept.set(key, [...(kept.get(key) ?? []), rows]);
      }

      return rows;
    },
    transaction: (fn) => sql.transaction(fn),
  });

/**
 * `sql`, answering a statement the first walk made as the database answered it then, each answer
 * once and in order: the refs and which commits and tags there were, as they were when the first
 * walk read them, though a write landed since. A statement the first walk did not make, or one that
 * reads bodies, goes to the database.
 */
const replaying =
  (answered: Answered) =>
  (sql: Sql): Sql => ({
    execute<R extends Row = Row>(query: string, ...params: SqlValue[]): Promise<R[]> {
      const rows = answered.rows?.get(statementKey(query, params))?.shift();

      // SAFETY: these rows are the database's answer to this very statement, which `recording`
      // kept as the rows it returned to a caller who named the same columns.
      return rows === undefined ? sql.execute<R>(query, ...params) : Promise.resolve(rows as R[]);
    },
    transaction: (fn) => sql.transaction(fn),
  });

/**
 * `reached` under `both`: the Rust walks on the request's meter, and its answer is used; then the
 * TypeScript walks the same database, charged to a meter of its own with what the request's had
 * left before the Rust's walk, so that the request is charged once, and answered what the Rust's
 * walk was answered (`replaying`), so that a write that lands between the two walks is no
 * difference. The two must reach the same targets and leave the same on each counter, or both
 * refuse, for a limit or not alike. Where the Rust's walk got more rows than `replayBytes`, they
 * are dropped as it goes, the TypeScript does not walk, and one warning says so, with a code of its
 * own (`GROVE_FORMAT_UNCOMPARED`): it is no difference.
 */
export function bothReached(ts: Reached, rust: Reached, differences: Differences, replayBytes = REPLAY_BYTES): Reached {
  return async (d, targets) => {
    const own = new Meter(leftOf(d.meter));
    const answered: Answered = { rows: new Map(), bytes: 0 };

    const outcomeOf = async (walk: Reached, on: Db): Promise<Outcome<Walked>> => {
      const o = await settled(() => walk(on, targets));

      return o.threw ? o : { threw: false, value: { found: [...o.value].toSorted(), left: leftOf(on.meter) } };
    };

    const r = await outcomeOf(rust, d.through(recording(answered, replayBytes), d.meter));

    if (!answered.rows) {
      process.emitWarning(`reached(ids, ${targets.length * 40} bytes): not compared, the Rust's walk got over ${replayBytes} bytes of rows to answer the TypeScript's with`, { code: "GROVE_FORMAT_UNCOMPARED" });

      if (r.threw) throw r.error;

      return new Set(r.value.found);
    }

    const t = await outcomeOf(ts, d.through(replaying(answered), own));
    const limit = (o: Outcome<Walked>) => o.threw && o.error instanceof LimitError;
    const differ = t.threw !== r.threw || limit(t) !== limit(r) || (!t.threw && !r.threw && walkedShown(t.value) !== walkedShown(r.value));

    if (differ) differences.add({ call: "reached", kind: "ids", size: targets.length * 40, ts: shown(t, walkedShown), rust: shown(r, walkedShown) });

    if (r.threw) throw r.error;

    // The Rust's answer, which it reached on the request's meter.
    return new Set(r.value.found);
  };
}

/** The most ids of each side a difference of gc's marking lists. */
const SHOWN_IDS = 20;

/**
 * The rows one marking keeps that the other deletes, as `bothMark` gathers them: how many, and the
 * first SHOWN_IDS ids met, each once (an object's row and its quarantine's are one id), so that a
 * whole subtree the two disagree on is not held to be shown.
 */
class Keeps {
  rows = 0;
  readonly ids: string[] = [];

  add(oid: string) {
    this.rows += 1;

    if (this.ids.length < SHOWN_IDS && !this.ids.includes(oid)) this.ids.push(oid);
  }

  shown(): string {
    return `keeps ${this.rows} rows the other deletes${this.ids.length ? `, the first ${this.ids.join(" ")}` : ""}`;
  }
}

/**
 * gc's marking under `both`: the Rust marks, then the TypeScript, on the same database, which
 * gc's lock keeps as it is (it holds the lock alone, so no write lands between the two walks and
 * nothing is replayed); then each row's verdict is the two's where they agree, and `kept` where
 * they do not, so that gc deletes only what both call dead and takes out of quarantine only what
 * both call live: for this one call the stricter answer is used, not the Rust's, since it alone
 * deletes. Every row the two disagree on is counted. A marking that throws, as the walk or as a
 * page is asked, is thrown: gc deletes nothing. One gc is one difference at most: where only one
 * side threw as it walked, that; else, once the marking is closed, the rows each kept that the
 * other deletes (`Keeps`), and, where only one side threw as a page was asked, that it threw.
 * Both live sets are held at once until gc's pages are read: the TypeScript's `Set` (about 85
 * bytes an id) beside the Rust's walk (24 to 36), about 120 MB for a million objects.
 */
export function bothMark(ts: Mark, rust: Mark, differences: Differences): Mark {
  return async (d, roots) => {
    const r = await settled(() => rust(d, roots));
    const t = await settled(() => ts(d, roots));

    if (t.threw || r.threw) {
      if (t.threw !== r.threw) differences.add({ call: "mark", kind: "objects", size: roots.length * 40, ts: shown(t, () => "marks"), rust: shown(r, () => "marks") });

      // The one that marked holds its walk: freed before the other's error is thrown.
      const held = [r, t].flatMap((o) => (o.threw ? [] : [() => o.value.close()]));

      closeAfterError(held);

      throw r.threw ? r.error : t.threw ? t.error : new Error("neither threw");
    }

    const [tm, rm] = [t.value, r.value];
    const [tsKeeps, rustKeeps] = [new Keeps(), new Keeps()];
    // What each side came to as a page was asked, where only one threw: said in the gc's one difference.
    let threw: { ts: string; rust: string } | undefined;

    const asked = (oids: string[], call: (m: Marking) => Verdict[]): Verdict[] => {
      const [to, ro] = [outcome(() => call(tm)), outcome(() => call(rm))];

      if (to.threw || ro.threw) {
        if (to.threw !== ro.threw) threw = { ts: shown(to, () => "marks"), rust: shown(ro, () => "marks") };

        throw ro.threw ? ro.error : to.threw ? to.error : new Error("neither threw");
      }

      const [tv, rv] = [to.value, ro.value];

      return oids.map((oid, k) => {
        const [a, b] = [tv[k], rv[k]];

        if (a !== undefined && a === b) return a;

        (a === "live" ? tsKeeps : rustKeeps).add(oid);

        return "kept";
      });
    };

    /** The gc's one difference, if the two came to any. */
    const report = () => {
      const size = (tsKeeps.rows + rustKeeps.rows) * 40;

      if (threw) differences.add({ call: "mark", kind: "objects", size, ts: `${threw.ts}, and until then ${tsKeeps.shown()}`, rust: `${threw.rust}, and until then ${rustKeeps.shown()}` });
      else if (tsKeeps.rows || rustKeeps.rows) differences.add({ call: "mark", kind: "objects", size, ts: tsKeeps.shown(), rust: rustKeeps.shown() });
    };

    return {
      objects: (page) => asked(page.map((o) => o.oid), (m) => m.objects(page)),
      ids: (oids) => asked(oids, (m) => m.ids(oids)),
      close: () => {
        try {
          closeAll([() => rm.close(), () => tm.close()]);
        } finally {
          report();
        }
      },
    };
  };
}

/** Whether the addon is not there at all: its package, or the file its loader requires, which then throws MODULE_NOT_FOUND. */
const notBuilt = (e: Error) => "code" in e && e.code === "MODULE_NOT_FOUND";

/** The mode in force and the addon it runs with, from GROVE_FORMAT's value: see this file's head. */
async function decided(value: string | undefined): Promise<{ inForce: InForce; addon: Addon | undefined }> {
  const chosen = modeOf(value);

  if (chosen === "ts") return { inForce: { mode: "ts", why: "chosen" }, addon: undefined };

  if (chosen !== undefined) {
    try {
      return { inForce: { mode: chosen, why: "chosen" }, addon: await import("grove-format-napi") };
    } catch (e) {
      throw new Error(`GROVE_FORMAT=${chosen} needs the Node addon, which did not load: build it with scripts/build-addon.sh`, { cause: e });
    }
  }

  try {
    return { inForce: { mode: "rust", why: "default" }, addon: await import("grove-format-napi") };
  } catch (e) {
    // Only an addon that is not there: a fresh clone on a machine without Rust. One that is there
    // and does not load (built for another machine, or cut short) is a broken deployment, which
    // must not go on as the other implementation with a warning for its only sign.
    if (!(e instanceof Error) || !notBuilt(e)) {
      throw new Error("GROVE_FORMAT is unset and the Node addon is there but did not load: build it again with scripts/build-addon.sh, or set GROVE_FORMAT=ts", { cause: e });
    }

    const cause = "the addon is not built";

    process.emitWarning(`GROVE_FORMAT is unset and ${cause}: the format layer is the TypeScript. For the Rust, build the addon with scripts/build-addon.sh`, { code: "GROVE_FORMAT_FALLBACK" });

    return { inForce: { mode: "ts", why: "fallback", cause }, addon: undefined };
  }
}

const started = await decided(process.env.GROVE_FORMAT);

/** The mode this process runs, and why, decided once as this module loads. Code and tests ask this, never GROVE_FORMAT. */
export const inForce: InForce = started.inForce;

const mode = inForce.mode;
const addon = started.addon;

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

/** The work of every Rust walk of `reached` this process has finished: a test's count of what the Rust did, which V8 cannot see. */
let walked = 0;

/** What the Rust's walks of `reached` have done so far in this process (`walk::Reach::work`); 0 under `ts`. */
export const walkWork = () => walked;

/** Which of `targets` the refs reach (reached.ts), from the implementation GROVE_FORMAT chose. */
export const reached: Reached =
  addon === undefined
    ? tsReached
    : mode === "both"
      ? bothReached(
          tsReached,
          rustReached(walksOf(addon), (work) => {
            walked += work;
          }),
          differences,
        )
      : rustReached(walksOf(addon), (work) => {
          walked += work;
        });

/** The work of every Rust walk of gc's marking this process has finished, which V8 cannot see. */
let marked = 0;

/** What the Rust's walks of gc's marking have done so far in this process (`walk::Reach::work`); 0 under `ts`. */
export const markWork = () => marked;

const countMark = (work: number) => {
  marked += work;
};

/** gc's marking (marked.ts), from the implementation GROVE_FORMAT chose; under `both`, the stricter of the two. */
export const mark: Mark = addon === undefined ? tsMark : mode === "both" ? bothMark(tsMark, rustMark(walksOf(addon), countMark), differences) : rustMark(walksOf(addon), countMark);

/** The work of every Rust push check this process has closed, which V8 cannot see. */
let checkedWork = 0;

/** What the Rust's push checks have done so far in this process (`walk::Check::work`); 0 under `ts`. */
export const checkWork = () => checkedWork;

const countCheck = (work: number) => {
  checkedWork += work;
};

/** A push's checks before its refs move (checked.ts), from the implementation GROVE_FORMAT chose; under `both`, a ref moves only if both say ok. */
export const checks: NewChecks =
  addon === undefined ? tsChecks : mode === "both" ? bothChecks(tsChecks, rustChecks(checksOf(addon), countCheck), differences) : rustChecks(checksOf(addon), countCheck);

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

// What a client asks, and the lines the server writes.

/** Two byte strings alike, byte for byte. */
const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

/** What a difference shows of a request: its first 300 characters, since a request may hold 8 MiB. */
const clipped = <T>(show: (value: T) => string) => (value: T) => {
  const shownValue = show(value);

  return shownValue.length > 300 ? `${shownValue.slice(0, 300)}…` : shownValue;
};

/** Bytes as a difference shows them: their length and their hash. */
const bytesShown = (b: Uint8Array) => `${b.length} bytes, ${sha1(b)}`;

/**
 * What the core may read of a request: the lines the request's meter has left, and its bytes, or
 * `max` if that is fewer (a push's ref updates). The meter's Infinity, or a fraction, is made what
 * the core takes, as `coreLimits` makes them.
 */
const boundOf = (meter: Meter, max = Infinity) => ({ lines: bytesLimit(meter.left("items")), bytes: bytesLimit(Math.min(max, meter.left("bytes"))) });

/**
 * The Rust's refusal of a request's bound, in the store's words, as the TypeScript's reading
 * words it: past its bytes, the push's ref updates past `max` ("ref updates over 1024 KiB"),
 * or the meter's bytes; past its lines, the meter's items ("over 1048576 pkt-lines, ..."). The
 * code stays, the stable name of which bound it was. Any other error is the store's as
 * `translated` makes it.
 */
function requestError(thrown: Error, meter: Meter, max: number): Error {
  const error = translated(thrown);
  const code = "code" in error ? error.code : undefined;

  if (!(error instanceof LimitError)) return error;

  if (code === "pktline.too_many_lines") return Object.assign(meter.exhausted("items", error), { code });

  if (code === "pktline.too_much" && max <= meter.left("bytes")) return Object.assign(new LimitError(`ref updates over ${max / 1024} KiB`, { cause: error }), { code });

  if (code === "pktline.too_much") return Object.assign(meter.exhausted("bytes", error), { code });

  return error;
}

/** What a reading of a request counted, or charged: the core's `{ lines, bytes }`, items and bytes on the meter. */
type Spent = { lines: number; bytes: number };

/**
 * What the core counted of a request, which the addon writes into `counted` (`[lines, bytes]`) as
 * soon as the core returns, before it makes any JavaScript value; undefined if it did not (the
 * core was never called: an argument the addon refused, a panic before it).
 */
function countedOf(counted: Float64Array): Spent | undefined {
  const [lines = Number.NaN, bytes = Number.NaN] = counted;

  return Number.isSafeInteger(lines) && Number.isSafeInteger(bytes) ? { lines, bytes } : undefined;
}

/** Charges `meter` what a reading counted, a line an item, as the TypeScript charges it line by line. */
function charge(meter: Meter, spent: Spent) {
  meter.charge("items", spent.lines);
  meter.charge("bytes", spent.bytes);
}

/**
 * Runs a reading of a request in the addon within `meter` (and `max` bytes), then charges the
 * meter what the core counted, whether the reading returned or threw, whatever threw: a refused
 * reading did the work it counted before it refused, as the TypeScript's charges each line as it
 * reads it, and so did one whose result JavaScript made fail to be made (a setter on
 * `Object.prototype` that throws). The count is the one the addon wrote into `counted` before it
 * made anything JavaScript can see. What was charged is told to `charged` too. The refusal's
 * words are chosen before the charge, from what the meter had left when the reading began.
 */
function rustRead<T>(meter: Meter, max: number, call: (bound: Spent, counted: Float64Array) => T, charged: (spent: Spent) => void): T {
  const counted = new Float64Array([Number.NaN, Number.NaN]);

  const told = () => {
    const spent = countedOf(counted);

    if (spent !== undefined) {
      charge(meter, spent);
      charged(spent);
    }
  };

  let read: T;

  try {
    read = call(boundOf(meter, max), counted);
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const refusal = requestError(error, meter, max);

    told();

    throw refusal;
  }

  told();

  return read;
}

/**
 * A copy of what `meter` has left, for the TypeScript's reading under `both` (the request's meter
 * is the Rust's to charge), which counts what is taken from it, an Infinity too.
 */
class Tally extends Meter {
  readonly spent: Spent = { lines: 0, bytes: 0 };

  constructor(meter: Meter) {
    super({ bytes: meter.left("bytes"), items: meter.left("items"), reach: meter.left("reach") });
  }

  override take(c: Counter, n: number): boolean {
    const taken = super.take(c, n);

    if (taken && c === "items") this.spent.lines += n;

    if (taken && c === "bytes") this.spent.bytes += n;

    return taken;
  }
}

const spentShown = (s: Spent) => `charged ${s.lines} items and ${s.bytes} bytes`;

/**
 * Runs `ts` and `rust` on a request, answers with `rust`'s, and records a difference: one throws
 * and the other does not, they throw for a limit and not, the answers disagree, or they charged
 * the meter differently. A refusal's wording is not compared. The TypeScript charges a Tally of
 * what `meter` has left; the Rust charges `meter`, and says what it charged.
 */
function comparedRequest<T>(c: Comparison<T>, meter: Meter, ts: (meter: Meter) => T, rust: (charged: (spent: Spent) => void) => T, differences: Differences): T {
  const own = new Tally(meter);
  const rustSpent: Spent = { lines: 0, bytes: 0 };
  const t = outcome(() => ts(own));
  const r = outcome(() => rust((spent) => Object.assign(rustSpent, spent)));
  const limit = (o: Outcome<T>) => o.threw && o.error instanceof LimitError;
  const sameSpent = own.spent.lines === rustSpent.lines && own.spent.bytes === rustSpent.bytes;
  const differ = t.threw !== r.threw || limit(t) !== limit(r) || !sameSpent || (!t.threw && !r.threw && !c.agree(t.value, r.value));

  if (differ) differences.add({ call: c.call, kind: c.kind, size: c.size, ts: `${shown(t, c.show)}, ${spentShown(own.spent)}`, rust: `${shown(r, c.show)}, ${spentShown(rustSpent)}` });

  if (r.threw) throw r.error;

  return r.value;
}

const commandShown = (c: PushCommand) => `${c.old ?? "none"} ${c.new ?? "none"} ${Buffer.from(c.name).toString("latin1")} as ${c.text === null ? "no text" : JSON.stringify(c.text)}`;

const pushShown = (p: Push) => `${p.commands.map(commandShown).join("; ") || "no command"}, the pack at ${p.end}`;

/** Two readings of a push agree on every command (its ids, its name's bytes and its text) and on where the pack begins. What follows the NUL is acted on by neither. */
const samePush = (a: Push, b: Push) =>
  a.end === b.end && a.commands.length === b.commands.length && a.commands.every((c, i) => {
    const d = b.commands[i];

    return d !== undefined && c.old === d.old && c.new === d.new && c.text === d.text && sameBytes(c.name, d.name);
  });

/** What is told what a Rust reading charged, when nothing is to be told. */
const untold = () => {};

function rustReadPush(addon: Addon, body: Buffer, meter: Meter, maxRefBytes: number, charged: (spent: Spent) => void = untold): Push {
  const read = rustRead(meter, maxRefBytes, (bound, counted) => addon.readPush(bound, body, counted), charged);

  return { commands: read.commands, capabilities: read.capabilities, end: read.end };
}

/** The ref names to match, each followed by a NUL, in one buffer: one argument for the addon however many. */
const namesBuffer = (names: string[]) => Buffer.from(names.map((n) => `${n}\0`).join(""));

function rustReadFetchV2(addon: Addon, body: Buffer, meter: Meter, charged: (spent: Spent) => void = untold): FetchV2 {
  const read = rustRead(meter, Infinity, (bound, counted) => ({ ...addon.readFetchV2(bound, body, counted), bound }), charged);

  if (read.command === "end") return { command: "end" };

  if (read.command === "fetch") {
    const { wants, haves, done, ofsDelta, thinPack, includeTag } = read;

    return { command: "fetch", wants, haves, done, ofsDelta, thinPack, includeTag };
  }

  // The core reads the request again for its prefixes, charging nothing (the reading was charged
  // once), within the bound the first reading was given: `read.bound`, from before that reading
  // was charged, on purpose, so that the second reading reads what the first read.
  const prefixes: RefPrefixes = {
    wanted: (names) => Array.from(rustCall(() => addon.refsWanted(read.bound, body, namesBuffer(names))), (flag) => flag === 1),
  };

  return { command: "ls-refs", peel: read.peel, symrefs: read.symrefs, unborn: read.unborn, prefixes };
}

const fetchV2Shown = (f: FetchV2) => {
  if (f.command === "end") return "end";

  if (f.command === "ls-refs") return `ls-refs${f.peel ? " peel" : ""}${f.symrefs ? " symrefs" : ""}${f.unborn ? " unborn" : ""}`;

  const flags = [f.done && "done", f.ofsDelta && "ofs-delta", f.thinPack && "thin-pack", f.includeTag && "include-tag"].filter(Boolean).join(" ");

  return `fetch of ${f.wants.join(" ") || "no want"}, having ${f.haves.join(" ") || "none"}${flags ? `, ${flags}` : ""}`;
};

/** Two readings of a v2 request agree on its command and all it asks; an ls-refs' prefixes are compared when they are asked which refs they want. */
const sameFetchV2 = (a: FetchV2, b: FetchV2) => fetchV2Shown(a) === fetchV2Shown(b);

/** An ls-refs' prefixes under `both`: each asking runs both, compares their answers, and gives the Rust's. Neither charges the meter. */
function bothPrefixes(ts: RefPrefixes, rust: RefPrefixes, differences: Differences): RefPrefixes {
  return {
    wanted: (names) => {
      const shownFlags = (flags: boolean[]) => names.filter((_, i) => flags[i]).join(" ") || "none";
      const agree = (a: boolean[], b: boolean[]) => a.length === b.length && a.every((x, i) => x === b[i]);

      return compared({ call: "refsWanted", kind: "names", size: names.length, agree, show: clipped(shownFlags) }, () => ts.wanted(names), () => rust.wanted(names), differences);
    },
  };
}

function rustReadFetchV1(addon: Addon, body: Buffer, meter: Meter, charged: (spent: Spent) => void = untold): FetchV1 {
  const { wants, negotiation, ofsDelta, framing } = rustRead(meter, Infinity, (bound, counted) => addon.readFetchV1(bound, body, counted), charged);

  return { wants, negotiation, ofsDelta, framing };
}

const framingShown = (f: FetchV1["framing"]) => (f === "raw" ? "raw" : `side-band of ${f.packet}`);

const fetchV1Shown = (f: FetchV1) => `${f.wants.join(" ") || "no want"}, ${f.negotiation}${f.ofsDelta ? ", ofs-delta" : ""}, ${framingShown(f.framing)}`;

/** What a client asks, read by one implementation or by both. */
export interface Requests {
  readPush(body: Buffer, meter: Meter, maxRefBytes: number): Push;
  readFetchV2(body: Buffer, meter: Meter): FetchV2;
  readFetchV1(body: Buffer, meter: Meter): FetchV1;
}

/** What a client asks, read by the Rust (exported for a test that reads requests as `rust` does, beside the TypeScript's). */
export const rustRequests = (addon: Addon): Requests => ({
  readPush: (body, meter, maxRefBytes) => rustReadPush(addon, body, meter, maxRefBytes),
  readFetchV2: (body, meter) => rustReadFetchV2(addon, body, meter),
  readFetchV1: (body, meter) => rustReadFetchV1(addon, body, meter),
});

/**
 * What a client asks, read as `both` reads it: by the TypeScript and the Rust, answering with the
 * Rust's reading and charging the request's meter what the Rust counted, and adding to
 * `differences` every request on which the two differ, in what they read or in what they charged.
 * The switch's readings under `both` are these, with its own `differences`; a test may make its
 * own, to read requests as `both` does without counting them there.
 */
export function bothRequests(addon: Addon, differences: Differences): Requests {
  return {
    readPush: (body, meter, maxRefBytes) =>
      comparedRequest(
        { call: "readPush", kind: "push", size: body.length, agree: samePush, show: clipped(pushShown) },
        meter,
        (own) => tsReadPush(body, own, maxRefBytes),
        (charged) => rustReadPush(addon, body, meter, maxRefBytes, charged),
        differences,
      ),
    readFetchV2: (body, meter) => {
      let tsPrefixes: RefPrefixes | undefined;

      const ts = (own: Meter) => {
        const read = tsReadFetchV2(body, own);

        if (read.command === "ls-refs") tsPrefixes = read.prefixes;

        return read;
      };

      const read = comparedRequest({ call: "readFetchV2", kind: "fetch", size: body.length, agree: sameFetchV2, show: clipped(fetchV2Shown) }, meter, ts, (charged) => rustReadFetchV2(addon, body, meter, charged), differences);

      if (read.command !== "ls-refs") return read;

      // The TypeScript read no ls-refs: the difference is counted already, and the Rust's answers alone.
      return tsPrefixes === undefined ? read : { ...read, prefixes: bothPrefixes(tsPrefixes, read.prefixes, differences) };
    },
    readFetchV1: (body, meter) => {
      const agree = (a: FetchV1, b: FetchV1) => fetchV1Shown(a) === fetchV1Shown(b);

      return comparedRequest({ call: "readFetchV1", kind: "fetch", size: body.length, agree, show: clipped(fetchV1Shown) }, meter, (own) => tsReadFetchV1(body, own), (charged) => rustReadFetchV1(addon, body, meter, charged), differences);
    },
  };
}

/** The readings of requests GROVE_FORMAT chose: none under `ts`, whose are request.ts's. */
const requests = addon === undefined ? undefined : mode === "both" ? bothRequests(addon, differences) : rustRequests(addon);

/** A push's commands, as `readPush` in format/request.ts reads them, from the implementation GROVE_FORMAT chose, within the request's meter and `maxRefBytes` of ref updates. */
export function readPush(body: Buffer, meter: Meter, maxRefBytes: number): Push {
  return requests === undefined ? tsReadPush(body, meter, maxRefBytes) : requests.readPush(body, meter, maxRefBytes);
}

/** A protocol v2 request, from the implementation GROVE_FORMAT chose, within the request's meter. */
export function readFetchV2(body: Buffer, meter: Meter): FetchV2 {
  return requests === undefined ? tsReadFetchV2(body, meter) : requests.readFetchV2(body, meter);
}

/** A protocol v0/v1 fetch, from the implementation GROVE_FORMAT chose, within the request's meter. */
export function readFetchV1(body: Buffer, meter: Meter): FetchV1 {
  return requests === undefined ? tsReadFetchV1(body, meter) : requests.readFetchV1(body, meter);
}

/**
 * Whether a ref may be named `name`, in a move that deletes it (`deleting`) or any other: git's
 * check-ref-format, from the implementation GROVE_FORMAT chose. The TypeScript's takes a ref of
 * one part under refs/ (refs/x) in any move; the Rust's, as git's receive-pack, only to delete it.
 *
 * A string that is not well-formed (a lone surrogate) is no name in every mode, before either
 * looks at it: it has no UTF-8, and SQLite, like Buffer.from, would store it with U+FFFD in the
 * surrogate's place, another name than the one asked for.
 */
export function validRefName(name: string, deleting = false): boolean {
  if (!name.isWellFormed()) return false;

  if (addon === undefined) return tsValidRefName(name);

  const rust = () => rustCall(() => addon.validRefName(Buffer.from(name), deleting));

  if (mode !== "both") return rust();

  return compared({ call: "validRefName", kind: deleting ? "deleted" : "moved", size: Buffer.byteLength(name), agree: (a, b) => a === b, show: String }, () => tsValidRefName(name), rust, differences);
}

/** HEAD and the refs as the addon takes them, packed as its loader (crates/format-napi/index.js) says above its `advertisement`. */
function packedRefs(refs: AdvertisedRef[], head: Head) {
  return {
    head: Buffer.from(`${head.id ?? ZERO}${head.target}`),
    refs: Buffer.from(refs.map((r) => `${r.id}${r.peeled ?? ZERO}${r.name}\0`).join("")),
  };
}

/** What the server answers `GET info/refs?service=…`, from the implementation GROVE_FORMAT chose. */
export function advertisement(service: Service, refs: AdvertisedRef[], head: Head, v2: boolean): Buffer {
  if (addon === undefined) return tsAdvertisement(service, refs, head, v2);

  const rust = () => {
    const packed = packedRefs(refs, head);

    return asBuffer(rustCall(() => addon.advertisement(service, v2, packed.head, packed.refs)));
  };

  if (mode !== "both") return rust();

  return compared({ call: "advertisement", kind: service, size: refs.length, agree: sameBytes, show: bytesShown }, () => tsAdvertisement(service, refs, head, v2), rust, differences);
}

/** `data` as one pkt-line, from the implementation GROVE_FORMAT chose. */
export function pkt(data: string | Uint8Array): Buffer {
  if (addon === undefined) return tsPkt(data);

  const bytes = data instanceof Uint8Array ? data : Buffer.from(data);
  const rust = () => asBuffer(rustCall(() => addon.pkt(bytes)));

  if (mode !== "both") return rust();

  return compared({ call: "pkt", kind: "line", size: bytes.length, agree: sameBytes, show: bytesShown }, () => tsPkt(data), rust, differences);
}

/**
 * `data` in side-band packets of at most `packet` bytes on `band`, from the implementation
 * GROVE_FORMAT chose: the TypeScript's one packet at a time, the Rust's all of them in one buffer,
 * one call into the addon.
 */
export function sideband(band: number, data: Buffer, packet: number): Iterable<Buffer> {
  if (addon === undefined) return tsSideband(band, data, packet);

  const rust = () => asBuffer(rustCall(() => addon.sideband(band, data, packet)));

  if (mode !== "both") return [rust()];

  return [compared({ call: "sideband", kind: `band ${band}`, size: data.length, agree: sameBytes, show: bytesShown }, () => Buffer.concat([...tsSideband(band, data, packet)]), rust, differences)];
}

/** A constant packet, the Rust's under `rust` and `both` (compared with the TypeScript's once, as the switch loads). */
function constant(call: "FLUSH" | "DELIM", ts: Buffer, rust: () => Uint8Array): Buffer {
  if (mode === "ts") return ts;

  const r = asBuffer(rustCall(rust));

  if (mode !== "both") return r;

  return compared({ call, kind: "packet", size: ts.length, agree: sameBytes, show: bytesShown }, () => ts, () => r, differences);
}

/** The flush-pkt, which ends a section. */
export const FLUSH: Buffer = constant("FLUSH", TS_FLUSH, () => (addon === undefined ? TS_FLUSH : addon.FLUSH));

/** The delim-pkt, which separates the parts of a protocol v2 section. */
export const DELIM: Buffer = constant("DELIM", TS_DELIM, () => (addon === undefined ? TS_DELIM : addon.DELIM));
