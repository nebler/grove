import { GC_DELETE_BATCH_BYTES, GC_DELETE_BATCH_ROWS, GC_PAGE_ROWS, GC_PLAN_BYTES, READ_BATCH_IDS } from "./limits.js";
import { publish } from "./connected.js";
import { Db, type Sized, type Tx } from "./db.js";
import { withHandle } from "./format/addon.js";
import { type Mark, type Marking, type Stored, mark as chosenMark } from "./format/marked.js";
import { OID_RAW_BYTES, type ObjectType } from "./format/objects.js";
import { compress } from "./format/zlib.js";
import { Allowance, KeptList } from "./kept.js";
import { unmetered } from "./meter.js";
import { deletePack } from "./packs.js";
import { moveDeltas, repack, repackPlanBytes } from "./repack.js";
import type { Log } from "./seams.js";
import { type Gate, chunks } from "./sql.js";
import { LOOSE_COPY, META } from "./statements.js";
import { deleteMeta, forgetClean, markCleanIfSo, markGcNeeded } from "./storage.js";

export interface GcResult {
  reachable: number;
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

async function* packPages(d: Db): AsyncGenerator<{ id: number; state: string; rows: number }[]> {
  let after = 0;

  for (;;) {
    const page = await d.sql.page("gcPacksAfter", after);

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

interface Leaning extends Entry {
  baseOid: string;
}

class GcPlan {
  readonly #budget: Allowance;
  readonly dead: KeptList<DeadPage>;
  readonly live: KeptList<Buffer>;
  readonly deadEntries: KeptList<Entry>;
  readonly doomed: KeptList<Entry>;
  readonly leaning: KeptList<Leaning>;
  readonly copies: KeptList<Entry>;
  readonly idlePacks: KeptList<number>;
  reachable = 0;
  deleted = 0;

  constructor(maxBytes: number) {
    this.#budget = new Allowance(maxBytes, `gc's pending changes are over ${maxBytes / 2 ** 20} MiB`);
    [this.dead, this.live, this.deadEntries, this.doomed, this.leaning, this.copies, this.idlePacks] = [this.kept(), this.kept(), this.kept(), this.kept(), this.kept(), this.kept(), this.kept()];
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

async function planPack(d: Db, marking: Marking, plan: GcPlan, pack: number) {
  const rows = plan.kept<Entry>();
  const dead = new Set<number>();
  const copy = new Set<number>();
  const loose = new Set<number>();
  const deadBase = new Set<number>();

  for await (const page of entryPages(d, pack)) {
    const verdicts = marking.objects(page.map((r): Stored => ({ oid: r.oid, type: r.type })));
    const outside = page.filter((r) => r.base !== null);
    const baseVerdicts = marking.ids(outside.map((r) => r.base ?? ""));

    for (const [i, { elsewhere, ...r }] of page.entries()) {
      rows.push({ pack, ...r }, PLANNED_ENTRY_BYTES);

      if (verdicts[i] === "dead") dead.add(r.at);
      else if (elsewhere) copy.add(r.at);

      if (elsewhere === LOOSE_COPY) loose.add(r.at);
    }

    for (const [i, r] of outside.entries()) if (baseVerdicts[i] === "dead") deadBase.add(r.at);
  }

  const byAt = new Map(rows.all().map((r) => [r.at, r]));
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
  plan.entries("dead", rows.all().filter((r) => dead.has(r.at)));
  plan.entries("copies", rows.all().filter((r) => copy.has(r.at)));

  for (const r of rows) {
    if (!kept(r) || !lost.get(r.at)) continue;

    const base = r.baseAt === null ? undefined : byAt.get(r.baseAt);

    if (base && (kept(base) || (copy.has(base.at) && loose.has(base.at)))) plan.leaning.push({ ...r, baseOid: base.oid }, PLANNED_ENTRY_BYTES);
    else plan.entries("doomed", [r]);
  }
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

    for await (const page of packPages(d)) {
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

    plan.spend(repackPlanBytes(livePacks + Math.min(1, plan.leaning.length), liveRows, Math.max(largestPack, plan.leaning.length)));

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

async function rebase(d: Db, doomed: readonly Entry[], leaning: Leaning[]) {
  for (const batch of deleteBatches(doomed)) {
    const items: Sized[] = batch.map((e) => ({ oid: e.oid, type: e.type, size: e.size, stored: e.len, packed: { pack: e.pack, at: e.at, len: e.len, baseAt: e.baseAt, base: e.base } }));
    const rows: [string, ObjectType, number, Buffer][] = [];

    for await (const o of d.bodies(items)) rows.push([o.oid, o.type, o.data.length, compress(o.data)]);

    await d.transaction((tx) => tx.sql.write("restoreObjects", rows));
  }

  await moveDeltas(d, leaning);

  for (const batch of deleteBatches([...doomed, ...leaning].sort((a, b) => b.at - a.at))) await d.transaction((tx) => deleteEntries(tx, batch));
}

const unstoredVerdicts = (d: Db) => d.sql.page("verdictsOfNoObject");

const emptyPacks = (d: Db) => d.sql.page("emptyLivePacks");

export async function collectGarbage(sql: Gate, log: Log, chosen: Mark = chosenMark, maxPlanBytes = GC_PLAN_BYTES): Promise<GcResult> {
  const t = performance.now();
  const d = new Db(sql, unmetered());
  const plan = await planCollection(d, chosen, maxPlanBytes);
  const { reachable, deleted, dead, live } = plan;

  if ((await d.meta(META.clean)) !== null) await d.transaction(forgetClean);
  await rebase(d, plan.doomed.all(), [...plan.leaning]);

  for (const batch of deleteBatches(plan.copies)) await d.transaction((tx) => deleteEntries(tx, batch));

  if (dead.length || plan.deadEntries.length) await d.transaction(markGcNeeded);

  for (const { oids } of dead) await d.transaction((tx) => quarantine(tx, ids(oids)));

  for (const part of chunks(plan.deadEntries.all().map((e) => e.oid), READ_BATCH_IDS)) await d.transaction((tx) => quarantine(tx, part));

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

  for (let left = await unstoredVerdicts(d); left.length; left = left.length < GC_PAGE_ROWS ? [] : await unstoredVerdicts(d)) {
    const oids = left.map((r) => r.oid);

    await d.transaction((tx) => tx.sql.write("forgetSpecial", oids));
  }

  const repacked = await repack(d, Number(await d.meta(META.forkedAt) ?? 0));

  await d.transaction(async (tx) => {
    if (repacked.more) await markGcNeeded(tx);
    else await deleteMeta(tx, META.gcNeeded);

    await markCleanIfSo(tx);
  });

  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable, deleted, repacked: repacked.packs, ms });

  return { reachable, deleted, repacked: repacked.packs, ms };
}
