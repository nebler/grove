import { GC_DELETE_BATCH_BYTES, GC_DELETE_BATCH_ROWS, GC_PAGE_ROWS, GC_PLAN_BYTES, READ_BATCH_IDS } from "./limits.js";
import { publish } from "./connected.js";
import { Db, type Sized, type Tx } from "./db.js";
import { LimitError } from "./errors.js";
import { withHandle } from "./format/addon.js";
import { type Mark, type Marking, type Stored, mark as chosenMark } from "./format/marked.js";
import { OID_RAW_BYTES, type ObjectType } from "./format/objects.js";
import { compress } from "./format/zlib.js";
import { unmetered } from "./meter.js";
import { deletePack } from "./packs.js";
import type { Log } from "./seams.js";
import { type Sql, chunks, marks } from "./sql.js";
import { deleteMeta, forgetClean, markCleanIfSo, markGcNeeded } from "./storage.js";

export interface GcResult {
  reachable: number;
  deleted: number;
  ms: number;
}

const PAGES = {
  objects: "SELECT oid AS k, oid, size, type FROM objects WHERE oid > ? ORDER BY oid LIMIT ?",
  deltas: `SELECT oid AS k, oid, size FROM deltas WHERE oid > ? AND NOT EXISTS
    (SELECT 1 FROM objects WHERE objects.oid = deltas.oid) ORDER BY oid LIMIT ?`,
  danglingDeltas: `SELECT oid AS k, oid, size FROM deltas WHERE oid > ? AND NOT EXISTS
    (SELECT 1 FROM objects WHERE objects.oid = deltas.base) ORDER BY oid LIMIT ?`,
  quarantine: `SELECT oid AS k, oid, 0 AS size FROM quarantine WHERE oid > ? ORDER BY oid LIMIT ?`,
  orphans: `SELECT oid AS k, oid, 0 AS size FROM quarantine WHERE oid > ?
    AND NOT EXISTS (SELECT 1 FROM objects WHERE objects.oid = quarantine.oid)
    AND NOT EXISTS (SELECT 1 FROM deltas WHERE deltas.oid = quarantine.oid)
    AND NOT EXISTS (SELECT 1 FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live' WHERE l.oid = unhex(quarantine.oid)) ORDER BY oid LIMIT ?`,
};

type Row = { oid: string; size: number; type: ObjectType };

async function* pages(sql: Sql, query: string): AsyncGenerator<Row[]> {
  let after = "";

  for (;;) {
    const rows = await sql.execute<Row & { k: string }>(query, after, GC_PAGE_ROWS);

    yield rows;

    if (rows.length < GC_PAGE_ROWS) return;

    after = rows.at(-1)?.k ?? after;
  }
}

type EntryRow = { at: number; oid: string; type: ObjectType; size: number; len: number; baseAt: number | null; base: string | null; elsewhere: number };

async function* entryPages(sql: Sql, pack: number): AsyncGenerator<EntryRow[]> {
  let after = -1;

  for (;;) {
    const rows = await sql.execute<EntryRow>(`SELECT at, lower(hex(oid)) AS oid, type, size, len, base_at AS baseAt, nullif(lower(hex(base)), '') AS base,
        EXISTS (SELECT 1 FROM objects o WHERE o.oid = lower(hex(l.oid)))
          OR EXISTS (SELECT 1 FROM located b JOIN packs p ON p.id = b.pack AND p.state = 'live' WHERE b.oid = l.oid AND b.pack < l.pack) AS elsewhere
      FROM located l WHERE pack = ? AND at > ? ORDER BY at LIMIT ?`, pack, after, GC_PAGE_ROWS);

    yield rows;

    if (rows.length < GC_PAGE_ROWS) return;

    after = rows.at(-1)?.at ?? after;
  }
}

async function* packPages(sql: Sql): AsyncGenerator<{ id: number; state: string; rows: number }[]> {
  let after = 0;

  for (;;) {
    const page = await sql.execute<{ id: number; state: string; rows: number }>(
      "SELECT id, state, (SELECT count(*) FROM located WHERE pack = packs.id) AS rows FROM packs WHERE id > ? ORDER BY id LIMIT ?", after, GC_PAGE_ROWS);

    yield page;

    if (page.length < GC_PAGE_ROWS) return;

    after = page.at(-1)?.id ?? after;
  }
}

const PLAN_PAGE_OVERHEAD_BYTES = 256;
const PLANNED_ENTRY_BYTES = 64;

type DeadPage = { oids: Buffer; sizes: Float64Array };

interface Entry {
  pack: number;
  at: number;
  oid: string;
  type: ObjectType;
  size: number;
  len: number;
  baseAt: number | null;
  base: string | null;
}

class GcPlan {
  readonly dead: DeadPage[] = [];
  readonly live: Buffer[] = [];
  readonly deadEntries: Entry[] = [];
  readonly doomed: Entry[] = [];
  readonly copies: Entry[] = [];
  readonly idlePacks: number[] = [];
  reachable = 0;
  deleted = 0;
  #bytes = 0;

