import { RUN_BYTES, CACHED_OBJECT_BYTES, CHUNK_BYTES, CHUNK_CACHE_BYTES, CHUNK_DELETE_ROWS, CHUNK_GROUP, CHUNK_WRITE_ROWS, DIRECT_READ_CHUNKS, LOCATED_INSERT_ROWS, OBJECT_CACHE_BYTES } from "./limits.js";
import { applyDelta } from "./format/addon.js";
import { OFS_DELTA, REF_DELTA } from "./format/pack.js";
import type { ObjectType } from "./format/objects.js";
import { decompress } from "./format/zlib.js";
import type { Db, Tx } from "./db.js";
import type { Meter } from "./meter.js";
import type { Sql } from "./sql.js";

export interface Packed {
  pack: number;
  at: number;
  len: number;
  baseAt: number | null;
  base: string | null;
}

export interface NewEntry {
  oid: string;
  type: ObjectType;
  size: number;
  at: number;
  len: number;
  baseAt: number | null;
  base: string | null;
}

class Lru {
  readonly #held = new Map<string, Buffer>();
  #bytes = 0;

  constructor(readonly maxBytes: number) {}

  get(key: string): Buffer | undefined {
    const z = this.#held.get(key);

    if (z) {
      this.#held.delete(key);
      this.#held.set(key, z);
    }

    return z;
  }

