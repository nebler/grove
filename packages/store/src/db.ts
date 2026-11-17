// A request's view of its repository's database: the SQL handle and the request's meter, made at
// the door and passed down in their place. Its methods are the only way below the door to get
// rows: each read of stored objects, deltas or refs is sized first and charged before it is read,
// and the lookups by key return no bodies. Writes return nothing. So no caller can read without
// charging: there is nothing else to call.
//
// One query of a batch of ids (`sizes`) brings each object's sizes, and the bodies asked for that
// are small (INLINE_BYTES: READ_BATCH of them make RUN_BYTES); the rest are read RUN_BYTES a query
// (`objects`). No level of a walk is read whole.
import type { ObjectType } from "./format/objects.js";
import type { StoredDelta, StoredObject } from "./format/pack.js";
import { parseCommit } from "./format/objects.js";
import { decompress } from "./format/zlib.js";
import type { Meter } from "./meter.js";
import { READ_BATCH, type Sql, type SqlValue, chunks, inBatches, marks } from "./sql.js";
import { type DeltaRow, type ObjectRow, storedDelta, storedObject } from "./storage.js";

export interface GitObject {
  type: ObjectType;
  data: Buffer;
}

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

// A body small enough to come with its size: most commits and trees are, so a walk of them takes
// one query a batch.
const INLINE_BYTES = Math.floor(RUN_BYTES / READ_BATCH);

/** Whose bodies `sizes` reads along: commits, trees and tags, or only those in quarantine. */
export type Bodies = "none" | "nonblob" | "quarantined";

const WANTED: Record<Bodies, string> = { none: "0", nonblob: "o.type <> 'blob'", quarantined: "o.type <> 'blob' AND q.oid IS NOT NULL" };

/** `quarantine`: say which are in quarantine (a join only the connectivity walk needs). */
interface SizeOptions {
  types?: ObjectType[];
  bodies?: Bodies;
  quarantine?: boolean;
}

const PUBLISHED = " AND oid NOT IN (SELECT oid FROM quarantine)";

/** What an id an index walk returns is charged: about its row. */
const ID_BYTES = 100;

/** Refs a query reads. */
const REF_PAGE = 2000;

/** What reading an object costs: what it inflates to, or as stored when it isn't inflated. */
const cost = (o: { stored: number; size: number }, inflates = true) => (inflates ? Math.max(o.stored, o.size) : o.stored);

export class Db {
  readonly #sql: Sql;
  readonly meter: Meter;

  constructor(sql: Sql, meter: Meter) {
    this.#sql = sql;
    this.meter = meter;
  }

