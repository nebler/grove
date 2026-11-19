// Reading the packs git pushes, in two passes as git's index-pack does. The first finds where
// each entry is and what it makes, inflating each within the size its header claims. The second
// resolves every object, deltas against their bases, thin packs completed from the repository, and
// hands each on without holding the whole pack's objects in memory.
import { createHash } from "node:crypto";
import { type ZlibOptions, inflateSync } from "node:zlib";
import { LimitError } from "../errors.js";
import type { Meter } from "../meter.js";
import { applyDelta, readVarint } from "./delta.js";
import type { ObjectType } from "./objects.js";
import { type StoredDelta, type StoredObject, NUM_TYPE, OFS_DELTA, REF_DELTA } from "./pack.js";
import { hashObject } from "./switch.js";
import { bounded, compress, decompress, inflateOptions } from "./zlib.js";

/** The most one pack entry, or what a delta makes, may be (the per-file limit), and how many a pack may hold. */
export interface PackLimits {
  maxObjectBytes: number;
  maxObjects: number;
}

export interface Entry {
  offset: number;
  kind: number;
  /** What the entry's zlib stream makes: the object, or for a delta the delta itself. */
  size: number;
  start: number;
  end: number;
  baseOffset?: number;
  baseOid?: string;
}

/** Where every entry of a pack is, and how many deltas use each base. */
export interface PackIndex {
  entries: Entry[];
  baseUses: Map<number, number>;
  baseOidUses: Map<string, number>;
}

interface InflateInfo {
  buffer: Buffer;
  engine: { bytesWritten: number; close(): void };
}

// With `info: true` zlib returns the engine beside the output (Node's zlib docs); @types/node
// only declares the Buffer, so the result is checked before use.
const inflateWithInfo: (b: Buffer, o: ZlibOptions & { info: true }) => Buffer | InflateInfo = inflateSync;

interface Inflated {
  /** Compressed bytes the stream took. */
  used: number;
  /** The size of the object an entry makes: its own, or for a delta its result's. */
  resultSize: number;
}

/** Inflates one zlib stream at the start of `b`, refusing one that makes more than `size` bytes. */
function inflatedLength(b: Buffer, size: number, delta: boolean): Inflated {
  const r = bounded(size, () => inflateWithInfo(b, { ...inflateOptions(size), info: true }));

  if (!("engine" in r)) throw new Error("zlib returned no engine info");

  const used = r.engine.bytesWritten;

  r.engine.close(); // otherwise each engine's native memory waits for the garbage collector

  if (r.buffer.length !== size) throw new Error(`pack entry inflates to ${r.buffer.length} bytes, its header says ${size}`);

  if (!delta) return { used, resultSize: size };

  const base = readVarint(r.buffer, 0);

  return { used, resultSize: readVarint(r.buffer, base.next).value };
}

const tooLarge = (size: number, limits: PackLimits) =>
  `an object of ${(size / 1048576).toFixed(1)} MiB, over the limit of ${limits.maxObjectBytes / 1048576} MiB per file`;

interface EntryHeader {
  e: Entry;
  /** Where the entry's zlib stream starts. */
  next: number;
}

// An entry's size and an ofs-delta's offset take at most 8 bytes: 53 bits or more, past any
// number JavaScript counts exactly. A longer one is refused before it is summed.
const HEADER_BYTES = 8;

const tooLong = (offset: number) => new Error(`pack entry at ${offset}: a number over ${HEADER_BYTES} bytes`);

/** Reads an entry's header at `offset`: its kind and size, and where its base is for a delta. */
function readEntryHeader(pack: Buffer, offset: number): EntryHeader {
  let p = offset;
  let c = pack.readUInt8(p++);
  const kind = (c >> 4) & 7;
  let size = c & 15;

  for (let i = 1; c & 0x80; i++) {
    if (i === HEADER_BYTES) throw tooLong(offset);

    c = pack.readUInt8(p++);
    size += (c & 0x7f) * 2 ** (7 * i - 3);
  }

  const e: Entry = { offset, kind, size, start: 0, end: 0 };

  if (kind === OFS_DELTA) {
    c = pack.readUInt8(p++);
    let ofs = c & 0x7f;

    for (let i = 1; c & 0x80; i++) {
      if (i === HEADER_BYTES) throw tooLong(offset);

      c = pack.readUInt8(p++);
      ofs = (ofs + 1) * 128 + (c & 0x7f);
    }

    e.baseOffset = offset - ofs;

    if (e.baseOffset < 12) throw new Error(`ofs-delta at ${offset} points before the pack`);
  } else if (kind === REF_DELTA) {
    e.baseOid = pack.subarray(p, p + 20).toString("hex");
    p += 20;
  } else if (!NUM_TYPE.has(kind)) {
    throw new Error(`bad pack entry type ${kind} at ${offset}`);
  }

  return { e, next: p };
}

