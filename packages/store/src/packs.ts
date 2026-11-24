import { PUSH_HELD_BYTES, READ_BACK_ROWS, RUN_BYTES, CACHED_OBJECT_BYTES, CHUNK_BYTES, CHUNK_CACHE_BYTES, CHUNK_DELETE_ROWS, CHUNK_GROUP, CHUNK_WRITE_ROWS, DIRECT_READ_CHUNKS, LOCATED_INSERT_ROWS, OBJECT_CACHE_BYTES, WHOLE_CHUNK_BYTES, WHOLE_CHUNK_ENTRIES, CHAIN_ROWS_PER_ENTRY, PACK_LENGTHS_KEPT, CHAIN_ROW_BYTES, STREAM_READ_CHUNKS } from "./limits.js";
import { applyDelta } from "./format/addon.js";
import { OFS_DELTA, REF_DELTA } from "./format/pack.js";
import { ofsBytes } from "./format/pack-write.js";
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

  hasRoom(bytes: number): boolean {
    return this.#bytes + bytes <= this.maxBytes;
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
  readonly #lengths = new Map<number, number>();

  length(pack: number): number | undefined {
    return this.#lengths.get(pack);
  }

  keepLength(pack: number, bytes: number) {
    const [oldest] = this.#lengths.keys();

    if (oldest !== undefined && this.#lengths.size >= PACK_LENGTHS_KEPT) this.#lengths.delete(oldest);

    this.#lengths.set(pack, bytes);
  }
}

const HELD_BLOCKS = PUSH_HELD_BYTES / CHUNK_BYTES - 2 * READ_BACK_ROWS;

export class PackWriter {
  readonly #d: Db;
  readonly #blocks = new Map<number, Buffer>();
  #id: number | undefined;
  #length = 0;
  #rows = 0;

  constructor(d: Db) {
    this.#d = d;
  }

  get id(): number | undefined {
    return this.#id;
  }

  get length(): number {
    return this.#length;
  }

  async pack(): Promise<number> {
    if (this.#id !== undefined) return this.#id;

    const [row] = await this.#d.transaction((tx) => tx.all<{ id: number }>("INSERT INTO packs (state, bytes) VALUES ('quarantine', 0) RETURNING id"));

    if (!row) throw new Error("a new pack got no id");

    this.#id = row.id;

    return row.id;
  }

  async append(bytes: Uint8Array): Promise<void> {
    for (let from = 0; from < bytes.length; ) {
      const seq = Math.floor(this.#length / CHUNK_BYTES);
      const offset = this.#length % CHUNK_BYTES;
      const taken = Math.min(CHUNK_BYTES - offset, bytes.length - from);

      (this.#blocks.get(seq) ?? this.#keep(seq, this.#evicted() ?? Buffer.allocUnsafe(CHUNK_BYTES))).set(bytes.subarray(from, from + taken), offset);
      this.#length += taken;
      from += taken;

      if (offset + taken === CHUNK_BYTES && seq + 1 - this.#rows >= CHUNK_WRITE_ROWS) await this.#flush(seq + 1);
    }
  }

  async read(at: number, len: number): Promise<Buffer> {
    if (at + len > this.#length) throw new Error(`a read of ${len} bytes at ${at} past the ${this.#length} bytes written`);

    const first = Math.floor(at / CHUNK_BYTES);
    const last = Math.floor((at + len - 1) / CHUNK_BYTES);

    if (2 * (last - first + 1) > HELD_BLOCKS - CHUNK_WRITE_ROWS) throw new Error(`a read of ${len} bytes at ${at} is longer than the blocks a push holds`);

    const parts: Buffer[] = [];

    for (let seq = first; seq <= last; seq++) {
      const block = this.#blocks.get(seq) ?? (await this.#stored(seq));
      const start = seq === first ? at % CHUNK_BYTES : 0;

      this.#blocks.delete(seq);
      this.#blocks.set(seq, block);
      parts.push(block.subarray(start, Math.min(CHUNK_BYTES, at + len - seq * CHUNK_BYTES)));
    }

    return Buffer.concat(parts, len);
  }

  async end(): Promise<number | undefined> {
    if (this.#length === 0) return undefined;

    await this.#flush(Math.ceil(this.#length / CHUNK_BYTES));

    const id = await this.pack();

    await this.#d.transaction((tx) => tx.run("UPDATE packs SET bytes = ? WHERE id = ?", this.#length, id));

    return id;
  }

  async discard(): Promise<void> {
    if (this.#id !== undefined) await deletePack(this.#d, this.#id);
  }

  #keep(seq: number, block: Buffer): Buffer {
    this.#blocks.set(seq, block);

    return block;
  }

  #evicted(): Buffer | undefined {
    if (this.#blocks.size < HELD_BLOCKS) return undefined;

    for (const [seq, block] of this.#blocks) {
      if (seq >= this.#rows) continue;

      this.#blocks.delete(seq);

      return block;
    }

    throw new Error(`none of the ${this.#blocks.size} blocks a push holds is stored yet`);
  }

  async #stored(seq: number): Promise<Buffer> {
    if (seq >= this.#rows) throw new Error(`block ${seq} of a pack is neither held nor stored`);

    let to = seq;

    while (to + 1 < this.#rows && to + 1 < seq + READ_BACK_ROWS && !this.#blocks.has(to + 1)) to++;

    const rows = await this.#d.packRows(await this.pack(), seq, to);

    if (rows.length !== to - seq + 1) throw new Error(`pack ${this.#id} lacks rows between ${seq} and ${to}`);

    for (const row of rows) {
      const block = this.#evicted() ?? Buffer.allocUnsafe(CHUNK_BYTES);

      if (block.write(row.hex, "hex") !== CHUNK_BYTES) throw new Error(`row ${row.seq} of pack ${this.#id} is not a whole chunk`);

      this.#keep(row.seq, block);
    }

    return this.#held(seq);
  }

  #held(seq: number): Buffer {
    const block = this.#blocks.get(seq);

    if (!block) throw new Error(`block ${seq} of pack ${this.#id} is not held`);

    return block;
  }

  async #flush(rows: number): Promise<void> {
    const id = await this.pack();

    while (this.#rows < rows) {
      const seqs = Array.from({ length: Math.min(CHUNK_WRITE_ROWS, rows - this.#rows) }, (_, i) => this.#rows + i);
      const params = seqs.flatMap((seq) => [id, seq, this.#held(seq).subarray(0, Math.min(CHUNK_BYTES, this.#length - seq * CHUNK_BYTES))]);

      await this.#d.transaction((tx) => tx.run(`INSERT INTO pack_chunks (pack, seq, z) VALUES ${seqs.map(() => "(?, ?, ?)").join(",")}`, ...params));
      this.#rows += seqs.length;
    }
  }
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

const KIND_BITS = 0x70;

export function withDistance(entry: Buffer, distance: number): Buffer {
  let sizeEnd = 1;

  while ((entry[sizeEnd - 1] ?? 0) & MORE) sizeEnd++;

  const head = Buffer.from(entry.subarray(0, sizeEnd));

  head[0] = ((head[0] ?? 0) & ~KIND_BITS) | (OFS_DELTA << 4);

  return Buffer.concat([head, ofsBytes(distance), entry.subarray(entryHead(entry).payload)]);
}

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

const ASKED = "json_each(?)";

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

  async entries(list: Packed[], wholeChunks = false): Promise<Buffer[]> {
    const out: Buffer[] = Array.from({ length: list.length });
    const order = list.map((_, i) => i).sort((a, b) => (list[a]?.pack ?? 0) - (list[b]?.pack ?? 0) || (list[a]?.at ?? 0) - (list[b]?.at ?? 0));
    let group: number[] = [];
    const needed = new Set<string>();
    const demand = new Map<string, Demand>();

    for (const e of list) {
      for (const p of piecesOf(e)) {
        const k = keyOf(p.pack, p.seq);
        const d = demand.get(k) ?? { entries: 0, bytes: wholeChunks ? CHUNK_BYTES : 0 };

        d.entries++;
        d.bytes += p.to - p.from;
        demand.set(k, d);
      }
    }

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
        await this.#readGroup(list, group, out, demand);
        group = [];
        needed.clear();
      }

      group.push(i);

      for (const k of fresh) needed.add(k);
    }

    await this.#readGroup(list, group, out, demand);

    return out;
  }

  async #readGroup(list: Packed[], group: number[], out: Buffer[], demand: Map<string, Demand>) {
    if (!group.length) return;

    const wanted = new Map<string, Piece[]>();

    for (const i of group) {
      const e = list[i];

      if (!e) continue;

      for (const piece of piecesOf(e)) {
        const k = keyOf(e.pack, piece.seq);

        wanted.set(k, [...(wanted.get(k) ?? []), piece]);
      }
    }

    const held = new Map<string, Buffer>();
    const whole = new Map<number, number[]>();
    const sparse: Piece[] = [];
    let wholeChunks = 0;

    for (const [k, pieces] of wanted) {
      const z = this.#cache.chunks.get(k);
      const d = demand.get(k);
      const [{ pack, seq } = lostPiece(k)] = pieces;

      if (z) held.set(k, z);
      else if (this.#cache.chunks.hasRoom(CHUNK_BYTES * (wholeChunks + 1)) || (d && (d.entries > WHOLE_CHUNK_ENTRIES || d.bytes > WHOLE_CHUNK_BYTES))) {
        whole.set(pack, [...(whole.get(pack) ?? []), seq]);
        wholeChunks++;
      } else sparse.push(...pieces);
    }

    await this.#learnLengths([...whole.keys()]);

    for (const [pack, seqs] of whole) {
      this.#meter.charge("bytes", this.#storedBytes(pack, seqs));

      const rows = await this.#sql.execute<{ seq: number; hex: string }>(
        "SELECT seq, hex(z) AS hex FROM pack_chunks WHERE pack = ? AND seq IN (SELECT value FROM json_each(?))", pack, JSON.stringify(seqs));

      for (const r of rows) {
        const z = Buffer.from(r.hex, "hex");

        held.set(keyOf(pack, r.seq), z);
        this.#cache.chunks.put(keyOf(pack, r.seq), z);
      }
    }

    if (sparse.length) {
      this.#meter.charge("bytes", sparse.reduce((n, p) => n + p.to - p.from, 0));

      const rows = await this.#sql.execute<{ i: number; hex: string }>(
        "SELECT j.key AS i, hex(substr(c.z, j.value ->> 2, j.value ->> 3)) AS hex FROM json_each(?) j JOIN pack_chunks c ON c.pack = j.value ->> 0 AND c.seq = j.value ->> 1",
        JSON.stringify(sparse.map((p) => [p.pack, p.seq, p.from + 1, p.to - p.from])));

      for (const r of rows) {
        const p = sparse[r.i];

        if (p) held.set(pieceKey(p), Buffer.from(r.hex, "hex"));
      }
    }

    for (const i of group) {
      const e = list[i];

      if (!e) continue;

      out[i] = joined(e, piecesOf(e).map((p) => held.get(pieceKey(p)) ?? held.get(keyOf(p.pack, p.seq))?.subarray(p.from, p.to) ?? lost(e)));
    }
  }

  async #direct(e: Packed, first: number, last: number): Promise<Buffer> {
    const parts: Buffer[] = [];

    await this.#learnLengths([e.pack]);

    for (let from = first; from <= last; from += CHUNK_GROUP) {
      const to = Math.min(last, from + CHUNK_GROUP - 1);

      this.#meter.charge("bytes", this.#storedBytes(e.pack, range(from, to)));

      const rows = await this.#sql.execute<{ seq: number; hex: string }>(
        "SELECT seq, hex(z) AS hex FROM pack_chunks WHERE pack = ? AND seq BETWEEN ? AND ? ORDER BY seq", e.pack, from, to);

      if (rows.length !== to - from + 1) lost(e);

      parts.push(...rows.map((r) => Buffer.from(r.hex, "hex")));
    }

    return joined(e, piecesOf(e).map((p, i) => parts[i]?.subarray(p.from, p.to) ?? lost(e)));
  }

  async #learnLengths(packs: number[]): Promise<void> {
    const unknown = packs.filter((p) => this.#cache.length(p) === undefined);

    if (!unknown.length) return;

    const rows = await this.#sql.execute<{ id: number; bytes: number }>("SELECT id, bytes FROM packs WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(unknown));

    for (const r of rows) if (r.bytes > 0) this.#cache.keepLength(r.id, r.bytes);
  }

  #storedBytes(pack: number, seqs: number[]): number {
    const length = this.#cache.length(pack) ?? 0;

    return seqs.reduce((n, seq) => {
      const stored = length - seq * CHUNK_BYTES;

      return n + (stored > 0 ? Math.min(CHUNK_BYTES, stored) : CHUNK_BYTES);
    }, 0);
  }

  rows(pack: number, first: number, last: number): Promise<{ seq: number; hex: string }[]> {
    return this.#sql.execute<{ seq: number; hex: string }>("SELECT seq, hex(z) AS hex FROM pack_chunks WHERE pack = ? AND seq BETWEEN ? AND ? ORDER BY seq", pack, first, last);
  }

  async *bytesBetween(pack: number, from: number, to: number): AsyncGenerator<Buffer> {
    const last = Math.floor((to - 1) / CHUNK_BYTES);

    for (let first = Math.floor(from / CHUNK_BYTES); first <= last; first += STREAM_READ_CHUNKS) {
      const end = Math.min(last, first + STREAM_READ_CHUNKS - 1);

      this.#meter.charge("bytes", (end - first + 1) * CHUNK_BYTES);

      const rows = await this.#sql.execute<{ seq: number; hex: string }>(
        "SELECT seq, hex(z) AS hex FROM pack_chunks WHERE pack = ? AND seq BETWEEN ? AND ? ORDER BY seq", pack, first, end);

      if (rows.length !== end - first + 1) throw new Error(`pack ${pack} lacks chunks between ${first} and ${end}`);

      for (const r of rows) {
        const at = r.seq * CHUNK_BYTES;

        yield Buffer.from(r.hex, "hex").subarray(Math.max(0, from - at), Math.min(CHUNK_BYTES, to - at));
      }
    }
  }

  async resolve(targets: { packed: Packed; size: number }[]): Promise<Buffer[]> {
    const nodes = new Map<string, Node>();

    const add = (k: string, packed: Packed, size: number, kept: boolean) => {
      const data = this.#cache.objects.get(k);

      nodes.set(k, data ? { packed, size, data, waiting: 0, kept } : { packed, size, waiting: 0, kept });
    };

    for (const t of targets) {
      const k = keyOf(t.packed.pack, t.packed.at);

      if (!nodes.has(k)) add(k, t.packed, t.size, true);
    }

    const scheduled = new Set<string>();
    const toRead: Node[] = [];
    let walk = [...nodes.keys()];
    let deeper: { k: string; pack: number; at: number }[] = [];

    while (walk.length || deeper.length) {
      if (deeper.length) {
        for (const row of await this.#chains(deeper)) {
          const k = keyOf(row.pack ?? 0, row.at ?? 0);

          if (!nodes.has(k)) add(k, packedOf(row), row.size, false);
        }

        for (const d of deeper) walk.push(nodes.has(d.k) ? d.k : noBase(d));
        deeper = [];
      }

      const byId: Node[] = [];

      for (const start of walk) {
        for (let k = start, n = nodes.get(k); n && !n.data && !scheduled.has(k); n = nodes.get(k)) {
          scheduled.add(k);
          toRead.push(n);

          if (n.packed.baseAt === null) {
            if (n.packed.base !== null) byId.push(n);

            break;
          }

          k = keyOf(n.packed.pack, n.packed.baseAt);
          n.base = k;

          const cached = nodes.has(k) ? undefined : this.#cache.objects.get(k);

          if (cached) nodes.set(k, { packed: { pack: n.packed.pack, at: n.packed.baseAt, len: 0, baseAt: null, base: null }, size: cached.length, data: cached, waiting: 0, kept: true });
          else if (!nodes.has(k)) deeper.push({ k, pack: n.packed.pack, at: n.packed.baseAt });
        }
      }

      walk = [];

      const bases = await this.#basesById([...new Set(byId.map((n) => n.packed.base ?? ""))]);
      const loose = await this.#looseBodies([...bases.values()].filter((r) => r.pack === null && !nodes.has(`loose:${r.oid}`)));

      for (const node of byId) {
        const base = node.packed.base ?? "";
        const row = bases.get(base);

        if (!row) throw new Error(`the delta at ${node.packed.at} of pack ${node.packed.pack} lacks its base ${base}`);

        if (row.pack === null) {
          node.base = `loose:${base}`;

          const data = loose.get(base);

          if (data) nodes.set(node.base, { packed: node.packed, size: row.size, data, waiting: 0, kept: true });

          continue;
        }

        node.base = keyOf(row.pack, row.at ?? 0);

        if (nodes.has(node.base)) continue;

        add(node.base, packedOf(row), row.size, false);
        walk.push(node.base);
      }
    }

    const read = await this.entries(toRead.map((n) => n.packed));

    for (const [i, n] of toRead.entries()) n.entry = read[i];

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

  async #chains(from: { pack: number; at: number }[]): Promise<BaseRow[]> {
    this.#meter.charge("bytes", from.length * CHAIN_ROW_BYTES);

    const most = Math.min(from.length * CHAIN_ROWS_PER_ENTRY, from.length + Math.floor(this.#meter.left("bytes") / CHAIN_ROW_BYTES));

    const rows = await this.#sql.execute<BaseRow>(`WITH RECURSIVE chain(pack, at) AS (SELECT j.value ->> 0, j.value ->> 1 FROM json_each(?) j
        UNION SELECT l.pack, l.base_at FROM chain c JOIN located l ON l.pack = c.pack AND l.at = c.at WHERE l.base_at IS NOT NULL LIMIT ?)
      SELECT lower(hex(l.oid)) AS oid, l.pack, l.at, l.len, l.size, l.base_at AS baseAt, nullif(lower(hex(l.base)), '') AS base
      FROM chain c JOIN located l ON l.pack = c.pack AND l.at = c.at`, JSON.stringify(from.map((a) => [a.pack, a.at])), most);

    this.#meter.charge("bytes", Math.max(0, rows.length - from.length) * CHAIN_ROW_BYTES);

    return rows;
  }

  async #basesById(ids: string[]): Promise<Map<string, BaseRow>> {
    if (!ids.length) return new Map();

    this.#meter.charge("bytes", ids.length * CHAIN_ROW_BYTES);

    const asked = JSON.stringify(ids);

    const rows = await this.#sql.execute<BaseRow>(`SELECT j.value AS oid, NULL AS pack, NULL AS at, NULL AS len, o.size, length(o.z) AS stored, NULL AS baseAt, NULL AS base,
        NULL AS pick FROM ${ASKED} j JOIN objects o ON o.oid = j.value
      UNION ALL
      SELECT j.value, l.pack, l.at, l.len, l.size, l.len, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END, min(l.pack)
        FROM ${ASKED} j JOIN located l ON l.oid = unhex(j.value) JOIN packs p ON p.id = l.pack AND p.state = 'live'
        WHERE NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = j.value) GROUP BY j.value`, asked, asked);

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

interface Demand {
  entries: number;
  bytes: number;
}

interface Piece {
  pack: number;
  seq: number;
  at: number;
  from: number;
  to: number;
}

function piecesOf(e: Packed): Piece[] {
  const [first, last] = seqsOf(e);

  return range(first, last).map((seq) => ({
    pack: e.pack, seq, at: e.at,
    from: Math.max(0, e.at - seq * CHUNK_BYTES),
    to: Math.min(CHUNK_BYTES, e.at + e.len - seq * CHUNK_BYTES),
  }));
}

const pieceKey = (p: Piece) => `${p.pack}:${p.seq}:${p.at}`;

function joined(e: Packed, parts: Buffer[]): Buffer {
  const out = parts.length === 1 && parts[0] ? parts[0] : Buffer.concat(parts);

  if (out.length !== e.len) lost(e);

  return out;
}

const lost = (e: Packed): never => {
  throw new Error(`the entry at ${e.at} of pack ${e.pack} is not stored whole`);
};

const lostPiece = (k: string): never => {
  throw new Error(`the chunk ${k} was wanted for no entry`);
};

const noBase = (at: { pack: number; at: number }): never => {
  throw new Error(`a delta's base entry, at ${at.at} of pack ${at.pack}, is not stored`);
};

const missingNode = (k: string): never => {
  throw new Error(`the stored entry ${k} was not read`);
};
