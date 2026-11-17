// Reading stored objects with what one query returns bounded: a query of a batch of ids
// (`sizesOf`) gives each object's sizes, and the bodies asked for that are small (INLINE_BYTES:
// READ_BATCH of them make RUN_BYTES); the rest are read RUN_BYTES a query (`readObjects`). No
// level of a walk is read whole, and the budget is charged from the sizes before a body is read:
// what it takes stored, and what it inflates to. So an object read here is paid for.
import type { Budget } from "./budget.js";
import type { ObjectType } from "./format/objects.js";
import type { StoredDelta, StoredObject } from "./format/pack.js";
import { READ_BATCH, type Sql, chunks, inBatches, marks } from "./sql.js";
import { type DeltaRow, type ObjectRow, storedDelta, storedObject } from "./storage.js";

/** A stored object's sizes, and its body if the query that sized it read that too. */
export interface Sized {
  oid: string;
  type: ObjectType;
  /** Inflated. */
  size: number;
  /** Compressed, as stored. */
  stored: number;
  quarantined: boolean;
  z?: Buffer;
}

/** What one query returns of objects' stored bytes: a run, or one object larger than this. */
export const RUN_BYTES = 8 << 20;

/** `items` in order, in runs of at most `max` bytes by `bytes`, or one alone when it is larger. */
export function* runs<T>(items: Iterable<T>, bytes: (t: T) => number, max = RUN_BYTES): Generator<T[]> {
  let run: T[] = [];
  let n = 0;

  for (const t of items) {
    if (run.length && n + bytes(t) > max) {
      yield run;
      run = [];
      n = 0;
    }

    run.push(t);
    n += bytes(t);
  }

  if (run.length) yield run;
}

// A body small enough to come with its size: a batch of them is at most RUN_BYTES, and most
// commits and trees are this small, so a walk of them takes one query a batch.
const INLINE_BYTES = Math.floor(RUN_BYTES / READ_BATCH);

/** Whose bodies `sizesOf` reads along: commits, trees and tags, or only those in quarantine. */
export type Bodies = "none" | "nonblob" | "quarantined";

const WANTED: Record<Bodies, string> = { none: "0", nonblob: "o.type <> 'blob'", quarantined: "o.type <> 'blob' AND q.oid IS NOT NULL" };

/** Options of `sizesOf`. `quarantine`: say which are in quarantine (a join only the connectivity walk needs). */
interface SizeOptions {
  types?: ObjectType[];
  bodies?: Bodies;
  quarantine?: boolean;
}

/**
 * Each of `oids` (at most READ_BATCH) that is stored, of `types` if given, with its sizes, and
 * the small bodies `bodies` asks for, charged as they come. A body is asked for only if
 * READ_BATCH of its size fit what is left of the budget, so a query never brings more.
 */
export async function sizesOf(d: Sql, oids: string[], budget: Budget, opts: SizeOptions = {}): Promise<Sized[]> {
  const only = opts.types ? ` AND o.type IN (${opts.types.map((t) => `'${t}'`).join(",")})` : "";
  const want = WANTED[opts.bodies ?? "none"];
  const joined = opts.quarantine === true || opts.bodies === "quarantined";
  const fits = Math.floor(Math.min(budget.left("inflate"), budget.left("read")) / READ_BATCH);

  const rows = await d.execute<{ oid: string; type: ObjectType; size: number; stored: number; q: number; zh: string | null }>(
    `SELECT o.oid, o.type, o.size, length(o.z) AS stored, ${joined ? "q.oid IS NOT NULL" : "0"} AS q,
       CASE WHEN ${want} AND length(o.z) <= ${INLINE_BYTES} AND o.size <= ? AND length(o.z) <= ? THEN hex(o.z) END AS zh
     FROM objects o${joined ? " LEFT JOIN quarantine q ON q.oid = o.oid" : ""} WHERE o.oid IN (${marks(oids.length)})${only}`, fits, fits, ...oids);

  return rows.map((r) => {
    const s: Sized = { oid: r.oid, type: r.type, size: r.size, stored: r.stored, quarantined: Boolean(r.q) };

    if (r.zh !== null) {
      budget.charge("read", r.stored);
      budget.charge("inflate", r.size);
      s.z = Buffer.from(r.zh, "hex");
    }

    return s;
  });
}

/**
 * The objects `items` name: the ones read already as they are, the rest a run of RUN_BYTES a
 * query, each run charged before it is read (its stored bytes, and what they inflate to unless
 * `inflates` is false: a pack sends them as stored); one gone meanwhile is left out.
 */
export async function* readObjects(d: Sql, items: (Sized | { oid: string; stored: number; size: number })[], budget: Budget, inflates = true): AsyncGenerator<StoredObject> {
  for (const i of items) if ("z" in i && i.z) yield { oid: i.oid, type: i.type, size: i.size, z: i.z };

  for (const run of runs(items.filter((i) => !("z" in i && i.z)), (i) => i.stored)) {
    for (const i of run) {
      budget.charge("read", i.stored);

      if (inflates) budget.charge("inflate", i.size);
    }

    const rows = await d.execute<ObjectRow>(`SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${marks(run.length)})`, ...run.map((i) => i.oid));
    const byOid = new Map(rows.map((r) => [r.oid, r]));

    for (const { oid } of run) {
      const r = byOid.get(oid);

      if (r) yield storedObject(r);
    }
  }
}

/** The commits, trees and tags of `oids` that are stored (of `types`, if given), READ_BATCH ids a query. */
export async function* eachObject(d: Sql, oids: string[], budget: Budget, types?: ObjectType[]): AsyncGenerator<StoredObject> {
  for (const part of chunks(oids, READ_BATCH)) {
    const sized = (await sizesOf(d, part, budget, types ? { types, bodies: "nonblob" } : { bodies: "nonblob" })).filter((s) => s.type !== "blob");

    yield* readObjects(d, sized, budget);
  }
}

/** What each of `oids` takes stored (compressed) in `table`, and inflated, without reading it. */
export async function storedSizes(d: Sql, table: "objects" | "deltas", oids: string[]): Promise<Map<string, { stored: number; size: number }>> {
  const out = new Map<string, { stored: number; size: number }>();

  await inBatches(oids, async (part) => {
    const rows = await d.execute<{ oid: string; n: number; size: number }>(`SELECT oid, length(z) AS n, size FROM ${table} WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, { stored: r.n, size: r.size });
  });

  return out;
}

/** The bases of the stored deltas of `oids`. */
export async function deltaBases(d: Sql, oids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();

  await inBatches(oids, async (part) => {
    const rows = await d.execute<{ oid: string; base: string }>(`SELECT oid, base FROM deltas WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, r.base);
  });

  return out;
}

/** The stored deltas of `items`: a run its caller sized and cut by their stored sizes, charged before it is read. */
export async function getDeltas(d: Sql, items: { oid: string; stored: number }[], budget: Budget): Promise<Map<string, StoredDelta>> {
  const out = new Map<string, StoredDelta>();

  for (const i of items) budget.charge("read", i.stored);

  await inBatches(items.map((i) => i.oid), async (part) => {
    const rows = await d.execute<DeltaRow>(`SELECT oid, base, size, hex(z) AS zh FROM deltas WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, storedDelta(r));
  });

  return out;
}