const count = <K>(uses: Map<K, number>, key: K) => uses.set(key, (uses.get(key) ?? 0) + 1);

/**
 * The first pass: every entry's place, each inflated within the size its header claims. Each is
 * charged to the meter before the second pass does the work: its own size, and for a delta its
 * result's. That bounds a push's CPU however small the pack (each entry is inflated twice, and a
 * delta's result compressed again). A 64 MiB pack of an ordinary repository makes 10 to 20 times
 * its size: expressjs/express is 11 MiB of packs and 158 MiB of objects.
 */
export function indexPack(pack: Buffer, entryCount: number, limits: PackLimits, meter: Meter): PackIndex {
  const entries: Entry[] = [];
  const baseUses = new Map<number, number>();
  const baseOidUses = new Map<string, number>();
  let p = 12;

  for (let i = 0; i < entryCount; i++) {
    const { e, next } = readEntryHeader(pack, p);

    if (!Number.isSafeInteger(e.size) || e.size > limits.maxObjectBytes) throw new LimitError(tooLarge(e.size, limits));

    meter.charge("bytes", e.size);

    // An entry ends before the trailer: its stream is read from the entries' bytes alone.
    const { used, resultSize } = inflatedLength(pack.subarray(next, pack.length - 20), e.size, e.kind >= OFS_DELTA);

    if (resultSize > limits.maxObjectBytes) throw new LimitError(tooLarge(resultSize, limits));

    if (e.kind >= OFS_DELTA) meter.charge("bytes", resultSize);

    if (e.baseOffset !== undefined) count(baseUses, e.baseOffset);

    if (e.baseOid !== undefined) count(baseOidUses, e.baseOid);

    e.start = next;
    e.end = next + used;
    p = e.end;
    entries.push(e);
  }

  // As git's index-pack: nothing between the last entry and the trailer.
  if (p !== pack.length - 20) throw new Error("pack has junk at the end");

  return { entries, baseUses, baseOidUses };
}

export interface Resolved {
  type: ObjectType;
  data: Buffer;
}

// Delta bases wait in memory until their last delta. A pack can make many large ones from few
// bytes (32 MiB of zeros compresses to 32 KiB), so what is held at once has its own bound.
export const BASE_BYTES = 256 << 20;

/** The bases deltas still need, each until its last delta is done, within BASE_BYTES. */
class HeldBases<K> {
  readonly #uses: Map<K, number>;
  readonly #held = new Map<K, Resolved>();
  readonly #total: { bytes: number };

  constructor(uses: Map<K, number>, total: { bytes: number }) {
    this.#uses = uses;
    this.#total = total;
  }

  needs(key: K): boolean {
    return this.#uses.has(key);
  }

  get(key: K): Resolved | undefined {
    return this.#held.get(key);
  }

