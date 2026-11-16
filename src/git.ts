// Git's wire formats: pkt-lines, loose object encoding, and packfiles.
// Pure functions over bytes; nothing here knows about Rivet.
import { createHash } from "node:crypto";
import { type ZlibOptions, deflateSync, inflateSync } from "node:zlib";

export type ObjectType = "commit" | "tree" | "blob" | "tag";

export const ZERO = "0".repeat(40);

const dec = new TextDecoder();

// ---- pkt-line ----

export function pkt(data: string | Uint8Array): Buffer {
  const body = data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(data, "utf8");
  const len = (body.length + 4).toString(16).padStart(4, "0");

  return Buffer.concat([Buffer.from(len, "ascii"), body]);
}

export const FLUSH = Buffer.from("0000", "ascii");

/** A delim-pkt (0001), as `readPktLines` returns it. */
export const DELIM = Buffer.from("0001", "ascii");

export interface PktLines {
  lines: Buffer[];
  /** Where the next byte after the lines (and their flush) is. */
  end: number;
  flushed: boolean;
}

/** Reads pkt-lines from `buf` up to the first flush. A delim-pkt appears as `DELIM`. */
export function readPktLines(buf: Buffer, start = 0): PktLines {
  const lines: Buffer[] = [];
  let p = start;

  while (p + 4 <= buf.length) {
    const len = parseInt(buf.subarray(p, p + 4).toString("ascii"), 16);

    if (Number.isNaN(len)) throw new Error(`bad pkt-line length at ${p}`);

    if (len === 0) return { lines, end: p + 4, flushed: true };

    if (len === 1 || len === 2) {
      lines.push(DELIM);
      p += 4;
      continue;
    }

    if (len < 4 || p + len > buf.length) throw new Error(`truncated pkt-line at ${p}`);

    lines.push(buf.subarray(p + 4, p + len));
    p += len;
  }

  return { lines, end: p, flushed: false };
}

/** Wraps data in side-band-64k packets on `band` (1 data, 2 progress, 3 error). */
export function* sideband(band: number, data: Buffer): Generator<Buffer> {
  const max = 65520 - 5;

  for (let i = 0; i < data.length; i += max) {
    yield pkt(Buffer.concat([Buffer.from([band]), data.subarray(i, i + max)]));
  }
}

// ---- objects ----

export function hashObject(type: ObjectType, data: Uint8Array): string {
  return createHash("sha1").update(`${type} ${data.length}\0`).update(data).digest("hex");
}

export interface TreeEntry {
  mode: string;
  name: string;
  oid: string;
}

export function parseTree(data: Uint8Array): TreeEntry[] {
  const b = Buffer.from(data);
  const out: TreeEntry[] = [];
  let p = 0;

  while (p < b.length) {
    const sp = b.indexOf(0x20, p);
    const nul = b.indexOf(0, sp);

    if (sp < 0 || nul < 0 || nul + 21 > b.length) throw new Error("truncated tree entry");

    out.push({
      mode: b.subarray(p, sp).toString("ascii"),
      name: b.subarray(sp + 1, nul).toString("utf8"),
      oid: b.subarray(nul + 1, nul + 21).toString("hex"),
    });
    p = nul + 21;
  }

  return out;
}

/** Encodes a tree in git's order: by name, with directories compared as if they ended in "/". */
export function encodeTree(entries: TreeEntry[]): Buffer {
  const key = (e: TreeEntry) => Buffer.from(e.mode === "40000" ? `${e.name}/` : e.name);
  const sorted = entries.toSorted((a, b) => Buffer.compare(key(a), key(b)));

  return Buffer.concat(sorted.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.oid, "hex")]));
}

