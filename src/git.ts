// Git's wire formats: pkt-lines, loose object encoding, and packfiles.
// Pure functions over bytes; nothing here knows about Rivet.
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";

export type ObjectType = "commit" | "tree" | "blob" | "tag";
export const ZERO = "0".repeat(40);

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---- pkt-line ----

export function pkt(data: string | Uint8Array): Buffer {
  const body = typeof data === "string" ? Buffer.from(enc.encode(data)) : Buffer.from(data);
  const len = (body.length + 4).toString(16).padStart(4, "0");
  return Buffer.concat([Buffer.from(len, "ascii"), body]);
}
export const FLUSH = Buffer.from("0000", "ascii");

/** Reads pkt-lines from `buf` up to the first flush. A delim-pkt (0001) appears as `DELIM`. */
export const DELIM = Buffer.from("0001", "ascii");
export function readPktLines(buf: Buffer, start = 0): { lines: Buffer[]; end: number; flushed: boolean } {
  const lines: Buffer[] = [];
  let p = start;
  while (p + 4 <= buf.length) {
    const len = parseInt(buf.subarray(p, p + 4).toString("ascii"), 16);
    if (Number.isNaN(len)) throw new Error(`bad pkt-line length at ${p}`);
    if (len === 0) return { lines, end: p + 4, flushed: true };
    if (len === 1 || len === 2) { lines.push(DELIM); p += 4; continue; }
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

export interface TreeEntry { mode: string; name: string; oid: string }

export function parseTree(data: Uint8Array): TreeEntry[] {
  const b = Buffer.from(data);
  const out: TreeEntry[] = [];
  let p = 0;
  while (p < b.length) {
    const sp = b.indexOf(0x20, p);
    const nul = b.indexOf(0, sp);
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
  const key = (e: TreeEntry) => (e.mode === "40000" ? `${e.name}/` : e.name);
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(key(a)), Buffer.from(key(b))));
  return Buffer.concat(sorted.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.oid, "hex")]));
}

export interface Commit { tree: string; parents: string[]; author: string; committer: string; message: string }

