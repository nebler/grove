import { GC_DELETE_BATCH_BYTES, GC_DELETE_BATCH_ROWS, GC_PAGE_ROWS, GC_PLAN_BYTES, READ_BATCH_IDS } from "./limits.js";
import { publish } from "./connected.js";
import { Db, type Sized, type Tx } from "./db.js";
import { withHandle } from "./format/addon.js";
import { type Mark, type Marking, type Stored, type Verdict, mark as reachMark } from "./format/marked.js";
import { OID_RAW_BYTES, type ObjectType } from "./format/objects.js";
import { compress } from "./format/zlib.js";
import { Allowance, KeptList, KeptMap } from "./kept.js";
import { type Hold, alreadyHeld } from "./lock.js";
import { unmetered } from "./meter.js";
import { deletePack } from "./packs.js";
import { repack, repackPlanBytes } from "./repack.js";
import type { Log } from "./seams.js";
import { type Gate, chunks } from "./sql.js";
import { META } from "./statements.js";
import { forgetClean, markGcNeeded } from "./storage.js";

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
  at: number;
  base: string;
}

interface PackPlan {
  pack: number;
  reachable: number;
  dead: KeptList<Entry>;
  copies: KeptList<Entry>;
  doomed: KeptList<Entry>;
  leaning: KeptList<Leaning>;
}

class GcPlan {
  readonly #budget: Allowance;
  readonly loose: KeptList<DeadPage>;
  readonly hidden: KeptList<Buffer>;
  readonly packs: KeptMap<number, PackPlan>;
  looseReachable = 0;

