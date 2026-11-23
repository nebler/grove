import { GC_PAGE_ROWS, JOIN_PACKS, LOCATED_PAGE_ROWS, REPACK_BYTES, REPACK_PACKS, REPACK_ROWS, SMALL_PACK_BYTES } from "./limits.js";
import { createHash } from "node:crypto";
import { type Db, runs } from "./db.js";
import type { ObjectType } from "./format/objects.js";
import { PACK_HEADER_BYTES, PACK_TRAILER_BYTES } from "./format/pack.js";
import { packHeader } from "./format/pack-write.js";
import { type NewEntry, PackWriter, deletePack, putLocated, withDistance } from "./packs.js";
import type { Sql } from "./sql.js";

type LivePack = { id: number; bytes: number; rows: number; live: number };

interface Repacked {
  packs: number;
  more: boolean;
}

const PLANNED_PACK_BYTES = 64;
const OFFSET_PAIR_BYTES = 2 * Float64Array.BYTES_PER_ELEMENT;

function mostlyDead(p: LivePack, forkedAt: number): boolean {
  const entries = p.bytes - PACK_HEADER_BYTES - PACK_TRAILER_BYTES;
  const dead = entries - p.live;

  return p.id <= forkedAt ? 4 * dead >= 3 * entries : 2 * dead >= entries;
}

export async function joinDue(sql: Sql): Promise<boolean> {
  const [small] = await sql.execute<{ n: number }>("SELECT count(*) AS n FROM (SELECT 1 FROM packs WHERE state = 'live' AND bytes < ? LIMIT ?)", SMALL_PACK_BYTES, JOIN_PACKS + 1);

  return (small?.n ?? 0) > JOIN_PACKS;
}

async function* livePacks(sql: Sql, spend: (bytes: number) => void): AsyncGenerator<LivePack[]> {
  for (let after = 0; ;) {
    spend(GC_PAGE_ROWS * PLANNED_PACK_BYTES);

    const page = await sql.execute<LivePack>(`SELECT id, bytes, (SELECT count(*) FROM located l WHERE l.pack = p.id) AS rows,
        (SELECT coalesce(sum(len), 0) FROM located l WHERE l.pack = p.id) AS live
      FROM packs p WHERE state = 'live' AND id > ? ORDER BY id LIMIT ?`, after, GC_PAGE_ROWS);

    yield page;

    if (page.length < GC_PAGE_ROWS) return;

    after = page.at(-1)?.id ?? after;
  }
}

async function chosen(sql: Sql, spend: (bytes: number) => void, forkedAt: number): Promise<{ sources: LivePack[]; more: boolean }> {
  const dead: LivePack[] = [];
  const small: LivePack[] = [];

  for await (const page of livePacks(sql, spend)) {
    for (const p of page) {
      if (p.rows === 0) continue;

      if (mostlyDead(p, forkedAt)) dead.push(p);
      else if (p.bytes < SMALL_PACK_BYTES) small.push(p);
    }
  }

  const candidates = small.length > JOIN_PACKS ? [...dead, ...small].sort((a, b) => a.id - b.id) : dead;
  const sources: LivePack[] = [];
  let [bytes, rows] = [0, 0];

  for (const p of candidates) {
    if (sources.length && (bytes + p.live > REPACK_BYTES || rows + p.rows > REPACK_ROWS || sources.length >= REPACK_PACKS)) break;

    sources.push(p);
    bytes += p.live;
    rows += p.rows;
  }

  spend(rows * OFFSET_PAIR_BYTES);

  return { sources, more: sources.length < candidates.length };
}

type Row = { at: number; oid: string; type: ObjectType; size: number; len: number; baseAt: number | null; base: string | null; basePack: number | null; baseEntry: number | null };

async function* rowsOf(sql: Sql, pack: number): AsyncGenerator<Row[]> {
  for (let after = -1; ;) {
    const page = await sql.execute<Row>(`SELECT at, lower(hex(oid)) AS oid, type, size, len, base_at AS baseAt, nullif(lower(hex(base)), '') AS base,
        (SELECT b.pack FROM located b WHERE b.oid = l.base ORDER BY b.pack LIMIT 1) AS basePack,
        (SELECT b.at FROM located b WHERE b.oid = l.base ORDER BY b.pack LIMIT 1) AS baseEntry
      FROM located l WHERE pack = ? AND at > ? ORDER BY at LIMIT ?`, pack, after, LOCATED_PAGE_ROWS);

    if (page.length) yield page;

    if (page.length < LOCATED_PAGE_ROWS) return;

    after = page.at(-1)?.at ?? after;
  }
}