export function parseCommit(data: Uint8Array): Commit {
  const s = dec.decode(data);
  const split = s.indexOf("\n\n");
  const head = split < 0 ? s : s.slice(0, split);
  const c: Commit = { tree: "", parents: [], author: "", committer: "", message: split < 0 ? "" : s.slice(split + 2) };
  for (const line of head.split("\n")) {
    const sp = line.indexOf(" ");
    const k = line.slice(0, sp), v = line.slice(sp + 1);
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

/** The objects a tag or commit or tree points at (not blobs' contents). */
export function references(type: ObjectType, data: Uint8Array): string[] {
  if (type === "commit") { const c = parseCommit(data); return [c.tree, ...c.parents]; }
  if (type === "tree") return parseTree(data).filter((e) => e.mode !== "160000").map((e) => e.oid);
  if (type === "tag") { const m = /^object ([0-9a-f]{40})/.exec(dec.decode(data)); return m ? [m[1]] : []; }
  return [];
}

// ---- packfiles ----

const TYPE_NUM: Record<ObjectType, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };
const NUM_TYPE: Record<number, ObjectType> = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" };

/** An object as stored: its zlib-compressed content, which is also its packfile body. */
export interface StoredObject { oid: string; type: ObjectType; size: number; z: Buffer }

/**
 * A delta an object arrived as in a pushed pack: its base, the delta's own size and its
 * compressed bytes (the pack entry's body). Kept so packs we send can reuse it, as git does.
 */
export interface StoredDelta { base: string; size: number; z: Buffer }

/** One entry of a pack we send: a whole object, or (with `base`) a delta against `base`. */
export interface PackEntry { oid: string; type?: ObjectType; size: number; z: Buffer; base?: string }

interface Entry { offset: number; kind: number; size: number; start: number; end: number; baseOffset?: number; baseOid?: string }

// zlib's sync calls allocate output in chunks of 16 KiB by default, so inflating 30,000 small
// objects makes ~500 MB of garbage faster than the collector frees it. The pack header gives each
// entry's exact size, so the output buffer is sized to fit.
export const fit = (size: number) => ({ chunkSize: Math.max(64, size + 1) });

/**
 * Inflates one zlib stream at the start of `b` and returns how many input bytes it used and,
 * for a delta, the size of the object it makes (from the delta's header).
 */
const inflatedLength = (b: Buffer, size: number, delta: boolean): { used: number; resultSize: number } => {
  const r = inflateSync(b, { info: true, ...fit(size) }) as unknown as { buffer: Buffer; engine: { bytesWritten: number; close(): void } };
  const used = r.engine.bytesWritten;
  r.engine.close(); // otherwise each engine's native memory waits for the garbage collector
  if (!delta) return { used, resultSize: size };
  let p = 0;
  const varint = () => { let v = 0, s = 0, c; do { c = r.buffer[p++]; v += (c & 0x7f) * 2 ** s; s += 7; } while (c & 0x80); return v; };
  varint(); // the base's size
  return { used, resultSize: varint() };
};

/** Limits a pushed pack must keep; checked before anything is stored. */
export interface PackLimits { maxObjects: number; maxObjectBytes: number }

/** A pack over a limit: the message goes back to git as the unpack error. */
export class PackLimitError extends Error {}

/**
 * Reads a packfile and hands every object to `sink`, without holding the whole pack's objects
 * in memory: a first pass finds where each entry is; the second resolves deltas in order and
 * keeps a delta base only until its last delta is done. Whole objects keep the pack's own
 * compressed bytes. `lookup` finds bases outside the pack (git sends "thin" packs).
 */
export async function ingestPack(
  pack: Buffer,
  lookup: (oid: string) => Promise<{ type: ObjectType; data: Buffer } | null>,
  sink: (o: StoredObject, delta?: StoredDelta) => Promise<void>,
  limits?: PackLimits,
): Promise<number> {
  if (pack.length === 0) return 0;
  if (pack.subarray(0, 4).toString("ascii") !== "PACK") throw new Error("not a packfile");
  const count = pack.readUInt32BE(8);
  if (limits && count > limits.maxObjects) throw new PackLimitError(`${count} objects in one push, over the limit of ${limits.maxObjects}`);
  const trailer = createHash("sha1").update(pack.subarray(0, pack.length - 20)).digest();
  if (!trailer.equals(pack.subarray(pack.length - 20))) throw new Error("pack checksum mismatch");

  // Pass 1: where each entry's compressed data starts and ends, and who is whose base.
  const entries: Entry[] = [];
  const baseUses = new Map<number, number>();
  const baseOidUses = new Map<string, number>();
  let p = 12;
  for (let i = 0; i < count; i++) {
    const offset = p;
    let c = pack[p++];
    const kind = (c >> 4) & 7;
    let size = c & 15;
    for (let shift = 4; c & 0x80; shift += 7) { c = pack[p++]; size += (c & 0x7f) * 2 ** shift; }
    const e: Entry = { offset, kind, size, start: 0, end: 0 };
    if (kind === 6) {
      c = pack[p++];
      let ofs = c & 0x7f;
      while (c & 0x80) { c = pack[p++]; ofs = ((ofs + 1) << 7) | (c & 0x7f); }
      e.baseOffset = offset - ofs;
      baseUses.set(e.baseOffset, (baseUses.get(e.baseOffset) ?? 0) + 1);
    } else if (kind === 7) {
      e.baseOid = pack.subarray(p, p + 20).toString("hex");
      p += 20;
      baseOidUses.set(e.baseOid, (baseOidUses.get(e.baseOid) ?? 0) + 1);
    }
    e.start = p;
    const { used, resultSize } = inflatedLength(pack.subarray(p), size, kind >= 6);
    if (limits && resultSize > limits.maxObjectBytes) {
      throw new PackLimitError(`an object of ${(resultSize / 1048576).toFixed(1)} MiB, over the limit of ${limits.maxObjectBytes / 1048576} MiB per file`);
    }
    p += used;
    e.end = p;
    entries.push(e);
  }

  // Pass 2: resolve in pack order (an ofs-delta's base always comes earlier).
  const byOffset = new Map<number, { type: ObjectType; data: Buffer }>();
  const byOid = new Map<string, { type: ObjectType; data: Buffer }>();
  const offsetOid = new Map<number, string>();
  // zlib's sync calls return slices of a larger output buffer; anything kept is copied to its
  // exact size, or each small object would pin a whole chunk (tens of KiB) until it is freed.
  const exact = (b: Buffer) => Buffer.from(b);
  const done = async (e: Entry, type: ObjectType, data: Buffer, z: Buffer) => {
    const oid = hashObject(type, data);
    offsetOid.set(e.offset, oid);
    const base = e.kind === 6 ? offsetOid.get(e.baseOffset!) : e.baseOid;
    const delta = base && base !== oid ? { base, size: e.size, z: Buffer.from(pack.subarray(e.start, e.end)) } : undefined;
    await sink({ oid, type, size: data.length, z }, delta);
    if (baseUses.has(e.offset)) byOffset.set(e.offset, { type, data: exact(data) });
    if (baseOidUses.has(oid)) byOid.set(oid, { type, data: exact(data) });
  };
  const release = (e: Entry) => {
    if (e.baseOffset !== undefined) {
      const n = baseUses.get(e.baseOffset)! - 1;
      if (n === 0) { baseUses.delete(e.baseOffset); byOffset.delete(e.baseOffset); } else baseUses.set(e.baseOffset, n);
    } else if (e.baseOid) {
      const n = baseOidUses.get(e.baseOid)! - 1;
      if (n === 0) { baseOidUses.delete(e.baseOid); byOid.delete(e.baseOid); } else baseOidUses.set(e.baseOid, n);
    }
  };
  let pending: Entry[] = [];
  for (const e of entries) {
    const raw = pack.subarray(e.start, e.end);
    if (e.kind >= 1 && e.kind <= 4) { await done(e, NUM_TYPE[e.kind], inflateSync(raw, fit(e.size)), Buffer.from(raw)); continue; }
    const base = e.kind === 6 ? byOffset.get(e.baseOffset!) : (byOid.get(e.baseOid!) ?? await lookup(e.baseOid!));
    if (!base) { pending.push(e); continue; }
    const data = applyDelta(base.data, inflateSync(raw, fit(e.size)));
    await done(e, base.type, data, Buffer.from(deflateSync(data, { level: 1, ...fit(data.length) })));
    release(e);
  }
  // Deltas whose base came later in the pack (rare): repeat until nothing is left.
  while (pending.length) {
    const next: Entry[] = [];
    for (const e of pending) {
      const base = e.kind === 6 ? byOffset.get(e.baseOffset!) : byOid.get(e.baseOid!);
      if (!base) { next.push(e); continue; }
      const data = applyDelta(base.data, inflateSync(pack.subarray(e.start, e.end), fit(e.size)));
      await done(e, base.type, data, Buffer.from(deflateSync(data, { level: 1, ...fit(data.length) })));
      release(e);
    }
    if (next.length === pending.length) throw new Error(`unresolvable deltas: ${next.length}`);
    pending = next;
  }
  return count;
}

function applyDelta(base: Buffer, delta: Buffer): Buffer {
  let p = 0;
  const varint = () => { let r = 0, s = 0, c; do { c = delta[p++]; r |= (c & 0x7f) << s; s += 7; } while (c & 0x80); return r; };
  const srcSize = varint();
  if (srcSize !== base.length) throw new Error("delta base size mismatch");
  const out = Buffer.alloc(varint());
  let o = 0;
  while (p < delta.length) {
    const op = delta[p++];
    if (op & 0x80) {
      let off = 0, size = 0;
      for (let i = 0; i < 4; i++) if (op & (1 << i)) off |= delta[p++] << (8 * i);
      for (let i = 0; i < 3; i++) if (op & (1 << (4 + i))) size |= delta[p++] << (8 * i);
      if (size === 0) size = 0x10000;
      base.copy(out, o, off >>> 0, (off >>> 0) + size);
      o += size;
    } else if (op) {
      delta.copy(out, o, p, p + op);
      o += op; p += op;
    } else throw new Error("bad delta op 0");
  }
  if (o !== out.length) throw new Error("delta result size mismatch");
  return out;
}

function entryHeader(kind: number, size: number): Buffer {
  const head: number[] = [];
  let c = (kind << 4) | (size & 15);
  size = Math.floor(size / 16);
  while (size) { head.push(c | 0x80); c = size & 0x7f; size = Math.floor(size / 128); }
  head.push(c);
  return Buffer.from(head);
}

/** An ofs-delta's distance to its base, in git's big-endian base-128 with the +1 per byte. */
function ofsBytes(distance: number): Buffer {
  const out = [distance & 127];
  while ((distance = Math.floor(distance / 128))) { distance--; out.unshift(128 | (distance & 127)); }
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
    let h: Buffer;
    const baseAt = o.base !== undefined ? offsets.get(o.base) : undefined;
    if (o.base === undefined) h = entryHeader(TYPE_NUM[o.type!], o.size);
    else if (ofs && baseAt !== undefined) h = Buffer.concat([entryHeader(6, o.size), ofsBytes(pos - baseAt)]);
    else h = Buffer.concat([entryHeader(7, o.size), Buffer.from(o.base, "hex")]);
    offsets.set(o.oid, pos);
    sha.update(h); sha.update(o.z);
    pos += h.length + o.z.length;
    yield Buffer.concat([h, o.z]);
    n++;
  }
  if (n !== count) throw new Error(`pack: promised ${count} objects, wrote ${n}`);
  yield sha.digest();
}