  /** `fn` in one transaction (sql.ts), charged to the same meter. */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.#sql.transaction((tx) => fn(new Tx(tx, this.meter)));
  }

  /** A statement whose rows nobody reads: a write. */
  async run(query: string, ...params: SqlValue[]): Promise<void> {
    await this.#sql.execute(query, ...params);
  }

  /** One object; only one out of quarantine (one a ref has reached) if `published`. Its body comes only if it fits the meter. */
  async object(oid: string, published = false): Promise<GitObject | null> {
    const [r] = await this.#sql.execute<{ type: ObjectType; size: number; stored: number; zh: string | null }>(
      `SELECT type, size, length(z) AS stored, CASE WHEN max(length(z), size) <= ? THEN hex(z) END AS zh FROM objects
       WHERE oid = ?${published ? PUBLISHED : ""}`, this.meter.left("bytes"), oid);

    if (!r) return null;

    this.meter.charge("bytes", cost(r));

    return { type: r.type, data: decompress(Buffer.from(r.zh ?? "", "hex"), r.size) };
  }

  /**
   * Each of `oids` (at most READ_BATCH) that is stored, of `types` if given, with its sizes, and
   * the small bodies `bodies` asks for, charged as they come. A body is asked for only if
   * READ_BATCH of its size fit the meter, so a query never brings more.
   */
  async sizes(oids: string[], opts: SizeOptions = {}): Promise<Sized[]> {
    const only = opts.types ? ` AND o.type IN (${opts.types.map((t) => `'${t}'`).join(",")})` : "";
    const joined = opts.quarantine === true || opts.bodies === "quarantined";
    const fits = Math.floor(this.meter.left("bytes") / READ_BATCH);

    const rows = await this.#sql.execute<{ oid: string; type: ObjectType; size: number; stored: number; q: number; zh: string | null }>(
      `SELECT o.oid, o.type, o.size, length(o.z) AS stored, ${joined ? "q.oid IS NOT NULL" : "0"} AS q,
         CASE WHEN ${WANTED[opts.bodies ?? "none"]} AND length(o.z) <= ${INLINE_BYTES} AND max(length(o.z), o.size) <= ? THEN hex(o.z) END AS zh
       FROM objects o${joined ? " LEFT JOIN quarantine q ON q.oid = o.oid" : ""} WHERE o.oid IN (${marks(oids.length)})${only}`, fits, ...oids);

    return rows.map((r) => {
      const s: Sized = { oid: r.oid, type: r.type, size: r.size, stored: r.stored, quarantined: Boolean(r.q) };

      if (r.zh !== null) {
        this.meter.charge("bytes", cost(s));
        s.z = Buffer.from(r.zh, "hex");
      }

      return s;
    });
  }

  /**
   * The objects `items` name: the ones read already as they are, the rest a run of RUN_BYTES a
   * query, each run charged before it is read (as stored if it isn't `inflates`: a pack sends
   * them so); one gone meanwhile is left out.
   */
  async* objects(items: (Sized | { oid: string; stored: number; size: number })[], inflates = true): AsyncGenerator<StoredObject> {
    for (const i of items) if ("z" in i && i.z) yield { oid: i.oid, type: i.type, size: i.size, z: i.z };

    for (const run of runs(items.filter((i) => !("z" in i && i.z)), (i) => i.stored)) {
      for (const i of run) this.meter.charge("bytes", cost(i, inflates));

      const rows = await this.#sql.execute<ObjectRow>(`SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${marks(run.length)})`, ...run.map((i) => i.oid));
      const byOid = new Map(rows.map((r) => [r.oid, r]));

      for (const { oid } of run) {
        const r = byOid.get(oid);

        if (r) yield storedObject(r);
      }
    }
  }

  /** The commits, trees and tags of `oids` that are stored (of `types`, if given), READ_BATCH ids a query. */
  async* eachObject(oids: string[], types?: ObjectType[]): AsyncGenerator<StoredObject> {
    for (const part of chunks(oids, READ_BATCH)) {
      const sized = (await this.sizes(part, types ? { types, bodies: "nonblob" } : { bodies: "nonblob" })).filter((s) => s.type !== "blob");

      yield* this.objects(sized);
    }
  }

  /** The stored deltas of `items`: a run its caller sized by their stored sizes, charged before it is read. */
  async deltas(items: { oid: string; stored: number }[]): Promise<Map<string, StoredDelta>> {
    const out = new Map<string, StoredDelta>();

    for (const i of items) this.meter.charge("bytes", i.stored);

    await inBatches(items.map((i) => i.oid), async (part) => {
      const rows = await this.#sql.execute<DeltaRow>(`SELECT oid, base, size, hex(z) AS zh FROM deltas WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) out.set(r.oid, storedDelta(r));
    });

    return out;
  }

  /** The refs under `prefix`, a page at a time in name order, each charged as it is read: a page asks for at most one past what is left. */
  async* refPages(prefix = "refs/"): AsyncGenerator<{ name: string; oid: string }[]> {
    const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);

    for (let after = prefix, n = REF_PAGE; n === REF_PAGE;) {
      const rows = await this.#sql.execute<{ name: string; oid: string }>(
        "SELECT name, oid FROM refs WHERE name > ? AND name < ? ORDER BY name LIMIT ?", after, end, Math.min(REF_PAGE, this.meter.left("items") + 1));

      this.meter.charge("items", rows.length);

      if (rows.length) yield rows;

      n = rows.length;
      after = rows.at(-1)?.name ?? after;
    }
  }

  async refs(): Promise<Map<string, string>> {
    const refs = new Map<string, string>();

    for await (const page of this.refPages()) for (const r of page) refs.set(r.name, r.oid);

    return refs;
  }

  // Lookups by key: one short row, or the ids and sizes of ids the caller holds. No body.

  async ref(name: string): Promise<string | null> {
    const [r] = await this.#sql.execute<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", name);

    return r?.oid ?? null;
  }

  /** A ref named one of `names`, or one under `dir` (names under `x/` sort between `x/` and `x0`). */
  async refAt(names: string[], dir: string): Promise<string | null> {
    const [r] = await this.#sql.execute<{ name: string }>(
      `SELECT name FROM refs WHERE name IN (${marks(names.length)}) OR (name > ? AND name < ?) LIMIT 1`, ...names, `${dir}/`, `${dir}0`);

    return r?.name ?? null;
  }

  /** A stored object's type; only one out of quarantine if `published`. */
  async typeOf(oid: string, published: boolean): Promise<ObjectType | null> {
    const [r] = await this.#sql.execute<{ type: ObjectType }>(`SELECT type FROM objects WHERE oid = ?${published ? PUBLISHED : ""}`, oid);

    return r?.type ?? null;
  }

  async sizeOf(oid: string): Promise<number | null> {
    const [r] = await this.#sql.execute<{ size: number }>("SELECT size FROM objects WHERE oid = ?", oid);

    return r?.size ?? null;
  }

  /** Which of `oids` are stored out of quarantine (of `type`, if given). */
  async published(oids: string[], type?: ObjectType): Promise<Set<string>> {
    const out = new Set<string>();

    await inBatches(oids, async (part) => {
      const rows = await this.#sql.execute<{ oid: string }>(
        `SELECT oid FROM objects WHERE oid IN (${marks(part.length)})${type ? ` AND type = '${type}'` : ""}${PUBLISHED}`, ...part);

      for (const r of rows) out.add(r.oid);
    });

    return out;
  }

  /** What each of `oids` takes stored (compressed) in `table`, and inflated. */
  async storedSizes(table: "objects" | "deltas", oids: string[]): Promise<Map<string, { stored: number; size: number }>> {
    const out = new Map<string, { stored: number; size: number }>();

    await inBatches(oids, async (part) => {
      const rows = await this.#sql.execute<{ oid: string; n: number; size: number }>(`SELECT oid, length(z) AS n, size FROM ${table} WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) out.set(r.oid, { stored: r.n, size: r.size });
    });

    return out;
  }

  /** The bases of the stored deltas of `oids`. */
  async deltaBases(oids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();

    await inBatches(oids, async (part) => {
      const rows = await this.#sql.execute<{ oid: string; base: string }>(`SELECT oid, base FROM deltas WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) out.set(r.oid, r.base);
    });

    return out;
  }

  /**
   * The commits `oids` reach, them included, through the parents index: one query for a whole
   * history. Each id is charged as ID_BYTES before the next one past what is left is read.
   * Non-commits among `oids` come back as they are.
   */
  async ancestors(oids: string[]): Promise<string[]> {
    const most = Math.floor(this.meter.left("bytes") / ID_BYTES) + 1;

    const rows = await this.#sql.execute<{ oid: string }>(
      `WITH RECURSIVE walk(oid) AS (SELECT value FROM json_each(?) UNION SELECT p.parent FROM parents p JOIN walk w ON p.oid = w.oid LIMIT ?)
       SELECT oid FROM walk WHERE oid <> ''`, JSON.stringify(oids), most);

    this.meter.charge("bytes", rows.length * ID_BYTES);

    return rows.map((r) => r.oid);
  }

  /**
   * Whether the parents index lacks the last commit (by id): a repository stored before the
   * index, or one whose filling (migrate, in id order) stopped.
   */
  async unindexed(): Promise<boolean> {
    const rows = await this.#sql.execute(`SELECT 1 FROM (SELECT oid FROM objects WHERE type = 'commit' ORDER BY oid DESC LIMIT 1) c
      WHERE NOT EXISTS (SELECT 1 FROM parents p WHERE p.oid = c.oid)`);

    return rows.length > 0;
  }

  /** The commits after `after` by id, READ_BATCH of them, charged as they come. */
  async commitsAfter(after: string): Promise<StoredObject[]> {
    const rows = await this.#sql.execute<ObjectRow>(
      `SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid > ? AND type = 'commit' ORDER BY oid LIMIT ${READ_BATCH}`, after);

    return rows.map((r) => {
      const o = storedObject(r);

      this.meter.charge("bytes", cost({ stored: o.z.length, size: o.size }));

      return o;
    });
  }

  /** The verdicts kept on `oids` as special files, by `${oid} ${kind}` (connected.ts). */
  async verdicts(oids: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();

    await inBatches(oids, async (part) => {
      const rows = await this.#sql.execute<{ oid: string; kind: string; problem: string | null }>(
        `SELECT oid, kind, problem FROM special WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) out.set(`${r.oid} ${r.kind}`, r.problem);
    });

    return out;
  }

  async meta(k: string): Promise<string | null> {
    const [r] = await this.#sql.execute<{ v: string }>("SELECT v FROM meta WHERE k = ?", k);

    return r?.v ?? null;
  }
}