export interface Commit {
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

export function parseCommit(data: Uint8Array): Commit {
  const s = dec.decode(data);
  const split = s.indexOf("\n\n");
  const head = split < 0 ? s : s.slice(0, split);
  const c: Commit = { tree: "", parents: [], author: "", committer: "", message: split < 0 ? "" : s.slice(split + 2) };

  for (const line of head.split("\n")) {
    const sp = line.indexOf(" ");
    const k = line.slice(0, sp);
    const v = line.slice(sp + 1);

    if (k === "tree") c.tree = v;
    else if (k === "parent") c.parents.push(v);
    else if (k === "author") c.author = v;
    else if (k === "committer") c.committer = v;
  }

  return c;
}

export function encodeCommit(c: Commit): Buffer {
  const lines = [`tree ${c.tree}`, ...c.parents.map((p) => `parent ${p}`), `author ${c.author}`, `committer ${c.committer}`];

  return Buffer.from(`${lines.join("\n")}\n\n${c.message}`);
}

/** The object an annotated tag points at. */
export function tagTarget(data: Uint8Array): string | null {
  return /^object ([0-9a-f]{40})/.exec(dec.decode(data))?.[1] ?? null;
}

// ---- packfiles ----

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

// zlib's sync calls allocate output in chunks of 16 KiB by default, so inflating 30,000 small
// objects makes ~500 MB of garbage faster than the collector frees it. The pack header gives each
// entry's exact size, so the output buffer is sized to fit.
export const fit = (size: number): ZlibOptions => ({ chunkSize: Math.max(64, size + 1) });

interface InflateInfo {
  buffer: Buffer;
  engine: { bytesWritten: number; close(): void };
}

// With `info: true` zlib returns the engine beside the output (Node's zlib docs); @types/node
// only declares the Buffer, so the result is checked before use.
const inflateWithInfo: (b: Buffer, o: ZlibOptions & { info: true }) => Buffer | InflateInfo = inflateSync;

interface Varint {
  value: number;
  /** Where the next byte after it is. */
  next: number;
}

/** Reads a git varint (7 bits per byte, little-endian) at `p`. */
function readVarint(b: Buffer, p: number): Varint {
  let value = 0;
  let shift = 0;
  let c;

  do {
    c = b.readUInt8(p++);
    value += (c & 0x7f) * 2 ** shift;
    shift += 7;
  } while (c & 0x80);

  return { value, next: p };
}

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

/** A pack over a limit: the message goes back to git as the unpack error. */
export class PackLimitError extends Error {}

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
    if (limits && size > limits.maxObjectBytes) throw new PackLimitError(tooLarge(size, limits));

    const { used, resultSize } = inflatedLength(pack.subarray(p), size, kind >= OFS_DELTA);

    if (limits && resultSize > limits.maxObjectBytes) {
      throw new PackLimitError(tooLarge(resultSize, limits));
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

  if (limits && count > limits.maxObjects) throw new PackLimitError(`${count} objects in one push, over the limit of ${limits.maxObjects}`);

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
    const data = applyDelta(base.data, inflateSync(pack.subarray(e.start, e.end), fit(e.size)));

    await done(e, base.type, data, Buffer.from(deflateSync(data, { level: 1, ...fit(data.length) })));

    if (e.baseOffset !== undefined) release(baseUses, byOffset, e.baseOffset);
    else if (e.baseOid !== undefined) release(baseOidUses, byOid, e.baseOid);
  };

  let pending: Entry[] = [];

  for (const e of entries) {
    const type = NUM_TYPE.get(e.kind);

    if (type !== undefined) {
      const raw = pack.subarray(e.start, e.end);

      await done(e, type, inflateSync(raw, fit(e.size)), Buffer.from(raw));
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

export function applyDelta(base: Buffer, delta: Buffer): Buffer {
  const src = readVarint(delta, 0);

  if (src.value !== base.length) throw new Error("delta base size mismatch");

  const dst = readVarint(delta, src.next);
  const out = Buffer.alloc(dst.value);
  let p = dst.next;
  let o = 0;

  while (p < delta.length) {
    const op = delta.readUInt8(p++);

    if (op & 0x80) {
      let off = 0;
      let size = 0;

      for (let i = 0; i < 4; i++) if (op & (1 << i)) off += delta.readUInt8(p++) * 2 ** (8 * i);

      for (let i = 0; i < 3; i++) if (op & (1 << (4 + i))) size += delta.readUInt8(p++) * 2 ** (8 * i);

      if (size === 0) size = 0x10000;

      if (off + size > base.length || o + size > out.length) throw new Error("delta copy out of range");

      base.copy(out, o, off, off + size);
      o += size;
    } else if (op) {
      if (p + op > delta.length || o + op > out.length) throw new Error("delta insert out of range");

      delta.copy(out, o, p, p + op);
      o += op;
      p += op;
    } else throw new Error("bad delta op 0");
  }

  if (o !== out.length) throw new Error("delta result size mismatch");

  return out;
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