  hold(key: K, o: Resolved) {
    // An entry the pack holds twice is held once, and released once.
    if (this.#held.has(key)) return;

    this.#total.bytes += o.data.length;

    if (this.#total.bytes > BASE_BYTES) throw new LimitError(`the pack's delta bases need over ${BASE_BYTES >> 20} MiB held at once`);

    // zlib's sync calls return slices of a larger output buffer; a kept one is copied to its
    // exact size, or each small object would pin a whole chunk until it is freed.
    this.#held.set(key, { type: o.type, data: Buffer.from(o.data) });
  }

  /** One delta of `key` is done; the base goes once its last one is. */
  release(key: K) {
    const n = (this.#uses.get(key) ?? 1) - 1;

    if (n > 0) {
      this.#uses.set(key, n);

      return;
    }

    this.#uses.delete(key);
    this.#total.bytes -= this.#held.get(key)?.data.length ?? 0;
    this.#held.delete(key);
  }
}

function checkHeader(pack: Buffer, limits: PackLimits): number {
  if (pack.length < 32 || pack.subarray(0, 4).toString("ascii") !== "PACK") throw new Error("not a packfile");

  // As git's index-pack: 2 is what git writes, 3 differs only in ways no entry here uses.
  const version = pack.readUInt32BE(4);

  if (version !== 2 && version !== 3) throw new Error(`pack version ${version} is not supported`);

  const count = pack.readUInt32BE(8);

  if (count > limits.maxObjects) throw new LimitError(`over the limit of ${limits.maxObjects} objects in one push`);

  const trailer = createHash("sha1").update(pack.subarray(0, pack.length - 20)).digest();

  if (!trailer.equals(pack.subarray(pack.length - 20))) throw new Error("pack checksum mismatch");

  return count;
}

/** Deltas waiting for a base not resolved yet, by that base's key (its offset, or its oid). */
class Waiting<K> {
  readonly #by = new Map<K, Entry[]>();

  add(key: K, e: Entry) {
    const list = this.#by.get(key);

    if (list) list.push(e);
    else this.#by.set(key, [e]);
  }

  /** The deltas waiting on `key`, which no longer wait. */
  take(key: K): Entry[] {
    const list = this.#by.get(key) ?? [];

    this.#by.delete(key);

    return list;
  }

  keys(): K[] {
    return [...this.#by.keys()];
  }

  has(key: K): boolean {
    return this.#by.has(key);
  }

  get size() {
    return this.#by.size;
  }
}

/** Finds a thin pack's base outside it (charged as it is read), null if there is none. */
export type Lookup = (oid: string) => Promise<Resolved | null>;

/**
 * Reads a packfile and hands every object to `sink`. After the first pass (`indexPack`), the
 * second resolves each object as soon as its base is, as git's index-pack does: a delta whose base
 * comes later waits, filed under that base, and is resolved right after it, with everything
 * waiting on it in turn (from an explicit stack). So every entry is resolved once, in linear time,
 * whatever the pack's order. A base is held in memory only until its last delta is done. A whole
 * object keeps the pack's own compressed bytes; a delta's result is compressed again.
 *
 * A ref-delta whose base the pack never made has its base outside the pack (git sends "thin"
 * packs): `lookup` finds each such base once, after the pass. Memory is bounded by the limits and
 * BASE_BYTES, whatever the pack claims.
 */
export async function ingestPack(
  pack: Buffer,
  lookup: Lookup,
  sink: (o: StoredObject, delta: StoredDelta | undefined, data: Buffer, whole: boolean) => Promise<void>,
  limits: PackLimits,
  meter: Meter,
): Promise<number> {
  if (pack.length === 0) return 0;

  const count = checkHeader(pack, limits);
  const { entries, baseUses, baseOidUses } = indexPack(pack, count, limits, meter);
  const total = { bytes: 0 };
  const byOffset = new HeldBases(baseUses, total);
  const byOid = new HeldBases(baseOidUses, total);
  const offsetOid = new Map<number, string>();
  const waitingOffset = new Waiting<number>();
  const waitingOid = new Waiting<string>();

  /** Stores an object, which came `whole` or as a delta, and holds it if deltas will need it; returns its oid. */
  const done = async (e: Entry, type: ObjectType, data: Buffer, z: Buffer, whole: boolean): Promise<string> => {
    const oid = hashObject(type, data);

    offsetOid.set(e.offset, oid);

    const base = e.baseOffset === undefined ? e.baseOid : offsetOid.get(e.baseOffset);
    const delta = base !== undefined && base !== oid ? { base, size: e.size, z: Buffer.from(pack.subarray(e.start, e.end)) } : undefined;

    await sink({ oid, type, size: data.length, z }, delta, data, whole);

    if (byOffset.needs(e.offset)) byOffset.hold(e.offset, { type, data });

    if (byOid.needs(oid)) byOid.hold(oid, { type, data });

    return oid;
  };

  /** Resolves `first` (with its base, for a delta), then every delta waiting on what it made. */
  const settle = async (first: Entry, firstBase: Resolved | null) => {
    const stack: [Entry, Resolved | null][] = [[first, firstBase]];

    for (let item = stack.pop(); item; item = stack.pop()) {
      const [e, base] = item;
      const raw = pack.subarray(e.start, e.end);
      const type = NUM_TYPE.get(e.kind);
      let oid: string;

      if (type !== undefined) {
        oid = await done(e, type, decompress(raw, e.size), Buffer.from(raw), true);
      } else if (base === null) {
        throw new Error(`delta at ${e.offset} lost its base`);
      } else {
        const data = applyDelta(base.data, decompress(raw, e.size));

        oid = await done(e, base.type, data, Buffer.from(compress(data)), false);

        if (e.baseOffset !== undefined) byOffset.release(e.baseOffset);
        else if (e.baseOid !== undefined) byOid.release(e.baseOid);
      }

      for (const child of waitingOffset.take(e.offset)) stack.push([child, byOffset.get(e.offset) ?? null]);

      for (const child of waitingOid.take(oid)) stack.push([child, byOid.get(oid) ?? null]);
    }
  };

  for (const e of entries) {
    if (NUM_TYPE.has(e.kind)) await settle(e, null);
    else if (e.baseOffset !== undefined) {
      const base = byOffset.get(e.baseOffset);

      if (base) await settle(e, base);
      else waitingOffset.add(e.baseOffset, e);
    } else if (e.baseOid !== undefined) {
      const base = byOid.get(e.baseOid);

      if (base) await settle(e, base);
      else waitingOid.add(e.baseOid, e);
    }
  }

  for (const oid of waitingOid.keys()) {
    // Resolving an earlier one may have resolved this one's base inside the pack.
    const base = waitingOid.has(oid) ? await lookup(oid) : null;

    if (base) for (const e of waitingOid.take(oid)) await settle(e, base);
  }

  if (waitingOffset.size || waitingOid.size) throw new Error(`unresolvable deltas: bases of ${waitingOffset.size + waitingOid.size} never resolved`);

  return count;
}