/**
 * Indexes each commit's parents, for walks of history in one query (`ancestors`). A root commit's
 * one row names '', so every commit has a row. Only ever a hint: a walk reads each commit it
 * sends, and follows the parents the commit names.
 */
export async function putParents(d: Db, commits: StoredObject[]): Promise<void> {
  const links = commits.flatMap((o) => {
    const ps = parseCommit(decompress(o.z, o.size)).parents;

    return (ps.length ? ps : [""]).map((p) => [o.oid, p]);
  });

  for (const rows of chunks(links, 2 * INSERT_ROWS)) {
    await d.run(`INSERT OR IGNORE INTO parents (oid, parent) VALUES ${rows.map(() => "(?, ?)").join(",")}`, ...rows.flat());
  }
}

/** A row of `objects`, and the delta it came as in a pushed pack, if it did. */
export interface NewObject {
  o: StoredObject;
  delta?: StoredDelta | undefined;
}

// Rows one INSERT names: 4 bound values each, under SQLite's oldest limit of 999.
const INSERT_ROWS = 200;

/**
 * A Db inside a transaction: the only one that can store objects, so an object and its
 * quarantine row always land together or not at all.
 */
export class Tx extends Db {
  /**
   * Stores `rows`, each new object in quarantine (connected.ts) first, a few statements per
   * INSERT_ROWS rather than one per row. An object stored already keeps its place in or out of
   * quarantine, as does its delta.
   */
  async putObjects(rows: NewObject[]): Promise<void> {
    for (const part of chunks(rows, INSERT_ROWS)) {
      const oids = part.map((r) => r.o.oid);

      await this.run(`INSERT OR IGNORE INTO quarantine (oid) SELECT column1 FROM (VALUES ${oids.map(() => "(?)").join(",")})
        WHERE column1 NOT IN (SELECT oid FROM objects)`, ...oids);
      await this.run(`INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES ${part.map(() => "(?, ?, ?, ?)").join(",")}`,
        ...part.flatMap(({ o }) => [o.oid, o.type, o.size, o.z]));

      await putParents(this, part.flatMap(({ o }) => (o.type === "commit" ? [o] : [])));

      const deltas = part.flatMap(({ o, delta }) => (delta ? [[o.oid, delta.base, delta.size, delta.z]] : []));

      if (deltas.length) await this.run(`INSERT OR IGNORE INTO deltas (oid, base, size, z) VALUES ${deltas.map(() => "(?, ?, ?, ?)").join(",")}`, ...deltas.flat());
    }
  }
}