  constructor(readonly maxBytes: number) {}

  hold(rows: number) {
    this.#spend(rows * PLANNED_ENTRY_BYTES);
  }

  #spend(bytes: number) {
    this.#bytes += bytes;

    if (this.#bytes > this.maxBytes) throw new LimitError(`gc's pending changes are over ${this.maxBytes / 2 ** 20} MiB`);
  }

  add(side: "dead" | "live", rows: Row[]) {
    if (!rows.length) return;

    const dead = side === "dead";

    this.#spend(rows.length * (OID_RAW_BYTES + (dead ? Float64Array.BYTES_PER_ELEMENT : 0)) + PLAN_PAGE_OVERHEAD_BYTES);

    const oids = Buffer.from(rows.map((row) => row.oid).join(""), "hex");

    if (oids.length !== rows.length * OID_RAW_BYTES) throw new Error("the gc plan contains an invalid object id");

    if (dead) {
      this.dead.push({ oids, sizes: Float64Array.from(rows, (row) => row.size) });
      this.deleted += rows.length;
    } else this.live.push(oids);
  }

  entries(side: "dead" | "doomed" | "copies", entries: Entry[]) {
    this.#spend(entries.length * PLANNED_ENTRY_BYTES);

    const into = side === "dead" ? this.deadEntries : side === "doomed" ? this.doomed : this.copies;

    for (const e of entries) into.push(e);

    if (side === "dead") this.deleted += entries.length;
  }
}

function ids(packed: Buffer): string[] {
  const out: string[] = [];

  for (let at = 0; at < packed.length; at += OID_RAW_BYTES) out.push(packed.toString("hex", at, at + OID_RAW_BYTES));

  return out;
}

async function planPack(sql: Sql, marking: Marking, plan: GcPlan, pack: number) {
  const rows: Entry[] = [];
  const dead = new Set<number>();
  const copy = new Set<number>();
  const deadBase = new Set<number>();

  for await (const page of entryPages(sql, pack)) {
    const verdicts = marking.objects(page.map((r): Stored => ({ oid: r.oid, type: r.type })));
    const outside = page.filter((r) => r.base !== null);
    const baseVerdicts = marking.ids(outside.map((r) => r.base ?? ""));

    plan.hold(page.length);

    for (const [i, { elsewhere, ...r }] of page.entries()) {
      rows.push({ pack, ...r });

      if (verdicts[i] === "dead") dead.add(r.at);
      else if (elsewhere) copy.add(r.at);
    }

    for (const [i, r] of outside.entries()) if (baseVerdicts[i] === "dead") deadBase.add(r.at);
  }

  const byAt = new Map(rows.map((r) => [r.at, r]));
  const lost = new Map<number, boolean>();

  const fateOf = (r: Entry) => {
    const chain: Entry[] = [];
    const seen = new Set<number>();
    let fate: boolean | undefined;

    for (let e = r; fate === undefined;) {
      const known = lost.get(e.at);

      if (known !== undefined) fate = known;
      else if (e !== r && (dead.has(e.at) || copy.has(e.at))) fate = true;
      else {
        chain.push(e);
        seen.add(e.at);

        const base = e.baseAt === null ? undefined : byAt.get(e.baseAt);

        if (deadBase.has(e.at) || (e.baseAt !== null && !base)) fate = true;
        else if (!base) fate = false;
        else if (seen.has(base.at)) throw new Error(`the entry at ${e.at} of pack ${pack} is its own base down its chain`);
        else e = base;
      }
    }

    for (const e of chain) lost.set(e.at, fate);
  };

  const kept = (r: Entry) => !dead.has(r.at) && !copy.has(r.at);

  for (const r of rows) if (kept(r)) fateOf(r);

  plan.reachable += rows.length - dead.size - copy.size;
  plan.entries("dead", rows.filter((r) => dead.has(r.at)));
  plan.entries("copies", rows.filter((r) => copy.has(r.at)));
  plan.entries("doomed", rows.filter((r) => kept(r) && lost.get(r.at) === true));
}

async function planCollection(sql: Sql, d: Db, chosen: Mark, maxPlanBytes: number): Promise<GcPlan> {
  const marking: Marking = await chosen(d);
  const plan = new GcPlan(maxPlanBytes);

  return withHandle(() => marking.close(), async () => {
    for await (const page of pages(sql, PAGES.objects)) {
      const verdicts = marking.objects(page.map((r): Stored => ({ oid: r.oid, type: r.type })));

      plan.reachable += verdicts.filter((verdict) => verdict === "live").length;
      plan.add("dead", page.filter((_, i) => verdicts[i] === "dead"));
    }

    for await (const page of pages(sql, PAGES.deltas)) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      plan.add("dead", page.filter((_, i) => verdicts[i] === "dead"));
    }

    for await (const page of packPages(sql)) {
      plan.hold(page.length);

      for (const { id, state, rows } of page) {
        if (state === "live") await planPack(sql, marking, plan, id);
        else {
          plan.idlePacks.push(id);
          plan.deleted += rows;
        }
      }
    }

    for await (const page of pages(sql, PAGES.quarantine)) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      plan.add("live", page.filter((_, i) => verdicts[i] === "live"));
    }

    for await (const page of pages(sql, PAGES.orphans)) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      plan.add("dead", page.filter((_, i) => verdicts[i] === "dead"));
    }

    return plan;
  });
}

