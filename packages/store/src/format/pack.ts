// Packfiles: reading the packs git pushes (deltas resolved, thin packs completed) and
// streaming the packs we send.
import { createHash } from "node:crypto";
import { type ZlibOptions, inflateSync } from "node:zlib";
import { LimitError } from "../errors.js";
import { applyDelta, readVarint } from "./delta.js";
import { type ObjectType, hashObject } from "./objects.js";
import { compress, decompress, fit } from "./zlib.js";

const TYPE_NUM = { commit: 1, tree: 2, blob: 3, tag: 4 } as const satisfies Record<ObjectType, number>;
const NUM_TYPE = new Map<number, ObjectType>([[1, "commit"], [2, "tree"], [3, "blob"], [4, "tag"]]);
const OFS_DELTA = 6;
const REF_DELTA = 7;

/** An object as stored: its zlib-compressed content, which is also its packfile body. */
export interface StoredObject {
  oid: string;
  type: ObjectType;
  size: number;
  z: Buffer;
}

/**
 * A delta an object arrived as in a pushed pack: its base, the delta's own size and its
 * compressed bytes (the pack entry's body). Kept so packs we send can reuse it, as git does.
 */
export interface StoredDelta {
  base: string;
  size: number;
  z: Buffer;
}

/** One entry of a pack we send: a whole object, or a delta against `base`. */
export type PackEntry = StoredObject | (StoredDelta & { oid: string });

