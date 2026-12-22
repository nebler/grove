import { FIXED_READ_ROWS, PUSH_HELD_BYTES, HELD_BLOCKS, UNSTORED_BLOCKS, READ_BACK_ROWS, REBUILD_TURN_BYTES, RUN_BYTES, CACHED_OBJECT_BYTES, CHUNK_BYTES, CHUNK_CACHE_BYTES, CHUNK_DELETE_ROWS, CHUNK_GROUP, CHUNK_WRITE_ROWS, DIRECT_READ_CHUNKS, LOCATED_INSERT_ROWS, LOCATED_TRANSACTION_ROWS, OBJECT_CACHE_BYTES, WHOLE_CHUNK_BYTES, WHOLE_CHUNK_ENTRIES, CHAIN_ROWS_PER_ENTRY, CHAIN_ROW_BYTES, STREAM_CACHE_BYTES, STREAM_READ_CHUNKS } from "./limits.js";
import { applyDelta } from "./format/addon.js";
import { OFS_DELTA, REF_DELTA } from "./format/pack.js";
import { ofsBytes } from "./format/pack-write.js";
import type { ObjectType } from "./format/objects.js";
import { decompress } from "./format/zlib.js";
import { type Db, type Tx, runs } from "./db.js";
import { Meter } from "./meter.js";
import { Allowance, KeptMap } from "./kept.js";
import { type Gate, chunks } from "./sql.js";
import { yielded } from "./stream.js";
import type { BaseRow, ChainRow } from "./statements.js";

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

export interface Chain {
  steps: number;
  packs: number;
  bytes: number;
}

const WHOLE: Chain = { steps: 0, packs: 0, bytes: 0 };
const chains = new WeakMap<Buffer, Chain>();

export const chainOf = (data: Buffer): Chain => chains.get(data) ?? WHOLE;

class Lru {
  readonly #room: Allowance;
  readonly #held: KeptMap<string, Buffer>;

  constructor(readonly maxBytes: number) {
    this.#room = new Allowance(maxBytes, `a cache of over ${maxBytes} bytes`);
    this.#held = new KeptMap(this.#room, (_, z) => z.length);
  }

  get(key: string): Buffer | undefined {
    const z = this.#held.get(key);

    if (z) this.#held.touch(key);

    return z;
  }

  hasRoom(bytes: number): boolean {
    return bytes <= this.#room.left();
  }