class Offsets {
  readonly #old: Float64Array;
  readonly #new: Float64Array;
  #n = 0;

  constructor(rows: number) {
    this.#old = new Float64Array(rows);
    this.#new = new Float64Array(rows);
  }

  get length(): number {
    return this.#n;
  }

  add(old: number, now: number) {
    if (this.#n === this.#old.length) throw new Error(`a pack holds more entries than the ${this.#old.length} gc counted`);

    this.#old[this.#n] = old;
    this.#new[this.#n++] = now;
  }

  of(old: number): number {
    let [lo, hi] = [0, this.#n];

    while (lo < hi) {
      const mid = (lo + hi) >> 1;

      if ((this.#old[mid] ?? 0) < old) lo = mid + 1;
      else hi = mid;
    }

    if (lo === this.#n || this.#old[lo] !== old) throw new Error(`the base entry at ${old} was not copied before its delta`);

    return this.#new[lo] ?? 0;
  }
}

function copiedBase(r: Row, pack: number, offsets: Map<number, Offsets>): number | null {
  if (r.baseAt !== null) return offsets.get(pack)?.of(r.baseAt) ?? null;

  if (r.basePack === null || r.baseEntry === null || (r.basePack === pack && r.baseEntry > r.at)) return null;

  return offsets.get(r.basePack)?.of(r.baseEntry) ?? null;
}

async function copied(sql: Sql, d: Db, writer: PackWriter, pack: LivePack, offsets: Map<number, Offsets>, append: (b: Buffer) => Promise<void>) {
  const own = new Offsets(pack.rows);
  const id = await writer.pack();

  offsets.set(pack.id, own);

  for await (const page of rowsOf(sql, pack.id)) {
    const located: NewEntry[] = [];

    for (const run of runs(page, (r) => r.len)) {
      const stored = await d.storedEntries(run.map((r) => ({ pack: pack.id, at: r.at, len: r.len, baseAt: r.baseAt, base: null })));

      for (const [i, r] of run.entries()) {
        const entry = stored[i];

        if (!entry) throw new Error(`the entry at ${r.at} of pack ${pack.id} was not read`);

        const at = writer.length;
        const baseAt = copiedBase(r, pack.id, offsets);
        const bytes = baseAt === null ? entry : withDistance(entry, at - baseAt);

        if (r.baseAt !== null && baseAt === null) throw new Error(`the base of the entry at ${r.at} of pack ${pack.id} was not copied`);

        await append(bytes);
        own.add(r.at, at);
        located.push({ oid: r.oid, type: r.type, size: r.size, at, len: bytes.length, baseAt, base: baseAt === null ? r.base : null });
      }
    }

    await d.transaction((tx) => putLocated(tx, id, located));
  }

  if (own.length !== pack.rows) throw new Error(`pack ${pack.id} holds ${own.length} entries, not the ${pack.rows} gc counted`);
}

export async function repack(sql: Sql, d: Db, spend: (bytes: number) => void, forkedAt: number): Promise<Repacked> {
  const { sources, more } = await chosen(sql, spend, forkedAt);

  if (!sources.length) return { packs: 0, more };

  const writer = new PackWriter(d);
  const sha = createHash("sha1");

  const append = async (b: Buffer) => {
    sha.update(b);
    await writer.append(b);
  };

  await append(packHeader(sources.reduce((n, p) => n + p.rows, 0)));

  const offsets = new Map<number, Offsets>();

  for (const p of sources) await copied(sql, d, writer, p, offsets, append);

  await writer.append(sha.digest());

  const id = await writer.end();

  if (id === undefined) throw new Error("a repack wrote no pack");

  await d.transaction(async (tx) => {
    await tx.run("UPDATE packs SET state = 'live' WHERE id = ?", id);
    await tx.run("UPDATE packs SET state = 'dead' WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(sources.map((p) => p.id)));
  });

  for (const p of sources) await deletePack(d, p.id);

  return { packs: sources.length, more };
}