  put(key: string, z: Buffer) {
    if (this.#held.has(key) || z.length > this.maxBytes) return;

    this.#held.set(key, z);
    this.#bytes += z.length;

    for (const [old, held] of this.#held) {
      if (this.#bytes <= this.maxBytes) break;

      this.#held.delete(old);
      this.#bytes -= held.length;
    }
  }
}

export class PackCache {
  readonly chunks = new Lru(CHUNK_CACHE_BYTES);
  readonly objects = new Lru(OBJECT_CACHE_BYTES);
}

export async function newPack(d: Db, pack: Buffer): Promise<number> {
  const [row] = await d.transaction((tx) => tx.all<{ id: number }>("INSERT INTO packs (state, bytes) VALUES ('quarantine', ?) RETURNING id", pack.length));

  if (!row) throw new Error("a new pack got no id");

  const rows = Math.ceil(pack.length / CHUNK_BYTES);

  for (let first = 0; first < rows; first += CHUNK_WRITE_ROWS) {
    const seqs = Array.from({ length: Math.min(CHUNK_WRITE_ROWS, rows - first) }, (_, i) => first + i);
    const params = seqs.flatMap((seq) => [row.id, seq, pack.subarray(seq * CHUNK_BYTES, (seq + 1) * CHUNK_BYTES)]);

    await d.transaction((tx) => tx.run(`INSERT INTO pack_chunks (pack, seq, z) VALUES ${seqs.map(() => "(?, ?, ?)").join(",")}`, ...params));
  }

  return row.id;
}

export async function putLocated(tx: Tx, pack: number, entries: NewEntry[]): Promise<void> {
  for (let start = 0; start < entries.length; start += LOCATED_INSERT_ROWS) {
    const rows = entries.slice(start, start + LOCATED_INSERT_ROWS).map((e) => [e.at, e.oid, e.type, e.size, e.len, e.baseAt, e.base]);

    await tx.run(`INSERT INTO located (pack, at, oid, type, size, len, base_at, base)
      SELECT ?, j.value ->> 0, unhex(j.value ->> 1), j.value ->> 2, j.value ->> 3, j.value ->> 4, j.value ->> 5, unhex(j.value ->> 6) FROM json_each(?) j`, pack, JSON.stringify(rows));
  }
}

export async function deletePack(d: Db, pack: number): Promise<void> {
  await d.transaction((tx) => tx.run("DELETE FROM located WHERE pack = ?", pack));

  for (;;) {
    const deleted = await d.transaction(async (tx) => {
      const seqs = await tx.all<{ seq: number }>("SELECT seq FROM pack_chunks WHERE pack = ? ORDER BY seq LIMIT ?", pack, CHUNK_DELETE_ROWS);
      const [first, last] = [seqs[0], seqs.at(-1)];

      if (first && last) await tx.run("DELETE FROM pack_chunks WHERE pack = ? AND seq BETWEEN ? AND ?", pack, first.seq, last.seq);

      return seqs.length;
    });

    if (deleted < CHUNK_DELETE_ROWS) break;
  }

  await d.transaction((tx) => tx.run("DELETE FROM packs WHERE id = ?", pack));
}

const MORE = 0x80;

export interface EntryHead {
  code: number;
  size: number;
  payload: number;
}

export function entryHead(entry: Buffer): EntryHead {
  let at = 0;

  const byte = () => {
    const b = entry[at++];

    if (b === undefined) throw new Error("a stored pack entry ends inside its header");

    return b;
  };

  let c = byte();
  const code = (c >> 4) & 7;
  let size = c & 15;
  let scale = 16;

  while (c & MORE) {
    c = byte();
    size += (c & 0x7f) * scale;
    scale *= 128;
  }

  if (code === OFS_DELTA) while (byte() & MORE);
  else if (code === REF_DELTA) at += 20;

  if (at > entry.length) throw new Error("a stored pack entry ends inside its header");

  return { code, size, payload: at };
}

export const isDelta = (code: number) => code === OFS_DELTA || code === REF_DELTA;

interface Node {
  packed: Packed;
  size: number;
  entry?: Buffer | undefined;
  base?: string;
  data?: Buffer | undefined;
  waiting: number;
  kept: boolean;
}

const keyOf = (pack: number, at: number) => `${pack}:${at}`;

const ASKED = "(SELECT DISTINCT value FROM json_each(?))";

export const firstLivePack = (id: string, check: boolean) => `(SELECT c.pack FROM located c JOIN packs cp ON cp.id = c.pack
    WHERE c.oid = ${id} AND ${check ? "(cp.state = 'live' OR (? AND (cp.state = 'dead' OR cp.id = ?)))" : "cp.state = 'live'"}
    ORDER BY cp.state <> 'live', c.pack LIMIT 1)`;


type BaseRow = { oid: string; pack: number | null; at: number | null; len: number | null; size: number; stored: number; baseAt: number | null; base: string | null };

export class PackReader {
  readonly #sql: Sql;
  readonly #meter: Meter;
  readonly #cache: PackCache;

  constructor(sql: Sql, meter: Meter, cache: PackCache) {
    this.#sql = sql;
    this.#meter = meter;
    this.#cache = cache;
  }

  async entries(list: Packed[]): Promise<Buffer[]> {
    const out: Buffer[] = Array.from({ length: list.length });
    const order = list.map((_, i) => i).sort((a, b) => (list[a]?.pack ?? 0) - (list[b]?.pack ?? 0) || (list[a]?.at ?? 0) - (list[b]?.at ?? 0));
    let group: number[] = [];
    const needed = new Set<string>();

    for (const i of order) {
      const e = list[i];

      if (!e) continue;

      const [first, last] = seqsOf(e);

      if (last - first + 1 > DIRECT_READ_CHUNKS) {
        out[i] = await this.#direct(e, first, last);
        continue;
      }

      const fresh = range(first, last).map((seq) => keyOf(e.pack, seq)).filter((k) => !needed.has(k));

      if (needed.size + fresh.length > CHUNK_GROUP) {
        await this.#readGroup(list, group, needed, out);
        group = [];
        needed.clear();
      }

      group.push(i);

      for (const k of range(first, last).map((seq) => keyOf(e.pack, seq))) needed.add(k);
    }

    await this.#readGroup(list, group, needed, out);

    return out;
  }

  async #readGroup(list: Packed[], group: number[], needed: Set<string>, out: Buffer[]) {
    if (!group.length) return;

    const held = new Map<string, Buffer>();
    const missing = new Map<number, number[]>();

    for (const k of needed) {
      const [pack, seq] = k.split(":").map(Number);

      if (pack === undefined || seq === undefined) continue;

      const z = this.#cache.chunks.get(k);

      if (z) held.set(k, z);
      else if (missing.has(pack)) missing.get(pack)?.push(seq);
      else missing.set(pack, [seq]);
    }

    for (const [pack, seqs] of missing) {
      this.#meter.charge("bytes", seqs.length * CHUNK_BYTES);

      const rows = await this.#sql.execute<{ seq: number; hex: string }>(
        "SELECT seq, hex(z) AS hex FROM pack_chunks WHERE pack = ? AND seq IN (SELECT value FROM json_each(?))", pack, JSON.stringify(seqs));

      for (const r of rows) {
        const z = Buffer.from(r.hex, "hex");

        held.set(keyOf(pack, r.seq), z);
        this.#cache.chunks.put(keyOf(pack, r.seq), z);
      }
    }

    for (const i of group) {
      const e = list[i];

      if (!e) continue;

      const [first, last] = seqsOf(e);
      const parts = range(first, last).map((seq) => held.get(keyOf(e.pack, seq)) ?? lost(e));

      out[i] = cut(parts, first, e);
    }
  }

  async #direct(e: Packed, first: number, last: number): Promise<Buffer> {
    const parts: Buffer[] = [];