interface Entry {
  offset: number;
  kind: number;
  size: number;
  start: number;
  end: number;
  baseOffset?: number;
  baseOid?: string;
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

/** Inflates one zlib stream at the start of `b` to find its length and what it makes. */
function inflatedLength(b: Buffer, size: number, delta: boolean): Inflated {
  const r = inflateWithInfo(b, { ...fit(size), info: true });

  if (!("engine" in r)) throw new Error("zlib returned no engine info");

  const used = r.engine.bytesWritten;

  r.engine.close(); // otherwise each engine's native memory waits for the garbage collector

  if (r.buffer.length !== size) throw new Error(`pack entry inflates to ${r.buffer.length} bytes, its header says ${size}`);

  if (!delta) return { used, resultSize: size };

  const base = readVarint(r.buffer, 0);

  return { used, resultSize: readVarint(r.buffer, base.next).value };
}

/** Limits a pushed pack must keep; checked before anything is stored. */
export interface PackLimits {
  maxObjects: number;
  maxObjectBytes: number;
}

export interface Resolved {
  type: ObjectType;
  data: Buffer;
}

/** Where every entry of a pack is, and how many deltas use each base. */
interface PackIndex {
  entries: Entry[];
  baseUses: Map<number, number>;
  baseOidUses: Map<string, number>;
}

const tooLarge = (size: number, limits: PackLimits) =>
  `an object of ${(size / 1048576).toFixed(1)} MiB, over the limit of ${limits.maxObjectBytes / 1048576} MiB per file`;

function indexPack(pack: Buffer, count: number, limits: PackLimits | undefined): PackIndex {
  const entries: Entry[] = [];
  const baseUses = new Map<number, number>();
  const baseOidUses = new Map<string, number>();
  let p = 12;

  for (let i = 0; i < count; i++) {
    const offset = p;
    let c = pack.readUInt8(p++);
    const kind = (c >> 4) & 7;
    let size = c & 15;

    for (let shift = 4; c & 0x80; shift += 7) {
      c = pack.readUInt8(p++);
      size += (c & 0x7f) * 2 ** shift;
    }

    const e: Entry = { offset, kind, size, start: 0, end: 0 };

    if (kind === OFS_DELTA) {
      c = pack.readUInt8(p++);
      let ofs = c & 0x7f;

      while (c & 0x80) {
        c = pack.readUInt8(p++);
        ofs = (ofs + 1) * 128 + (c & 0x7f);
      }

      e.baseOffset = offset - ofs;
      baseUses.set(e.baseOffset, (baseUses.get(e.baseOffset) ?? 0) + 1);
    } else if (kind === REF_DELTA) {
      e.baseOid = pack.subarray(p, p + 20).toString("hex");
      p += 20;
      baseOidUses.set(e.baseOid, (baseOidUses.get(e.baseOid) ?? 0) + 1);
    } else if (!NUM_TYPE.has(kind)) {
      throw new Error(`bad pack entry type ${kind} at ${offset}`);
    }

    e.start = p;

    // The header's size sizes zlib's output buffer, so it is checked before inflating.
    if (limits && size > limits.maxObjectBytes) throw new LimitError(tooLarge(size, limits));

    const { used, resultSize } = inflatedLength(pack.subarray(p), size, kind >= OFS_DELTA);

    if (limits && resultSize > limits.maxObjectBytes) {
      throw new LimitError(tooLarge(resultSize, limits));
    }

    p += used;
    e.end = p;
    entries.push(e);
  }

  return { entries, baseUses, baseOidUses };
}

/**
 * Reads a packfile and hands every object to `sink`, without holding the whole pack's objects
 * in memory: a first pass finds where each entry is; the second resolves deltas in order and
 * keeps a delta base only until its last delta is done. Whole objects keep the pack's own
 * compressed bytes. `lookup` finds bases outside the pack (git sends "thin" packs).
 */
export async function ingestPack(
  pack: Buffer,
  lookup: (oid: string) => Promise<Resolved | null>,
  sink: (o: StoredObject, delta: StoredDelta | undefined) => Promise<void>,
  limits?: PackLimits,
): Promise<number> {
  if (pack.length === 0) return 0;

  if (pack.length < 32 || pack.subarray(0, 4).toString("ascii") !== "PACK") throw new Error("not a packfile");

  const count = pack.readUInt32BE(8);

  if (limits && count > limits.maxObjects) throw new LimitError(`${count} objects in one push, over the limit of ${limits.maxObjects}`);

  const trailer = createHash("sha1").update(pack.subarray(0, pack.length - 20)).digest();

  if (!trailer.equals(pack.subarray(pack.length - 20))) throw new Error("pack checksum mismatch");

  const { entries, baseUses, baseOidUses } = indexPack(pack, count, limits);

  // Pass 2: resolve in pack order (an ofs-delta's base always comes earlier).
  const byOffset = new Map<number, Resolved>();
  const byOid = new Map<string, Resolved>();
  const offsetOid = new Map<number, string>();
  // zlib's sync calls return slices of a larger output buffer; anything kept is copied to its
  // exact size, or each small object would pin a whole chunk (tens of KiB) until it is freed.
  const exact = (b: Buffer) => Buffer.from(b);

  const done = async (e: Entry, type: ObjectType, data: Buffer, z: Buffer) => {
    const oid = hashObject(type, data);

    offsetOid.set(e.offset, oid);

    const base = e.baseOffset === undefined ? e.baseOid : offsetOid.get(e.baseOffset);
    const delta = base !== undefined && base !== oid ? { base, size: e.size, z: Buffer.from(pack.subarray(e.start, e.end)) } : undefined;

    await sink({ oid, type, size: data.length, z }, delta);

    if (baseUses.has(e.offset)) byOffset.set(e.offset, { type, data: exact(data) });

    if (baseOidUses.has(oid)) byOid.set(oid, { type, data: exact(data) });
  };

  const release = <K>(uses: Map<K, number>, held: Map<K, Resolved>, key: K) => {
    const n = (uses.get(key) ?? 1) - 1;

    if (n > 0) {
      uses.set(key, n);

      return;
    }

    uses.delete(key);
    held.delete(key);
  };

  const baseOf = async (e: Entry, outside: boolean): Promise<Resolved | null> => {
    if (e.baseOffset !== undefined) return byOffset.get(e.baseOffset) ?? null;

    if (e.baseOid === undefined) return null;

    return byOid.get(e.baseOid) ?? (outside ? await lookup(e.baseOid) : null);
  };

  const resolveDelta = async (e: Entry, base: Resolved) => {
    const data = applyDelta(base.data, decompress(pack.subarray(e.start, e.end), e.size));

    await done(e, base.type, data, Buffer.from(compress(data)));

    if (e.baseOffset !== undefined) release(baseUses, byOffset, e.baseOffset);
    else if (e.baseOid !== undefined) release(baseOidUses, byOid, e.baseOid);
  };

  let pending: Entry[] = [];

  for (const e of entries) {
    const type = NUM_TYPE.get(e.kind);

    if (type !== undefined) {
      const raw = pack.subarray(e.start, e.end);

      await done(e, type, decompress(raw, e.size), Buffer.from(raw));
      continue;
    }

    const base = await baseOf(e, true);

    if (base) await resolveDelta(e, base);
    else pending.push(e);
  }

  // Deltas whose base came later in the pack (rare): repeat until nothing is left.
  while (pending.length) {
    const next: Entry[] = [];

    for (const e of pending) {
      const base = await baseOf(e, false);

      if (base) await resolveDelta(e, base);
      else next.push(e);
    }

    if (next.length === pending.length) throw new Error(`unresolvable deltas: ${next.length}`);

    pending = next;
  }

  return count;
}

function entryHeader(kind: number, size: number): Buffer {
  const head: number[] = [];
  let c = (kind << 4) | (size & 15);
  let rest = Math.floor(size / 16);

  while (rest) {
    head.push(c | 0x80);
    c = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }

  head.push(c);

  return Buffer.from(head);
}

/** An ofs-delta's distance to its base, in git's big-endian base-128 with the +1 per byte. */
function ofsBytes(distance: number): Buffer {
  const out = [distance & 127];
  let rest = Math.floor(distance / 128);

  while (rest) {
    rest--;
    out.unshift(128 | (rest & 127));
    rest = Math.floor(rest / 128);
  }

  return Buffer.from(out);
}

/**
 * Streams a packfile of `count` entries. Stored objects and deltas are already compressed, so
 * this only adds headers and the checksum. A delta whose base was sent earlier in this pack is
 * an ofs-delta when `ofs` is allowed; otherwise it names its base (a ref-delta), which the
 * caller guarantees is in the pack or, for a thin pack, on the client.
 */
export async function* packStream(count: number, entries: AsyncIterable<PackEntry>, ofs = true): AsyncGenerator<Buffer> {
  const sha = createHash("sha1");
  const header = Buffer.alloc(12);

  header.write("PACK", 0, "ascii");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(count, 8);
  sha.update(header);
  yield header;

  // Where each entry starts, for ofs-deltas: an oid string and a number per object.
  const offsets = new Map<string, number>();
  let pos = 12;
  let n = 0;

  for await (const o of entries) {
    const h = packEntryHeader(o, ofs ? offsets : undefined, pos);

    offsets.set(o.oid, pos);
    sha.update(h);
    sha.update(o.z);
    pos += h.length + o.z.length;
    yield Buffer.concat([h, o.z]);
    n++;
  }

  if (n !== count) throw new Error(`pack: promised ${count} objects, wrote ${n}`);

  yield sha.digest();
}

function packEntryHeader(o: PackEntry, offsets: Map<string, number> | undefined, pos: number): Buffer {
  if ("type" in o) return entryHeader(TYPE_NUM[o.type], o.size);

  const baseAt = offsets?.get(o.base);

  if (baseAt !== undefined) return Buffer.concat([entryHeader(OFS_DELTA, o.size), ofsBytes(pos - baseAt)]);

  return Buffer.concat([entryHeader(REF_DELTA, o.size), Buffer.from(o.base, "hex")]);
}