function* deadRows(plan: GcPlan): Generator<{ oid: string; size: number }> {
  for (const { oids, sizes } of plan.dead) {
    for (const [i, size] of sizes.entries()) {
      const at = i * OID_RAW_BYTES;

      yield { oid: oids.toString("hex", at, at + OID_RAW_BYTES), size };
    }
  }

  for (const e of plan.deadEntries) yield { oid: e.oid, size: e.size };
}

function* deleteBatches<T extends { size: number }>(rows: Iterable<T>): Generator<T[]> {
  let batch: T[] = [];
  let size = 0;

  for (const row of rows) {
    if (batch.length && (size + row.size > GC_DELETE_BATCH_BYTES || batch.length >= GC_DELETE_BATCH_ROWS)) {
      yield batch;

      batch = [];
      size = 0;
    }

    batch.push(row);
    size += row.size;
  }

  if (batch.length) yield batch;
}

async function quarantine(d: Tx, oids: string[]) {
  for (const part of chunks(oids, READ_BATCH_IDS)) {
    await d.run("INSERT OR IGNORE INTO quarantine (oid) SELECT value FROM json_each(?)", JSON.stringify(part));
  }
}

async function deleteEntries(d: Tx, entries: Entry[]) {
  for (const [pack, ats] of Map.groupBy(entries, (e) => e.pack)) {
    await d.run("DELETE FROM located WHERE pack = ? AND at IN (SELECT value FROM json_each(?))", pack, JSON.stringify(ats.map((e) => e.at)));
  }
}

async function rematerialize(d: Db, doomed: Entry[]) {
  for (const batch of deleteBatches(doomed)) {
    const items: Sized[] = batch.map((e) => ({ oid: e.oid, type: e.type, size: e.size, stored: e.len, packed: { pack: e.pack, at: e.at, len: e.len, baseAt: e.baseAt, base: e.base } }));
    const rows: [string, ObjectType, number, Buffer][] = [];

    for await (const o of d.bodies(items)) rows.push([o.oid, o.type, o.data.length, compress(o.data)]);

    await d.transaction((tx) => tx.run(`INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES ${marks(rows.length).replaceAll("?", "(?, ?, ?, ?)")}`, ...rows.flat()));
  }

  for (const batch of deleteBatches(doomed)) await d.transaction((tx) => deleteEntries(tx, batch));
}

export async function collectGarbage(sql: Sql, log: Log, chosen: Mark = chosenMark, maxPlanBytes = GC_PLAN_BYTES): Promise<GcResult> {
  const t = performance.now();
  const d = new Db(sql, unmetered());
  const plan = await planCollection(sql, d, chosen, maxPlanBytes);
  const { reachable, deleted, dead, live } = plan;

  if ((await d.meta("clean")) !== null) await d.transaction(forgetClean);
  await rematerialize(d, plan.doomed);

  for (const batch of deleteBatches(plan.copies)) await d.transaction((tx) => deleteEntries(tx, batch));

  if (dead.length || plan.deadEntries.length) await d.transaction(markGcNeeded);

  for (const { oids } of dead) await d.transaction((tx) => quarantine(tx, ids(oids)));

  for (const part of chunks(plan.deadEntries, READ_BATCH_IDS)) await d.transaction((tx) => quarantine(tx, part.map((e) => e.oid)));

  for (const page of live) await d.transaction((tx) => publish(tx, ids(page), []));

  for (const batch of deleteBatches(deadRows(plan))) {
    const oids = batch.map((r) => r.oid);

    await d.transaction(async (tx) => {
      for (const table of ["objects", "deltas", "quarantine", "parents", "special"]) await tx.run(`DELETE FROM ${table} WHERE oid IN (${marks(oids.length)})`, ...oids);
    });
  }

  for (const batch of deleteBatches(plan.deadEntries)) await d.transaction((tx) => deleteEntries(tx, batch));

  const empty = await sql.execute<{ id: number }>("SELECT id FROM packs p WHERE state = 'live' AND NOT EXISTS (SELECT 1 FROM located WHERE pack = p.id)");

  for (const pack of [...plan.idlePacks, ...empty.map((p) => p.id)]) await deletePack(d, pack);

  for await (const page of pages(sql, PAGES.danglingDeltas)) {
    for (const batch of deleteBatches(page)) {
      await d.transaction((tx) => tx.run(`DELETE FROM deltas WHERE oid IN (${marks(batch.length)})`, ...batch.map((r) => r.oid)));
    }
  }

  await d.transaction(async (tx) => {
    await deleteMeta(tx, "gcNeeded");
    await markCleanIfSo(tx);
  });

  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable, deleted, ms });

  return { reachable, deleted, ms };
}
