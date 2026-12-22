import { GC_PAGE_ROWS, JOIN_PACKS, LOCATED_PAGE_ROWS, REPACK_BYTES, REPACK_PACKS, REPACK_ROWS, SMALL_PACK_BYTES } from "./limits.js";
import { createHash } from "node:crypto";
import { type Db, runs } from "./db.js";
import { chunks } from "./sql.js";
import type { ObjectType } from "./format/objects.js";
import { PACK_HEADER_BYTES, PACK_TRAILER_BYTES } from "./format/pack.js";
import { packHeader } from "./format/pack-write.js";
import { type NewEntry, PackWriter, type Packed, deletePack, putLocated, withBaseId, withDistance } from "./packs.js";

type LivePack = { id: number; bytes: number; rows: number; live: number };

interface Repacked {
  packs: number;
  more: boolean;
}

const PLANNED_PACK_BYTES = 64;
const OFFSET_PAIR_BYTES = 2 * Float64Array.BYTES_PER_ELEMENT;

export function repackPlanBytes(packs: number, rows: number, largest: number): number {
  const pages = Math.floor(packs / GC_PAGE_ROWS) + 1;
  const offsets = Math.min(rows, Math.max(largest, REPACK_ROWS));

  return pages * GC_PAGE_ROWS * PLANNED_PACK_BYTES + offsets * OFFSET_PAIR_BYTES;
}

function mostlyDead(p: LivePack, forkedAt: number): boolean {
  const entries = p.bytes - PACK_HEADER_BYTES - PACK_TRAILER_BYTES;
  const dead = entries - p.live;

  return p.id <= forkedAt ? 4 * dead >= 3 * entries : 2 * dead >= entries;
}

async function* livePacks(d: Db): AsyncGenerator<LivePack[]> {
  for (let after = 0; ;) {
    const page = await d.sql.page("livePacksAfter", after);

    yield page;

    if (page.length < GC_PAGE_ROWS) return;

    after = page.at(-1)?.id ?? after;
  }
}

async function chosen(d: Db, forkedAt: number): Promise<{ sources: LivePack[]; more: boolean }> {
  const dead: LivePack[] = [];
  const small: LivePack[] = [];

  for await (const page of livePacks(d)) {
    for (const p of page) {
      if (p.rows === 0) continue;

      if (mostlyDead(p, forkedAt)) dead.push(p);
      else if (p.bytes < SMALL_PACK_BYTES) small.push(p);
    }
  }

  const candidates = small.length > JOIN_PACKS ? dead.concat(small).sort((a, b) => a.id - b.id) : dead;
  const sources: LivePack[] = [];
  let [bytes, rows] = [0, 0];

  for (const p of candidates) {
    if (sources.length && (bytes + p.live > REPACK_BYTES || rows + p.rows > REPACK_ROWS || sources.length >= REPACK_PACKS)) break;

    sources.push(p);
    bytes += p.live;
    rows += p.rows;
  }

  return { sources, more: sources.length < candidates.length };
}

type Row = { at: number; oid: string; type: ObjectType; size: number; len: number; baseAt: number | null; base: string | null; basePack: number | null; baseEntry: number | null };

async function* rowsOf(d: Db, pack: number): AsyncGenerator<Row[]> {
  for (let after = -1; ;) {
    const page = await d.sql.page("repackRowsAfter", pack, after);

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
    return this.find(old) ?? notCopied(old);
  }

  find(old: number): number | undefined {
    let [lo, hi] = [0, this.#n];

    while (lo < hi) {
      const mid = (lo + hi) >> 1;

      if ((this.#old[mid] ?? 0) < old) lo = mid + 1;
      else hi = mid;
    }

    return lo < this.#n && this.#old[lo] === old ? this.#new[lo] : undefined;
  }
}

const notCopied = (at: number): never => {
  throw new Error(`the base entry at ${at} was not copied before its delta`);
};

function copiedBase(r: Row, pack: number, offsets: Map<number, Offsets>): number | null {
  if (r.baseAt !== null) return offsets.get(pack)?.of(r.baseAt) ?? null;

  if (r.basePack === null || r.baseEntry === null || (r.basePack === pack && r.baseEntry > r.at)) return null;

  return offsets.get(r.basePack)?.of(r.baseEntry) ?? null;
}

type Append = (b: Buffer) => Promise<void>;

async function copied(d: Db, writer: PackWriter, pack: LivePack, offsets: Map<number, Offsets>, append: Append) {
  const own = new Offsets(pack.rows);
  const id = await writer.pack();

  offsets.set(pack.id, own);

  for await (const page of rowsOf(d, pack.id)) {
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

async function written(d: Db, entries: number, fill: (writer: PackWriter, append: Append) => Promise<void>): Promise<number> {
  const writer = new PackWriter(d);
  const sha = createHash("sha1");

  const append = async (b: Buffer) => {
    sha.update(b);
    await writer.append(b);
  };

  await append(packHeader(entries));
  await fill(writer, append);
  await writer.append(sha.digest());

  const id = await writer.end();

  if (id === undefined) throw new Error("a repack wrote no pack");

  return id;
}

export async function moveDeltas(d: Db, deltas: (Packed & { oid: string; type: ObjectType; size: number; baseOid: string })[]): Promise<void> {
  if (!deltas.length) return;

  const offsets = new Map([...Map.groupBy(deltas, (e) => e.pack)].map(([pack, own]) => [pack, new Offsets(own.length)]));

  const id = await written(d, deltas.length, async (writer, append) => {
    const pack = await writer.pack();

    for (const page of chunks(deltas, LOCATED_PAGE_ROWS)) {
      const located: NewEntry[] = [];

      for (const run of runs(page, (e) => e.len)) {
        const stored = await d.storedEntries(run);

        for (const [i, e] of run.entries()) {
          const entry = stored[i];
          const moved = offsets.get(e.pack);

          if (!entry || !moved) throw new Error(`the entry at ${e.at} of pack ${e.pack} was not read`);

          const at = writer.length;
          const baseAt = e.baseAt === null ? undefined : moved.find(e.baseAt);
          const bytes = baseAt === undefined ? withBaseId(entry, e.baseOid) : withDistance(entry, at - baseAt);

          await append(bytes);
          moved.add(e.at, at);
          located.push({ oid: e.oid, type: e.type, size: e.size, at, len: bytes.length, baseAt: baseAt ?? null, base: baseAt === undefined ? e.baseOid : null });
        }
      }

      await d.transaction((tx) => putLocated(tx, pack, located));
    }
  });

  await d.transaction((tx) => tx.sql.write("packLive", id));
}

export async function repack(d: Db, forkedAt: number): Promise<Repacked> {
  const { sources, more } = await chosen(d, forkedAt);

  if (!sources.length) return { packs: 0, more };

  const offsets = new Map<number, Offsets>();

  const id = await written(d, sources.reduce((n, p) => n + p.rows, 0), async (writer, append) => {
    for (const p of sources) await copied(d, writer, p, offsets, append);
  });

  await d.transaction(async (tx) => {
    await tx.sql.write("packLive", id);
    await tx.sql.write("packsDead", sources.map((p) => p.id));
  });

  for (const p of sources) await deletePack(d, p.id);

  return { packs: sources.length, more };
}
