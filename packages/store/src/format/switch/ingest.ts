// A push's reading of its pack through the switch: the Rust's reading, and `both`'s comparison of
// it with the TypeScript's.
import { inflateSync } from "node:zlib";
import { LimitError } from "../../errors.js";
import { Meter } from "../../meter.js";
import { BASE_BYTES, type Lookup, type PackLimits, type Resolved, ingestPack as tsIngestPack } from "../pack-read.js";
import type { StoredDelta, StoredObject } from "../pack.js";
import { type Differences, type Outcome, outcome, settled, shown, sha1, differences } from "./both.js";
import { type Addon, started, inForce } from "./mode.js";
import { NO_LIMIT_BYTES, bytesLimit, objectsLimit, rustCall, asBuffer } from "./rust.js";

const mode = inForce.mode;
const addon = started.addon;

/**
 * What a pack's reading hands the store for each object: as `ingestPack` in pack-read.ts. Each
 * reading also says whether the object came whole (`whole`), its body then the entry's own
 * stream; the store does not read it.
 */
export type Sink = (o: StoredObject, delta: StoredDelta | undefined, data: Buffer, whole?: boolean) => Promise<void>;

type IngestPack = (pack: Buffer, lookup: Lookup, sink: Sink, limits: PackLimits, meter: Meter) => Promise<number>;

/**
 * What a step of the Rust's reading costs at most, its objects' bytes kept and inflated (or one
 * object): 8 MiB, the size at which receive.ts cuts its transactions (BATCH_BYTES). The two count
 * differently: a transaction counts what is stored (compressed bytes and a row's overhead), a step
 * also what each object inflates to, so a step hands on at most a transaction's worth, often less.
 */
const STEP_BYTES = 8 << 20;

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

/**
 * Reads a pushed pack and hands every object to `sink`, as pack-read.ts's `ingestPack` does,
 * from the implementation GROVE_FORMAT chose. The Rust hands a blob's data on empty: the store
 * keeps only a blob's type.
 */
export const ingestPack: IngestPack =
  addon === undefined ? tsIngestPack : mode === "both" ? bothIngestPack(rustIngestPack(addon), differences) : rustIngestPack(addon);
