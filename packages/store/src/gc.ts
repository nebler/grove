import { GC_DELETE_BATCH_BYTES, GC_DELETE_BATCH_ROWS, GC_PAGE_ROWS, GC_PLAN_BYTES, READ_BATCH_IDS } from "./limits.js";
import { publish } from "./connected.js";
import { Db, type Sized, type Tx } from "./db.js";
import { withHandle } from "./format/addon.js";
import { type Mark, type Marking, type Stored, type Verdict, mark as reachMark } from "./format/marked.js";
import { OID_RAW_BYTES, type ObjectType } from "./format/objects.js";
import { compress } from "./format/zlib.js";
import { Allowance, KeptList } from "./kept.js";
import { unmetered } from "./meter.js";
import { deletePack } from "./packs.js";
import { repack, repackPlanBytes } from "./repack.js";
import type { Log } from "./seams.js";
import { type Gate, chunks } from "./sql.js";
import { META } from "./statements.js";
import { deleteMeta, forgetClean, markCleanIfSo, markGcNeeded } from "./storage.js";

export interface GcResult {
  reachable: number | null;
  deleted: number;
  repacked: number;
  ms: number;
}

type Row = { oid: string; size: number };

async function* pages<R extends { k: string }>(read: (after: string) => Promise<R[]>): AsyncGenerator<R[]> {
  let after = "";

  for (;;) {
    const rows = await read(after);

    yield rows;

    if (rows.length < GC_PAGE_ROWS) return;

    after = rows.at(-1)?.k ?? after;
  }
}

type EntryRow = { at: number; oid: string; type: ObjectType; size: number; len: number; baseAt: number | null; base: string | null; elsewhere: number };

async function* entryPages(d: Db, pack: number): AsyncGenerator<EntryRow[]> {
  let after = -1;

  for (;;) {
    const rows = await d.sql.page("gcEntriesAfter", pack, after);

    yield rows;

    if (rows.length < GC_PAGE_ROWS) return;

    after = rows.at(-1)?.at ?? after;
  }
}

