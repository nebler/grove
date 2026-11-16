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

/** Reads pkt-lines from `buf` up to the first flush. Returns the lines and where the flush ended. */
export function readPktLines(buf: Buffer, start = 0): { lines: Buffer[]; end: number; flushed: boolean } {
  const lines: Buffer[] = [];
  let p = start;
  while (p + 4 <= buf.length) {
    const len = parseInt(buf.subarray(p, p + 4).toString("ascii"), 16);
    if (Number.isNaN(len)) throw new Error(`bad pkt-line length at ${p}`);
    if (len === 0) return { lines, end: p + 4, flushed: true };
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

export interface PackObject { type: ObjectType; data: Buffer; oid: string }

interface RawEntry { offset: number; kind: number; data: Buffer; baseOffset?: number; baseOid?: string }

/**
 * Parses a packfile and resolves its deltas. `lookup` finds a base object outside the pack
 * (git sends "thin" packs whose deltas point at objects the server already has).
 */
export async function parsePack(
  pack: Buffer,
  lookup: (oid: string) => Promise<{ type: ObjectType; data: Buffer } | null>,
): Promise<PackObject[]> {
  if (pack.length === 0) return [];
  if (pack.subarray(0, 4).toString("ascii") !== "PACK") throw new Error("not a packfile");
  const count = pack.readUInt32BE(8);
  const trailer = createHash("sha1").update(pack.subarray(0, pack.length - 20)).digest();
  if (!trailer.equals(pack.subarray(pack.length - 20))) throw new Error("pack checksum mismatch");

  const raw: RawEntry[] = [];
  let p = 12;
  for (let i = 0; i < count; i++) {
    const offset = p;
    let c = pack[p++];
    const kind = (c >> 4) & 7;
    while (c & 0x80) c = pack[p++]; // the size; inflate tells us anyway
    const e: RawEntry = { offset, kind, data: Buffer.alloc(0) };
    if (kind === 6) {
      c = pack[p++];
      let ofs = c & 0x7f;
      while (c & 0x80) { c = pack[p++]; ofs = ((ofs + 1) << 7) | (c & 0x7f); }
      e.baseOffset = offset - ofs;
    } else if (kind === 7) {
      e.baseOid = pack.subarray(p, p + 20).toString("hex");
      p += 20;
    }
    const { buffer, engine } = inflateSync(pack.subarray(p), { info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    e.data = buffer;
    p += engine.bytesWritten;
    raw.push(e);
  }

  const byOffset = new Map<number, RawEntry>(raw.map((e) => [e.offset, e]));
  const resolved = new Map<number, PackObject>();
  const byOid = new Map<string, PackObject>();
  const put = (off: number, o: PackObject) => { resolved.set(off, o); byOid.set(o.oid, o); };

  for (const e of raw) {
    if (e.kind >= 1 && e.kind <= 4) {
      const type = NUM_TYPE[e.kind];
      put(e.offset, { type, data: e.data, oid: hashObject(type, e.data) });
    }
  }
  // Resolve deltas until nothing changes; ref-deltas may point at other deltas or outside the pack.
  let pending = raw.filter((e) => e.kind === 6 || e.kind === 7);
  while (pending.length) {
    const next: RawEntry[] = [];
    for (const e of pending) {
      let base: { type: ObjectType; data: Buffer } | null | undefined;
      if (e.kind === 6) base = resolved.get(e.baseOffset!);
      else base = byOid.get(e.baseOid!);
      if (!base) { next.push(e); continue; }
      const data = applyDelta(base.data, e.data);
      put(e.offset, { type: base.type, data, oid: hashObject(base.type, data) });
    }
    if (next.length === pending.length) {
      // No progress inside the pack: fetch ref-delta bases from the repository (thin pack).
      let found = false;
      for (const e of next) {
        if (e.kind !== 7 || byOid.has(e.baseOid!)) continue;
        const ext = await lookup(e.baseOid!);
        if (!ext) continue;
        byOid.set(e.baseOid!, { ...ext, oid: e.baseOid! });
        found = true;
      }
      if (!found) throw new Error(`unresolvable deltas: ${next.length}`);
    }
    pending = next;
    void byOffset;
  }
  return raw.map((e) => resolved.get(e.offset)!);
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

/** Builds a packfile with every object whole (no deltas). */
export function writePack(objects: Iterable<{ type: ObjectType; data: Uint8Array }>): Buffer {
  const parts: Buffer[] = [];
  let n = 0;
  for (const o of objects) {
    let size = o.data.length;
    const head: number[] = [];
    let c = (TYPE_NUM[o.type] << 4) | (size & 15);
    size >>= 4;
    while (size) { head.push(c | 0x80); c = size & 0x7f; size >>= 7; }
    head.push(c);
    parts.push(Buffer.from(head), deflateSync(o.data));
    n++;
  }
  const header = Buffer.alloc(12);
  header.write("PACK", 0, "ascii");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(n, 8);
  const body = Buffer.concat([header, ...parts]);
  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}