  constructor(maxBytes: number) {
    this.#budget = new Allowance(maxBytes, `gc's pending changes are over ${maxBytes / 2 ** 20} MiB`);
    [this.loose, this.hidden] = [this.kept(), this.kept()];
    this.packs = new KeptMap(this.#budget, () => PLANNED_ENTRY_BYTES);
  }

  kept<T>(): KeptList<T> {
    return new KeptList<T>(this.#budget);
  }

  entries<T>(entries: Iterable<T>): KeptList<T> {
    const list = this.kept<T>();

    for (const e of entries) list.push(e, PLANNED_ENTRY_BYTES);

    return list;
  }

  spend(bytes: number) {
    if (!this.#budget.take(bytes)) throw this.#budget.refusal();
  }

  addDead(rows: Row[]) {
    if (rows.length) this.loose.make(rows.length * (OID_RAW_BYTES + Float64Array.BYTES_PER_ELEMENT) + PLAN_PAGE_OVERHEAD_BYTES, () => ({ oids: packedOids(rows), sizes: Float64Array.from(rows, (row) => row.size) }));
  }

  addHidden(rows: Row[]) {
    if (rows.length) this.hidden.make(rows.length * OID_RAW_BYTES + PLAN_PAGE_OVERHEAD_BYTES, () => packedOids(rows));
  }

  get reachable(): number {
    return [...this.packs.values()].reduce((n, p) => n + p.reachable, this.looseReachable);
  }
}

function packedOids(rows: Row[]): Buffer {
  const oids = Buffer.from(rows.map((row) => row.oid).join(""), "hex");

  if (oids.length !== rows.length * OID_RAW_BYTES) throw new Error("the gc plan contains an invalid object id");

  return oids;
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

async function planPack(d: Db, verdictsOf: Verdicts, plan: GcPlan, pack: number): Promise<PackPlan> {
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

  const all = rows.all();
  const byAt = new Map(all.map((r) => [r.at, r]));
  const going = (at: number) => dead.has(at) || copy.has(at) || !byAt.has(at);
  const kept = all.filter((r) => !going(r.at));
  const doomed = new Map(kept.filter((r) => deadBase.has(r.at) || (r.baseAt !== null && going(r.baseAt))).map((r) => [r.at, r]));

  const leaning = all.flatMap(({ at, baseAt }): Leaning[] => {
    const base = baseAt === null || doomed.has(at) ? undefined : doomed.get(baseAt);

    return base ? [{ at, base: base.oid }] : [];
  });

  const planned = {
    pack,
    reachable: kept.length,
    dead: plan.entries(all.filter((r) => dead.has(r.at))),
    copies: plan.entries(all.filter((r) => copy.has(r.at))),
    doomed: plan.entries(doomed.values()),
    leaning: plan.entries(leaning),
  };

  plan.packs.add(pack, planned);

  return planned;
}

const inQuarantine = (d: Db): Verdicts => {
  const ids = async (oids: string[]) => {
    const found = new Set(oids.length ? (await d.sql.page("quarantinedAmong", oids)).map((r) => r.oid) : []);

    return oids.map((oid): Verdict => (found.has(oid) ? "dead" : "live"));
  };

  return { objects: (page) => ids(page.map((s) => s.oid)), ids };
};

async function planLeftovers(d: Db, plan: GcPlan) {
  for (const table of ["quarantinedLooseAfter", "gcOrphansAfter"] as const) {
    for await (const page of pages((after) => d.sql.page(table, after))) plan.addDead(page);
  }

  for await (const page of idPages((after) => d.sql.page("quarantinedPacksAfter", after))) {
    for (const { id } of page) await planPack(d, inQuarantine(d), plan, id);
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
}

async function planMarked(d: Db, marking: Marking, plan: GcPlan) {
  for await (const page of pages((after) => d.sql.page("gcObjectsAfter", after))) {
    const verdicts = marking.objects(page.map((r): Stored => ({ oid: r.oid, type: r.type })));

    plan.looseReachable += verdicts.filter((verdict) => verdict === "live").length;
    plan.addDead(page.filter((_, i) => verdicts[i] === "dead"));
  }

  let [livePacks, liveRows, largestPack] = [0, 0, 0];

  for await (const page of idPages((after) => d.sql.page("gcPacksAfter", after))) {
    for (const { id, state, rows } of page) {
      if (state !== "live") continue;

      livePacks++;
      liveRows += rows;
      largestPack = Math.max(largestPack, rows);
      await planPack(d, marking, plan, id);
    }
  }

  for await (const page of pages((after) => d.sql.page("gcQuarantineAfter", after))) {
    const verdicts = marking.ids(page.map((r) => r.oid));

    plan.addHidden(page.filter((_, i) => verdicts[i] === "live"));
  }

  for await (const page of pages((after) => d.sql.page("gcOrphansAfter", after))) {
    const verdicts = marking.ids(page.map((r) => r.oid));

    plan.addDead(page.filter((_, i) => verdicts[i] === "dead"));
  }

  plan.spend(repackPlanBytes(livePacks, liveRows, largestPack));
}

async function planArrivals(d: Db, marking: Marking, plan: GcPlan): Promise<PackPlan[]> {
  const planned: PackPlan[] = [];

  for await (const page of idPages((after) => d.sql.page("livePackIdsAfter", after))) {
    for (const { id } of page) if (!plan.packs.has(id)) planned.push(await planPack(d, marking, plan, id));
  }

  return planned;
}

async function replanRevived(d: Db, marking: Marking, plan: GcPlan): Promise<{ again: PackPlan[]; revived: string[] }> {
  const again: PackPlan[] = [];
  const revived: string[] = [];

  for (const { pack, dead } of plan.packs.values()) {
    const back = reachedOf(marking, dead.all().map((e) => e.oid));

    if (back.length === 0) continue;

    again.push(await planPack(d, marking, plan, pack));
    revived.push(...back);
  }

  return { again, revived };
}

function reachedOf(marking: Marking, oids: string[]): string[] {
  return chunks(oids, GC_PAGE_ROWS).flatMap((part) => {
    const verdicts = marking.ids(part);

    return part.filter((_, i) => verdicts[i] === "live");
  });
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

interface Settling {
  pack: number;
  leaning: Iterable<Leaning>;
  doomed: Iterable<Entry>;
}

async function settleBases(d: Db, plans: Iterable<Settling>, hold: Hold) {
  for (const { pack, leaning, doomed } of plans) {
    for (const batch of chunks([...leaning], GC_DELETE_BATCH_ROWS)) {
      await hold(() => d.transaction((tx) => tx.sql.write("leanById", pack, batch.map((r): [number, string] => [r.at, r.base]))));
    }

    for (const batch of deleteBatches(doomed)) {
      const items: Sized[] = batch.map((e) => ({ oid: e.oid, type: e.type, size: e.size, stored: e.len, packed: { pack: e.pack, at: e.at, len: e.len, baseAt: e.baseAt, base: e.base } }));
      const rows: [string, ObjectType, number, Buffer][] = [];

      for await (const o of d.bodies(items)) rows.push([o.oid, o.type, o.data.length, compress(o.data)]);

      await hold(() => d.transaction(async (tx) => {
        await tx.sql.write("restoreObjects", rows);
        await deleteEntries(tx, batch);
      }));
    }
  }
}

async function deleteDead(d: Db, plan: GcPlan, marking?: Marking): Promise<number> {
  const plans = [...plan.packs.values()];
  const loose: { oid: string; size: number }[] = [];
  const reached: string[] = [];

  for (const { oids, sizes } of plan.loose) {
    const page = ids(oids);
    const back = new Set(marking ? reachedOf(marking, page) : []);

    for (const [i, oid] of page.entries()) if (!back.has(oid)) loose.push({ oid, size: sizes[i] ?? 0 });

    reached.push(...back);
  }

  const packed = plans.flatMap((p) => [...p.dead]);

  for (const batch of deleteBatches(plans.flatMap((p) => [...p.copies]))) await d.transaction((tx) => deleteEntries(tx, batch));

  if (marking) for (const part of chunks([...loose, ...packed].map((r) => r.oid), GC_PAGE_ROWS)) await d.transaction((tx) => quarantine(tx, part));

  for (const page of [...[...plan.hidden].map(ids), reached]) if (page.length) await d.transaction((tx) => publish(tx, page, []));

  for (const batch of deleteBatches(packed)) await d.transaction((tx) => deleteEntries(tx, batch));

  for (const batch of deleteBatches([...loose, ...packed])) {
    const oids = batch.map((r) => r.oid);

    await d.transaction(async (tx) => {
      for (const forget of ["forgetObjects", "forgetQuarantine", "forgetParents", "forgetSpecial"] as const) await tx.sql.write(forget, oids);
    });
  }

  return loose.length + packed.length;
}

async function hideIdlePacks(d: Db): Promise<{ going: number[]; rows: number }> {
  const going: number[] = [];
  let gone = 0;

  const hide = async (packs: number[]) => {
    if (packs.length) await d.transaction((tx) => tx.sql.write("packsGoing", packs));

    going.push(...packs);
  };

  for await (const page of idPages((after) => d.sql.page("idlePacksAfter", after))) {
    await hide(page.map((p) => p.id));
    gone += page.reduce((n, p) => n + p.rows, 0);
  }

  for (let more = true; more;) {
    const empty = await d.sql.page("emptyLivePacks");

    await hide(empty.map((p) => p.id));
    more = empty.length === GC_PAGE_ROWS;
  }

  return { going, rows: gone };
}

async function forgetUnstoredVerdicts(d: Db) {
  for (let more = true; more;) {
    const left = await d.sql.page("verdictsOfNoObject");

    if (left.length) await d.transaction((tx) => tx.sql.write("forgetSpecial", left.map((r) => r.oid)));

    more = left.length === GC_PAGE_ROWS;
  }
}

interface Collected {
  reachable: number | null;
  deleted: number;
  going: number[];
  asked: string | null;
}

async function collectLeftovers(d: Db, maxPlanBytes: number): Promise<Collected> {
  const asked = await d.meta(META.gcNeeded);
  const plan = new GcPlan(maxPlanBytes);

  await planLeftovers(d, plan);
  await settleBases(d, plan.packs.values(), alreadyHeld);

  const deleted = await deleteDead(d, plan);
  const { going, rows } = await hideIdlePacks(d);

  await forgetUnstoredVerdicts(d);

  return { reachable: null, deleted: deleted + rows, going, asked };
}

async function collectMarked(d: Db, mark: Mark, maxPlanBytes: number, hold: Hold): Promise<Collected | undefined> {
  const asked = await d.meta(META.gcNeeded);
  const marking = await mark(d);

  return withHandle(() => marking.close(), async () => {
    const plan = new GcPlan(maxPlanBytes);
    const shared = hold !== alreadyHeld;

    await planMarked(d, marking, plan);

    if (shared) {
      await marking.more();
      await planArrivals(d, marking, plan);

      if (marking.missing()) return undefined;
    }

    if ((await d.meta(META.clean)) !== null) await d.transaction(forgetClean);

    await settleBases(d, plan.packs.values(), hold);

    return hold(async () => {
      const revived: string[] = [];

      if (shared) {
        await marking.more();

        const arrived = await planArrivals(d, marking, plan);
        const replanned = await replanRevived(d, marking, plan);

        revived.push(...replanned.revived);
        await settleBases(d, [...arrived, ...replanned.again], alreadyHeld);
      }

      for (const part of chunks(revived, READ_BATCH_IDS)) await d.transaction((tx) => publish(tx, part, []));

      const deleted = await deleteDead(d, plan, marking);
      const { going, rows } = await hideIdlePacks(d);

      await forgetUnstoredVerdicts(d);

      await d.transaction((tx) => tx.sql.write("cleanUnlessAskedAgain", asked));

      return { reachable: plan.reachable, deleted: deleted + rows, going, asked };
    });
  });
}

async function unpackSmall(d: Db, maxRows: number, hold: Hold): Promise<number[]> {
  const emptied: number[] = [];

  if (maxRows === 0) return emptied;

  for await (const page of idPages((after) => d.sql.page("unpackableAfter", after, maxRows))) {
    for (const { id } of page) {
      const entries: Entry[] = [];

      for await (const rows of entryPages(d, id)) entries.push(...rows.map((r): Entry => ({ pack: id, at: r.at, oid: r.oid, type: r.type, size: r.size, len: r.len, baseAt: r.baseAt, base: r.base })));

      await unpack(d, id, entries, hold);
      emptied.push(id);
    }
  }

  return emptied;
}

async function unpack(d: Db, pack: number, entries: Entry[], hold: Hold) {
  const oidAt = new Map(entries.map((e) => [e.at, e.oid]));
  const inOneStep = [...deleteBatches(entries)].length === 1;

  const leaning = inOneStep ? [] : entries.flatMap(({ at, baseAt }): Leaning[] => {
    const base = baseAt === null ? undefined : oidAt.get(baseAt);

    return base === undefined ? [] : [{ at, base }];
  });

  await settleBases(d, [{ pack, leaning, doomed: entries }], hold);
  await hold(() => d.transaction((tx) => tx.sql.write("packsGoing", [pack])));
}

export async function collectGarbage(sql: Gate, log: Log, chosen?: Mark, maxPlanBytes = GC_PLAN_BYTES, hold: Hold = alreadyHeld, unpackRows = 0): Promise<GcResult> {
  const t = performance.now();
  const d = new Db(sql, unmetered());

  const leftovers = await hold(async () => {
    if (chosen !== undefined || (await d.meta(META.clean)) === null) return undefined;

    return collectLeftovers(d, maxPlanBytes);
  });

  const collected = leftovers ?? await collectMarked(d, chosen ?? reachMark, maxPlanBytes, hold);

  if (collected === undefined) return hold(() => collectGarbage(sql, log, chosen, maxPlanBytes, alreadyHeld, unpackRows));

  const { reachable, deleted, going, asked } = collected;

  going.push(...await unpackSmall(d, unpackRows, hold));

  for (const pack of going) await deletePack(d, pack);

  const repacked = await repack(d, Number(await d.meta(META.forkedAt) ?? 0), hold);

  await hold(() => d.transaction(async (tx) => {
    if (repacked.more) await markGcNeeded(tx);
    else if (asked !== null) await tx.sql.write("gcAnswered", asked);

    await tx.sql.write("forgetWholeBases");
  }));

  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable: reachable ?? "not counted", deleted, repacked: repacked.packs, ms });

  return { reachable, deleted, repacked: repacked.packs, ms };
}