async function* idPages<R extends { id: number }>(read: (after: number) => Promise<R[]>): AsyncGenerator<R[]> {
  let after = 0;

  for (;;) {
    const page = await read(after);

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

interface Leaning {
  pack: number;
  at: number;
  base: string;
}

class GcPlan {
  readonly #budget: Allowance;
  readonly dead: KeptList<DeadPage>;
  readonly live: KeptList<Buffer>;
  readonly deadEntries: KeptList<Entry>;
  readonly doomed: KeptList<Entry>;
  readonly copies: KeptList<Entry>;
  readonly leaning: KeptList<Leaning>;
  readonly idlePacks: KeptList<number>;
  reachable = 0;
  deleted = 0;

  constructor(maxBytes: number) {
    this.#budget = new Allowance(maxBytes, `gc's pending changes are over ${maxBytes / 2 ** 20} MiB`);
    [this.dead, this.live, this.deadEntries, this.doomed, this.copies, this.leaning, this.idlePacks] = [this.kept(), this.kept(), this.kept(), this.kept(), this.kept(), this.kept(), this.kept()];
  }

  kept<T>(): KeptList<T> {
    return new KeptList<T>(this.#budget);
  }

  spend(bytes: number) {
    if (!this.#budget.take(bytes)) throw this.#budget.refusal();
  }

  add(side: "dead" | "live", rows: Row[]) {
    if (!rows.length) return;

    const dead = side === "dead";

    const cost = rows.length * (OID_RAW_BYTES + (dead ? Float64Array.BYTES_PER_ELEMENT : 0)) + PLAN_PAGE_OVERHEAD_BYTES;

    const packed = () => {
      const oids = Buffer.from(rows.map((row) => row.oid).join(""), "hex");

      if (oids.length !== rows.length * OID_RAW_BYTES) throw new Error("the gc plan contains an invalid object id");

      return oids;
    };

    if (dead) {
      this.dead.make(cost, () => ({ oids: packed(), sizes: Float64Array.from(rows, (row) => row.size) }));
      this.deleted += rows.length;
    } else this.live.make(cost, packed);
  }

  entries(side: "dead" | "doomed" | "copies", entries: Iterable<Entry>) {
    const into = side === "dead" ? this.deadEntries : side === "doomed" ? this.doomed : this.copies;

    for (const e of entries) {
      into.push(e, PLANNED_ENTRY_BYTES);

      if (side === "dead") this.deleted++;
    }
  }
}

function ids(packed: Buffer): string[] {
  const out: string[] = [];

  for (let at = 0; at < packed.length; at += OID_RAW_BYTES) out.push(packed.toString("hex", at, at + OID_RAW_BYTES));

  return out;
}

interface Verdicts {
  objects(page: Stored[]): Verdict[] | Promise<Verdict[]>;
  ids(oids: string[]): Verdict[] | Promise<Verdict[]>;
}

async function planPack(d: Db, verdictsOf: Verdicts, plan: GcPlan, pack: number) {
  const rows = plan.kept<Entry>();
  const dead = new Set<number>();
  const copy = new Set<number>();
  const deadBase = new Set<number>();

  for await (const page of entryPages(d, pack)) {
    const verdicts = await verdictsOf.objects(page.map((r): Stored => ({ oid: r.oid, type: r.type })));
    const outside = page.filter((r) => r.base !== null);
    const baseVerdicts = await verdictsOf.ids(outside.map((r) => r.base ?? ""));

    for (const [i, { elsewhere, ...r }] of page.entries()) {
      rows.push({ pack, ...r }, PLANNED_ENTRY_BYTES);

      if (verdicts[i] === "dead") dead.add(r.at);
      else if (elsewhere) copy.add(r.at);
    }

    for (const [i, r] of outside.entries()) if (baseVerdicts[i] === "dead") deadBase.add(r.at);
  }

  const byAt = new Map(rows.all().map((r) => [r.at, r]));
  const going = (at: number) => dead.has(at) || copy.has(at) || !byAt.has(at);
  const kept = rows.all().filter((r) => !going(r.at));
  const doomed = new Set(kept.filter((r) => deadBase.has(r.at) || (r.baseAt !== null && going(r.baseAt))).map((r) => r.at));

  plan.reachable += kept.length;
  plan.entries("dead", rows.all().filter((r) => dead.has(r.at)));
  plan.entries("copies", rows.all().filter((r) => copy.has(r.at)));
  plan.entries("doomed", kept.filter((r) => doomed.has(r.at)));

  for (const { at, baseAt } of kept) {
    if (baseAt === null || doomed.has(at) || !doomed.has(baseAt)) continue;

    plan.leaning.push({ pack, at, base: byAt.get(baseAt)?.oid ?? "" }, PLANNED_ENTRY_BYTES);
  }
}

const inQuarantine = (d: Db): Verdicts => {
  const ids = async (oids: string[]) => {
    const found = new Set(oids.length ? (await d.sql.page("quarantinedAmong", oids)).map((r) => r.oid) : []);

    return oids.map((oid): Verdict => (found.has(oid) ? "dead" : "live"));
  };

  return { objects: (page) => ids(page.map((s) => s.oid)), ids };
};

async function planLeftovers(d: Db, maxPlanBytes: number): Promise<GcPlan> {
  const plan = new GcPlan(maxPlanBytes);

  for (const table of ["quarantinedLooseAfter", "gcOrphansAfter"] as const) {
    for await (const page of pages((after) => d.sql.page(table, after))) plan.add("dead", page);
  }

  for await (const page of idPages((after) => d.sql.page("quarantinedPacksAfter", after))) {
    for (const { id } of page) await planPack(d, inQuarantine(d), plan, id);
  }

  for await (const page of idPages((after) => d.sql.page("idlePacksAfter", after))) {
    for (const { id, rows } of page) {
      plan.idlePacks.push(id, PLANNED_ENTRY_BYTES);
      plan.deleted += rows;
    }
  }

  let [packs, packed, largest] = [0, 0, 0];

  for await (const page of idPages((after) => d.sql.page("repackableRowsAfter", after))) {
    for (const { rows } of page) {
      packs++;
      packed += rows;
      largest = Math.max(largest, rows);
    }
  }

  plan.spend(repackPlanBytes(packs, packed, largest));

  return plan;
}

async function planCollection(d: Db, chosen: Mark, maxPlanBytes: number): Promise<GcPlan> {
  const marking: Marking = await chosen(d);
  const plan = new GcPlan(maxPlanBytes);

  return withHandle(() => marking.close(), async () => {
    for await (const page of pages((after) => d.sql.page("gcObjectsAfter", after))) {
      const verdicts = marking.objects(page.map((r): Stored => ({ oid: r.oid, type: r.type })));

      plan.reachable += verdicts.filter((verdict) => verdict === "live").length;
      plan.add("dead", page.filter((_, i) => verdicts[i] === "dead"));
    }

    let livePacks = 0;
    let liveRows = 0;
    let largestPack = 0;

    for await (const page of idPages((after) => d.sql.page("gcPacksAfter", after))) {
      for (const { id, state, rows } of page) {
        if (state === "live") {
          livePacks++;
          liveRows += rows;
          largestPack = Math.max(largestPack, rows);
          plan.spend(PLANNED_ENTRY_BYTES);
          await planPack(d, marking, plan, id);
        } else {
          plan.idlePacks.push(id, PLANNED_ENTRY_BYTES);
          plan.deleted += rows;
        }
      }
    }

    for await (const page of pages((after) => d.sql.page("gcQuarantineAfter", after))) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      plan.add("live", page.filter((_, i) => verdicts[i] === "live"));
    }

    for await (const page of pages((after) => d.sql.page("gcOrphansAfter", after))) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      plan.add("dead", page.filter((_, i) => verdicts[i] === "dead"));
    }

    plan.spend(repackPlanBytes(livePacks, liveRows, largestPack));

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
    await d.sql.write("quarantineIds", part);
  }
}

async function deleteEntries(d: Tx, entries: Entry[]) {
  for (const [pack, ats] of Map.groupBy(entries, (e) => e.pack)) {
    await d.sql.write("deleteEntriesAt", pack, ats.map((e) => e.at));
  }
}

async function rematerialize(d: Db, plan: GcPlan) {
  for (const batch of chunks([...plan.leaning], GC_DELETE_BATCH_ROWS)) {
    await d.transaction(async (tx) => {
      for (const [pack, rows] of Map.groupBy(batch, (r) => r.pack)) await tx.sql.write("leanById", pack, rows.map((r): [number, string] => [r.at, r.base]));
    });
  }

  for (const batch of deleteBatches(plan.doomed.all())) {
    const items: Sized[] = batch.map((e) => ({ oid: e.oid, type: e.type, size: e.size, stored: e.len, packed: { pack: e.pack, at: e.at, len: e.len, baseAt: e.baseAt, base: e.base } }));
    const rows: [string, ObjectType, number, Buffer][] = [];

    for await (const o of d.bodies(items)) rows.push([o.oid, o.type, o.data.length, compress(o.data)]);

    await d.transaction(async (tx) => {
      await tx.sql.write("restoreObjects", rows);
      await deleteEntries(tx, batch);
    });
  }
}

const emptyPacks = (d: Db) => d.sql.page("emptyLivePacks");

export async function collectGarbage(sql: Gate, log: Log, chosen?: Mark, maxPlanBytes = GC_PLAN_BYTES): Promise<GcResult> {
  const t = performance.now();
  const d = new Db(sql, unmetered());
  const clean = (await d.meta(META.clean)) !== null;
  const walks = !clean || chosen !== undefined;
  const plan = walks ? await planCollection(d, chosen ?? reachMark, maxPlanBytes) : await planLeftovers(d, maxPlanBytes);
  const { deleted, dead, live } = plan;
  const reachable = walks ? plan.reachable : null;

  if (walks && clean) await d.transaction(forgetClean);
  await rematerialize(d, plan);

  for (const batch of deleteBatches(plan.copies)) await d.transaction((tx) => deleteEntries(tx, batch));

  if (dead.length || plan.deadEntries.length) await d.transaction(markGcNeeded);

  if (walks) {
    for (const { oids } of dead) await d.transaction((tx) => quarantine(tx, ids(oids)));

    for (const part of chunks(plan.deadEntries.all().map((e) => e.oid), READ_BATCH_IDS)) await d.transaction((tx) => quarantine(tx, part));
  }

  for (const page of live) await d.transaction((tx) => publish(tx, ids(page), []));

  for (const batch of deleteBatches(plan.deadEntries)) await d.transaction((tx) => deleteEntries(tx, batch));

  for (const batch of deleteBatches(deadRows(plan))) {
    const oids = batch.map((r) => r.oid);

    await d.transaction(async (tx) => {
      for (const forget of ["forgetObjects", "forgetQuarantine", "forgetParents", "forgetSpecial"] as const) await tx.sql.write(forget, oids);
    });
  }

  for (const pack of plan.idlePacks) await deletePack(d, pack);

  for (let empty = await emptyPacks(d); empty.length; empty = empty.length < GC_PAGE_ROWS ? [] : await emptyPacks(d)) {
    for (const { id } of empty) await deletePack(d, id);
  }

  const repacked = await repack(d, Number(await d.meta(META.forkedAt) ?? 0));

  await d.transaction(async (tx) => {
    if (repacked.more) await markGcNeeded(tx);
    else await deleteMeta(tx, META.gcNeeded);

    await tx.sql.write("forgetWholeBases");

    if (walks) await markCleanIfSo(tx);
  });

  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable: reachable ?? "not counted", deleted, repacked: repacked.packs, ms });

  return { reachable, deleted, repacked: repacked.packs, ms };
}