  put(key: string, z: Buffer) {
    if (this.#held.has(key) || z.length > this.maxBytes) return;

    for (let old = this.#held.oldest(); !this.#held.tryAdd(key, z) && old !== undefined; old = this.#held.oldest()) this.#held.evict(old);
  }

  forget(prefix = "") {
    for (const key of this.#held.keys()) if (key.startsWith(prefix)) this.#held.evict(key);
  }
}

export class PackCache {
  readonly chunks = new Lru(CHUNK_CACHE_BYTES);
  readonly objects = new Lru(OBJECT_CACHE_BYTES);
  readonly streamed = new Lru(STREAM_CACHE_BYTES);
  readonly streaming = new Map<string, Promise<Buffer>>();

  forget(pack: number) {
    const prefix = `${pack}:`;

    this.chunks.forget(prefix);
    this.objects.forget(prefix);
    this.streamed.forget(prefix);

    for (const key of this.streaming.keys()) if (key.startsWith(prefix)) this.streaming.delete(key);
  }

  empty() {
    this.chunks.forget();
    this.objects.forget();
    this.streamed.forget();
  }
}


const READ_BACK_TEXT_BYTES = PUSH_HELD_BYTES - HELD_BLOCKS * CHUNK_BYTES;

export class PackWriter {
  readonly #d: Db;
  readonly #readBack = new Meter({ bytes: READ_BACK_TEXT_BYTES, items: 0, reach: 0 });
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

    this.#id = await this.#d.transaction(newPack);

    return this.#id;
  }

  async append(bytes: Uint8Array): Promise<void> {
    for (let from = 0; from < bytes.length; ) {
      const seq = Math.floor(this.#length / CHUNK_BYTES);
      const offset = this.#length % CHUNK_BYTES;
      const taken = Math.min(CHUNK_BYTES - offset, bytes.length - from);

      (this.#blocks.get(seq) ?? this.#keep(seq, this.#evicted() ?? Buffer.allocUnsafe(CHUNK_BYTES))).set(bytes.subarray(from, from + taken), offset);
      this.#length += taken;
      from += taken;

      if (offset + taken === CHUNK_BYTES && seq + 1 - this.#rows >= UNSTORED_BLOCKS) await this.#flush(seq + 1);
    }

    const whole = Math.floor(this.#length / CHUNK_BYTES) - this.#rows;

    if (whole >= CHUNK_WRITE_ROWS) await this.#flush(this.#rows + whole - (whole % CHUNK_WRITE_ROWS));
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

  async end(last: NewEntry[] = []): Promise<number | undefined> {
    if (this.#length === 0) return undefined;

    const rows = Math.ceil(this.#length / CHUNK_BYTES);

    await this.#flush(rows - CHUNK_WRITE_ROWS);

    const id = await this.#d.transaction((tx) => this.endIn(tx, last));

    this.#id = id;
    this.#rows = rows;

    return id;
  }

  async endIn(tx: Tx, last: NewEntry[]): Promise<number> {
    const rows = Math.ceil(this.#length / CHUNK_BYTES);

    if (rows - this.#rows > CHUNK_WRITE_ROWS) throw new Error(`a pack's end of ${rows - this.#rows} chunks is over the ${CHUNK_WRITE_ROWS} a transaction writes`);

    const pack = this.#id ?? await newPack(tx);

    if (this.#rows < rows) await tx.sql.write("writeChunks", this.#chunks(pack, this.#rows, rows));

    await tx.sql.write("setPackBytes", this.#length, pack);
    await putLocated(tx, pack, last);

    return pack;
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

    const rows = await this.#d.sql.charged(this.#readBack, "readBackChunks", await this.pack(), seq, to);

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
    if (this.#rows >= rows) return;

    const id = await this.pack();

    while (this.#rows < rows) {
      const to = Math.min(rows, this.#rows + CHUNK_WRITE_ROWS);
      const chunks = this.#chunks(id, this.#rows, to);

      await this.#d.transaction((tx) => tx.sql.write("writeChunks", chunks));
      this.#rows = to;
    }
  }

  #chunks(pack: number, from: number, to: number): [number, number, Uint8Array][] {
    return Array.from({ length: to - from }, (_, i): [number, number, Uint8Array] => {
      const seq = from + i;

      return [pack, seq, this.#held(seq).subarray(0, Math.min(CHUNK_BYTES, this.#length - seq * CHUNK_BYTES))];
    });
  }
}

async function newPack(tx: Tx): Promise<number> {
  const [row] = await tx.sql.page("newPack");

  if (!row) throw new Error("a new pack got no id");

  return row.id;
}

export async function putLocated(tx: Tx, pack: number, entries: NewEntry[]): Promise<void> {
  for (let start = 0; start < entries.length; start += LOCATED_INSERT_ROWS) {
    const rows = entries.slice(start, start + LOCATED_INSERT_ROWS).map((e) => [e.at, e.oid, e.type, e.size, e.len, e.baseAt, e.base]);

    await tx.sql.write("putLocated", pack, rows);
  }
}

export async function deletePack(d: Db, pack: number): Promise<void> {
  await d.transaction((tx) => tx.sql.write("packQuarantined", pack));

  for (;;) {
    const deleted = await d.transaction(async (tx) => {
      const ats = await tx.sql.page("locatedAtsOfPack", pack);
      const [first, last] = [ats[0], ats.at(-1)];

      if (first && last) await tx.sql.write("deleteLocatedBetween", pack, first.at, last.at);

      return ats.length;
    });

    if (deleted < LOCATED_TRANSACTION_ROWS) break;
  }

  for (;;) {
    const deleted = await d.transaction(async (tx) => {
      const seqs = await tx.sql.page("chunkSeqsOfPack", pack);
      const [first, last] = [seqs[0], seqs.at(-1)];

      if (first && last) await tx.sql.write("deleteChunksBetween", pack, first.seq, last.seq);

      return seqs.length;
    });

    if (deleted < CHUNK_DELETE_ROWS) break;
  }

  await d.transaction(async (tx) => {
    await tx.sql.write("forgetThinned", pack);
    await tx.sql.write("deletePackRow", pack);
  });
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

function headOf(entry: Buffer, code: number): Buffer {
  let sizeEnd = 1;

  while ((entry[sizeEnd - 1] ?? 0) & MORE) sizeEnd++;

  const head = Buffer.from(entry.subarray(0, sizeEnd));

  head[0] = ((head[0] ?? 0) & ~KIND_BITS) | (code << 4);

  return head;
}

export function withDistance(entry: Buffer, distance: number): Buffer {
  return Buffer.concat([headOf(entry, OFS_DELTA), ofsBytes(distance), entry.subarray(entryHead(entry).payload)]);
}

export function withBaseId(entry: Buffer, base: string | null): Buffer {
  const { code, payload } = entryHead(entry);

  if (code !== OFS_DELTA) return entry;

  if (base === null) throw new Error("a delta stored by offset has no base to name");

  return Buffer.concat([headOf(entry, REF_DELTA), Buffer.from(base, "hex"), entry.subarray(payload)]);
}

interface Node {
  packed: Packed;
  size: number;
  base?: string;
  data?: Buffer | undefined;
  waiting: number;
  kept: boolean;
  held?: number;
}

class Holding {
  readonly #meter: Meter;
  #bytes = 0;

  constructor(meter: Meter) {
    this.#meter = meter;
  }

  hold(n: number) {
    this.#meter.hold(n);
    this.#bytes += n;
  }

  letGo(n: number) {
    this.#meter.letGo(n);
    this.#bytes -= n;
  }

  end() {
    this.letGo(this.#bytes);
  }
}

const keyOf = (pack: number, at: number) => `${pack}:${at}`;


export class PackReader {
  readonly #sql: Gate;
  readonly #meter: Meter;
  readonly #cache: PackCache;

  constructor(sql: Gate, meter: Meter, cache: PackCache) {
    this.#sql = sql;
    this.#meter = meter;
    this.#cache = cache;
  }

  async entries(list: Packed[], wholeChunks = false, meter = this.#meter): Promise<Buffer[]> {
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
        out[i] = await this.#direct(e, first, last, meter);
        continue;
      }

      const fresh = range(first, last).map((seq) => keyOf(e.pack, seq)).filter((k) => !needed.has(k));

      if (needed.size + fresh.length > CHUNK_GROUP) {
        await this.#readGroup(list, group, out, demand, meter);
        group = [];
        needed.clear();
      }

      group.push(i);

      for (const k of fresh) needed.add(k);
    }

    await this.#readGroup(list, group, out, demand, meter);

    return out;
  }

  async #readGroup(list: Packed[], group: number[], out: Buffer[], demand: Map<string, Demand>, meter: Meter) {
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

    for (const [pack, seqs] of whole) {
      const rows = await this.#sql.charged(meter, "chunksBySeq", pack, seqs);

      for (const r of rows) {
        const z = Buffer.from(r.hex, "hex");

        held.set(keyOf(pack, r.seq), z);
        this.#cache.chunks.put(keyOf(pack, r.seq), z);
      }
    }

    if (sparse.length) {
      const rows = await this.#sql.charged(meter, "chunkSlices", sparse.map((p): [number, number, number, number] => [p.pack, p.seq, p.from + 1, p.to - p.from]));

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

  async #direct(e: Packed, first: number, last: number, meter: Meter): Promise<Buffer> {
    const parts: Buffer[] = [];

    for (let from = first; from <= last; from += CHUNK_GROUP) {
      const to = Math.min(last, from + CHUNK_GROUP - 1);

      const rows = await this.#sql.charged(meter, "chunksBetween", e.pack, from, to);

      if (rows.length !== to - from + 1) lost(e);

      parts.push(...rows.map((r) => Buffer.from(r.hex, "hex")));
    }

    return joined(e, piecesOf(e).map((p, i) => parts[i]?.subarray(p.from, p.to) ?? lost(e)));
  }

  async *runsBetween(pack: number, from: number, to: number): AsyncGenerator<Buffer> {
    const last = Math.floor((to - 1) / CHUNK_BYTES);

    for (let first = Math.floor(from / CHUNK_BYTES); first <= last; first += STREAM_READ_CHUNKS) {
      const run = await this.#streamed(pack, first, Math.min(last, first + STREAM_READ_CHUNKS - 1));
      const at = first * CHUNK_BYTES;
      const start = Math.max(0, from - at);
      const end = Math.min(run.length, to - at);

      if (start < end) yield run.subarray(start, end);
    }
  }

  async *bytesBetween(pack: number, from: number, to: number): AsyncGenerator<Buffer> {
    for await (const run of this.runsBetween(pack, from, to)) {
      for (let start = 0; start < run.length; start += CHUNK_BYTES) yield Buffer.copyBytesFrom(run, start, Math.min(CHUNK_BYTES, run.length - start));
    }
  }

  async #streamed(pack: number, first: number, last: number): Promise<Buffer> {
    const key = `${pack}:${first}:${last}`;
    const underWay = this.#cache.streamed.get(key) ?? this.#cache.streaming.get(key);
    const shared = underWay instanceof Promise ? await underWay.catch(() => undefined) : underWay;

    if (shared) {
      this.#meter.charge("bytes", shared.length);

      return shared;
    }

    const reading = this.#readRun(pack, first, last);

    this.#cache.streaming.set(key, reading);

    try {
      const run = await reading;

      this.#cache.streamed.put(key, run);

      return run;
    } finally {
      if (this.#cache.streaming.get(key) === reading) this.#cache.streaming.delete(key);
    }
  }

  async #readRun(pack: number, first: number, last: number): Promise<Buffer> {
    const rows = await this.#sql.charged(this.#meter, "chunksBetween", pack, first, last);

    if (rows.length !== last - first + 1) throw new Error(`pack ${pack} lacks chunks between ${first} and ${last}`);

    const run = Buffer.allocUnsafeSlow(rows.reduce((n, r) => n + r.hex.length / 2, 0));
    let at = 0;

    for (const r of rows) at += run.write(r.hex, at, "hex");

    if (at !== run.length) throw new Error(`pack ${pack} holds chunks between ${first} and ${last} that are not hex`);

    return run;
  }

  async resolve(targets: { packed: Packed; size: number }[]): Promise<Buffer[]> {
    const holding = new Holding(this.#meter);

    try {
      return await this.#resolved(targets, holding);
    } finally {
      holding.end();
    }
  }

  async #resolved(targets: { packed: Packed; size: number }[], holding: Holding): Promise<Buffer[]> {
    const nodes = new Map<string, Node>();

    const add = (k: string, packed: Packed, size: number, kept: boolean) => {
      const data = this.#cache.objects.get(k);

      nodes.set(k, data ? { packed, size, data, waiting: 0, kept } : { packed, size, waiting: 0, kept });
    };

    for (const t of targets) {
      const k = keyOf(t.packed.pack, t.packed.at);

      if (!nodes.has(k)) add(k, t.packed, t.size, true);
    }

    const wanted = [...nodes.keys()];

    for (const n of nodes.values()) if (n.data) this.#meter.charge("bytes", returnedCost(n));

    const scheduled = new Set<string>();
    let walk = wanted;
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
          this.#meter.charge("rebuilt", n.packed.len + n.size);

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
      const loose = await this.#looseBodies(holding, [...bases.values()].filter((r) => r.pack === null && !nodes.has(`loose:${r.oid}`)));

      for (const node of byId) {
        const base = node.packed.base ?? "";
        const row = bases.get(base);

        if (!row) throw new Error(`the delta at ${node.packed.at} of pack ${node.packed.pack} lacks its base ${base}`);

        if (row.pack === null) {
          node.base = `loose:${base}`;

          const data = loose.get(base);

          if (data) nodes.set(node.base, { packed: node.packed, size: row.size, data, waiting: 0, kept: false, held: row.size });

          continue;
        }

        node.base = keyOf(row.pack, row.at ?? 0);

        if (!nodes.has(node.base)) add(node.base, packedOf(row), row.size, false);

        walk.push(node.base);
      }
    }

    for (const n of nodes.values()) {
      const base = n.base === undefined ? undefined : nodes.get(n.base);

      if (base) base.waiting++;
    }

    let worked = 0;

    for (const run of runs(basesFirst(nodes, wanted), (n) => n.packed.len)) {
      const entries = await this.entries(run.map((n) => n.packed), false, this.#meter.scratch());

      holding.hold(run.reduce((sum, n) => sum + n.packed.len, 0));

      for (const [i, n] of run.entries()) {
        this.#build(nodes, n, entries[i] ?? lost(n.packed), holding);
        entries[i] = NO_BYTES;
        worked += n.size;

        if (worked < REBUILD_TURN_BYTES) continue;

        worked = 0;
        await yielded();
      }
    }

    return targets.map((t) => nodes.get(keyOf(t.packed.pack, t.packed.at))?.data ?? lost(t.packed));
  }

  #build(nodes: Map<string, Node>, n: Node, entry: Buffer, holding: Holding) {
    const head = entryHead(entry);
    const stream = entry.subarray(head.payload);

    const admit = () => {
      holding.letGo(n.packed.len);

      if (n.kept) return this.#meter.charge("bytes", returnedCost(n));

      holding.hold(n.size);
      n.held = n.size;
    };

    if (!isDelta(head.code)) {
      admit();
      n.data = decompress(stream, n.size);

      return this.#keep(keyOf(n.packed.pack, n.packed.at), n.data);
    }

    const base = nodes.get(n.base ?? "");

    if (!base?.data) throw new Error(`the delta at ${n.packed.at} of pack ${n.packed.pack} lacks its base's bytes`);

    this.#meter.charge("rebuilt", head.size);
    holding.hold(head.size);

    const delta = decompress(stream, head.size);

    admit();

    const data = applyDelta(base.data, delta, n.size);

    holding.letGo(head.size);

    if (data.length !== n.size) throw new Error(`the delta at ${n.packed.at} of pack ${n.packed.pack} makes ${data.length} bytes, not ${n.size}`);

    const below = chainOf(base.data);

    chains.set(data, { steps: below.steps + 1, packs: below.packs + Number(base.packed.pack !== n.packed.pack), bytes: below.bytes + head.size + n.size });
    n.data = data;
    this.#keep(keyOf(n.packed.pack, n.packed.at), data);

    if (--base.waiting > 0 || base.kept) return;

    base.data = undefined;
    holding.letGo(base.held ?? 0);
  }

  #keep(k: string, data: Buffer) {
    if (data.length <= CACHED_OBJECT_BYTES) this.#cache.objects.put(k, data);
  }

  async #chains(from: { pack: number; at: number }[]): Promise<ChainRow[]> {
    this.#meter.charge("bytes", from.length * CHAIN_ROW_BYTES);

    const most = Math.min(from.length * CHAIN_ROWS_PER_ENTRY, from.length + Math.floor(this.#meter.left("bytes") / CHAIN_ROW_BYTES));

    const rows = await this.#sql.charged(this.#meter, "chainRows", from.map((a): [number, number] => [a.pack, a.at]), most);

    return rows;
  }

  async #basesById(ids: string[]): Promise<Map<string, BaseRow>> {
    if (!ids.length) return new Map();

    const out = new Map<string, BaseRow>();

    for (const part of chunks(ids, FIXED_READ_ROWS)) for (const r of await this.#sql.charged(this.#meter, "basesById", part)) out.set(r.oid, r);

    return out;
  }

  async #looseBodies(holding: Holding, rows: BaseRow[]): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>();
    let run: BaseRow[] = [];
    let bytes = 0;

    const read = async () => {
      if (!run.length) return;

      this.#meter.charge("rebuilt", bytes);

      const bodies = await this.#sql.charged(this.#meter.scratch(), "looseBodies", run.map((r) => r.oid), bytes);

      holding.hold(run.reduce((sum, r) => sum + r.size, 0));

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

const NO_BYTES = Buffer.alloc(0);

const returnedCost = (n: Node) => Math.max(n.packed.len, n.size);

function basesFirst(nodes: Map<string, Node>, keys: string[]): Node[] {
  const order: Node[] = [];
  const placed = new Set<Node>();

  for (const key of keys) {
    const path = new Set<Node>();

    for (let n = nodes.get(key); n && !n.data && !placed.has(n); n = nodes.get(n.base ?? "")) {
      if (path.has(n)) throw new Error(`the delta at ${n.packed.at} of pack ${n.packed.pack} is its own base down its chain`);

      path.add(n);
    }

    for (const n of [...path].reverse()) {
      placed.add(n);
      order.push(n);
    }
  }

  return order;
}

const packedOf = (r: ChainRow | BaseRow): Packed => ({ pack: r.pack ?? 0, at: r.at ?? 0, len: r.len ?? 0, baseAt: r.baseAt, base: r.base });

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