    for (let from = first; from <= last; from += CHUNK_GROUP) {
      const to = Math.min(last, from + CHUNK_GROUP - 1);

      this.#meter.charge("bytes", (to - from + 1) * CHUNK_BYTES);

      const rows = await this.#sql.execute<{ seq: number; hex: string }>(
        "SELECT seq, hex(z) AS hex FROM pack_chunks WHERE pack = ? AND seq BETWEEN ? AND ? ORDER BY seq", e.pack, from, to);

      if (rows.length !== to - from + 1) lost(e);

      parts.push(...rows.map((r) => Buffer.from(r.hex, "hex")));
    }

    return cut(parts, first, e);
  }

  async resolve(targets: { packed: Packed; size: number }[]): Promise<Buffer[]> {
    const nodes = new Map<string, Node>();
    let frontier: string[] = [];

    const cached = (k: string) => this.#cache.objects.get(k);

    for (const t of targets) {
      const k = keyOf(t.packed.pack, t.packed.at);
      const data = cached(k);

      if (!nodes.has(k) && !data) frontier.push(k);

      nodes.set(k, data ? { packed: t.packed, size: t.size, data, waiting: 0, kept: true } : { packed: t.packed, size: t.size, waiting: 0, kept: true });
    }

    while (frontier.length) {
      const level = frontier.map((k) => nodes.get(k) ?? missingNode(k));
      const read = await this.entries(level.map((n) => n.packed));
      const atBase = new Map<string, { pack: number; at: number }>();

      const cachedBase = (k: string) => {
        const data = cached(k);

        if (data) nodes.set(k, { packed: { pack: 0, at: 0, len: 0, baseAt: null, base: null }, size: data.length, data, waiting: 0, kept: true });

        return data !== undefined;
      };

      const byId: { node: Node; base: string }[] = [];

      for (const [i, n] of level.entries()) {
        n.entry = read[i];

        if (!isDelta(entryHead(n.entry ?? lost(n.packed)).code)) continue;

        if (n.packed.baseAt !== null) {
          n.base = keyOf(n.packed.pack, n.packed.baseAt);

          if (!nodes.has(n.base)) atBase.set(n.base, { pack: n.packed.pack, at: n.packed.baseAt });
        } else if (n.packed.base !== null) byId.push({ node: n, base: n.packed.base });
        else throw new Error(`the entry at ${n.packed.at} of pack ${n.packed.pack} is a delta whose base is not stored`);
      }

      frontier = [];

      for (const row of await this.#rowsAt([...atBase.values()].filter((a) => !cachedBase(keyOf(a.pack, a.at))))) {
        const k = keyOf(row.pack ?? 0, row.at ?? 0);

        if (nodes.has(k)) continue;

        nodes.set(k, { packed: packedOf(row), size: row.size, waiting: 0, kept: false });
        frontier.push(k);
      }

      const bases = await this.#basesById([...new Set(byId.map((b) => b.base))]);
      const loose = await this.#looseBodies([...bases.values()].filter((r) => r.pack === null && !nodes.has(`loose:${r.oid}`)));

      for (const { node, base } of byId) {
        const row = bases.get(base);

        if (!row) throw new Error(`the delta at ${node.packed.at} of pack ${node.packed.pack} lacks its base ${base}`);

        if (row.pack === null) {
          node.base = `loose:${base}`;

          const data = loose.get(base);

          if (data) nodes.set(node.base, { packed: node.packed, size: row.size, data, waiting: 0, kept: true });

          continue;
        }

        node.base = keyOf(row.pack ?? 0, row.at ?? 0);

        if (!nodes.has(node.base) && !cachedBase(node.base)) {
          nodes.set(node.base, { packed: packedOf(row), size: row.size, waiting: 0, kept: false });
          frontier.push(node.base);
        }
      }
    }

    for (const n of nodes.values()) {
      const base = n.base === undefined ? undefined : nodes.get(n.base);

      if (base) base.waiting++;
    }

    return targets.map((t) => this.#dataOf(nodes, keyOf(t.packed.pack, t.packed.at)));
  }

  #dataOf(nodes: Map<string, Node>, key: string): Buffer {
    const stack = [key];
    const open = new Set<string>();

    for (let k = stack.at(-1); k !== undefined; k = stack.at(-1)) {
      const n = nodes.get(k) ?? missingNode(k);

      if (n.data) {
        stack.pop();
        open.delete(k);
        continue;
      }

      const entry = n.entry ?? lost(n.packed);
      const head = entryHead(entry);

      if (!isDelta(head.code)) {
        this.#meter.charge("bytes", n.size);
        n.data = decompress(entry.subarray(head.payload), n.size);
        this.#keep(k, n.data);
        continue;
      }

      const base = nodes.get(n.base ?? "") ?? missingNode(n.base ?? "");

      if (!base.data) {
        if (open.has(k)) throw new Error(`the delta at ${n.packed.at} of pack ${n.packed.pack} is its own base down its chain`);

        open.add(k);
        stack.push(n.base ?? "");
        continue;
      }

      this.#meter.charge("bytes", head.size + n.size);

      const data = applyDelta(base.data, decompress(entry.subarray(head.payload), head.size), n.size);

      if (data.length !== n.size) throw new Error(`the delta at ${n.packed.at} of pack ${n.packed.pack} makes ${data.length} bytes, not ${n.size}`);

      n.data = data;
      this.#keep(k, data);

      if (--base.waiting === 0 && !base.kept) base.data = undefined;
    }

    return nodes.get(key)?.data ?? missingNode(key);
  }

  #keep(k: string, data: Buffer) {
    if (data.length <= CACHED_OBJECT_BYTES && !k.startsWith("loose:")) this.#cache.objects.put(k, data);
  }

  async #rowsAt(at: { pack: number; at: number }[]): Promise<BaseRow[]> {
    if (!at.length) return [];

    const rows = await this.#sql.execute<BaseRow>(`SELECT lower(hex(l.oid)) AS oid, l.pack, l.at, l.len, l.size, l.base_at AS baseAt, nullif(lower(hex(l.base)), '') AS base, NULL AS compressedHex
      FROM json_each(?) j JOIN located l ON l.pack = j.value ->> 0 AND l.at = j.value ->> 1`, JSON.stringify(at.map((a) => [a.pack, a.at])));

    if (rows.length !== at.length) throw new Error("a delta's base entry is not stored");

    return rows;
  }

  async #basesById(ids: string[]): Promise<Map<string, BaseRow>> {
    if (!ids.length) return new Map();

    const asked = JSON.stringify(ids);

    const rows = await this.#sql.execute<BaseRow>(`SELECT j.value AS oid, NULL AS pack, NULL AS at, NULL AS len, o.size, length(o.z) AS stored, NULL AS baseAt, NULL AS base
        FROM ${ASKED} j JOIN objects o ON o.oid = j.value
      UNION ALL
      SELECT j.value, l.pack, l.at, l.len, l.size, l.len, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END
        FROM ${ASKED} j JOIN located l ON l.oid = unhex(j.value) AND l.pack = ${firstLivePack("l.oid", false)}
        WHERE NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = j.value)`, asked, asked);

    return new Map(rows.map((r) => [r.oid, r]));
  }

  async #looseBodies(rows: BaseRow[]): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>();
    let run: BaseRow[] = [];
    let bytes = 0;

    const read = async () => {
      if (!run.length) return;

      this.#meter.charge("bytes", bytes);

      const bodies = await this.#sql.execute<{ oid: string; hex: string }>("SELECT oid, hex(z) AS hex FROM objects WHERE oid IN (SELECT value FROM json_each(?))", JSON.stringify(run.map((r) => r.oid)));
      const sizes = new Map(run.map((r) => [r.oid, r.size]));

      for (const b of bodies) out.set(b.oid, decompress(Buffer.from(b.hex, "hex"), sizes.get(b.oid) ?? 0));

      run = [];
      bytes = 0;
    };

    for (const r of rows) {
      const cost = Math.max(r.stored, r.size);

      if (run.length && bytes + cost > RUN_BYTES) await read();

      run.push(r);
      bytes += cost;
    }

    await read();

    return out;
  }
}

const packedOf = (r: BaseRow): Packed => ({ pack: r.pack ?? 0, at: r.at ?? 0, len: r.len ?? 0, baseAt: r.baseAt, base: r.base });

const seqsOf = (e: Packed): [number, number] => [Math.floor(e.at / CHUNK_BYTES), Math.floor((e.at + e.len - 1) / CHUNK_BYTES)];

const range = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, i) => first + i);

function cut(parts: Buffer[], first: number, e: Packed): Buffer {
  const out = Buffer.allocUnsafe(e.len);
  let written = 0;

  for (const [i, z] of parts.entries()) {
    const chunkStart = (first + i) * CHUNK_BYTES;
    const from = Math.max(0, e.at - chunkStart);
    const to = Math.min(z.length, e.at + e.len - chunkStart);

    if (to > from) written += z.copy(out, written, from, to);
  }

  if (written !== e.len) lost(e);

  return out;
}

const lost = (e: Packed): never => {
  throw new Error(`the entry at ${e.at} of pack ${e.pack} is not stored whole`);
};

const missingNode = (k: string): never => {
  throw new Error(`the stored entry ${k} was not read`);
};
