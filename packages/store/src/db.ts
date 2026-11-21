// A request's view of its repository's database: the SQL handle and the request's meter, made at
// the door (repository.ts) and passed down in their place. Below the door these methods are the
// only way to read rows, and no read returns bytes the meter has no room for: a method charges
// before the query that returns the bytes, or, where one query sizes and reads (`#one`, a small
// body inline), the query returns a body only if it fits what the meter has left and the method
// charges it then. So no caller can read without charging: there is nothing else to call.
//
// A walk reads objects a batch of ids at a time (READ_BATCH_IDS): one `lookUp` query gives each
// object's sizes, and the body too when it is small (INLINE_OBJECT_BYTES), which most commits and trees
// are; a fetch reads what it sends the same way (`lookUpToSend`). Larger bodies are read RUN_BYTES
// a query (`objects`, `objectsToSend`, `deltas`). No query returns more than about RUN_BYTES of bodies.
import { TAG_COMPRESSED_PREFIX_BYTES, TAG_INFLATED_HEADER_BYTES, DELTA_BASE_BATCH_IDS, INLINE_OBJECT_BYTES, OBJECT_INSERT_ROWS, READ_BATCH_IDS, REF_PAGE_ROWS, RUN_BYTES } from "./limits.js";
import { tagTarget } from "./format/addon.js";
import type { ObjectType } from "./format/objects.js";
import type { PackEntry, StoredDelta, StoredObject } from "./format/pack.js";
import { decompress } from "./format/zlib.js";
import type { Meter } from "./meter.js";
import { type Sql, type SqlValue, chunks, marks } from "./sql.js";
import { type DeltaRow, type ObjectRow, storedDelta, storedObject } from "./storage.js";

export interface GitObject {
  type: ObjectType;
  data: Buffer;
}

/** A stored object's sizes, and its body if the query that sized it brought that too. */
export interface Sized {
  oid: string;
  type: ObjectType;
  /** Inflated. */
  size: number;
  /** Compressed, as stored. */
  stored: number;
  /** Only `lookUpForCheck` says; false from the others. */
  quarantined: boolean;
  z?: Buffer;
}


/** `items` in order, in runs of at most RUN_BYTES by `bytes`, or one alone when it is larger. */
export function* runs<T>(items: Iterable<T>, bytes: (t: T) => number): Generator<T[]> {
  let run: T[] = [];
  let n = 0;

  for (const t of items) {
    if (run.length && n + bytes(t) > RUN_BYTES) {
      yield run;
      run = [];
      n = 0;
    }

    run.push(t);
    n += bytes(t);
  }

  if (run.length) yield run;
}

// A body this small comes with its sizes: READ_BATCH_IDS of them make RUN_BYTES.

// Each lookUp query brings a small body only if it fits what is left of the meter (the `?`
// before the ids), so READ_BATCH_IDS of them can never bring more than the meter allows.
const LOOK_UP = `SELECT oid, type, size, length(z) AS stored, 0 AS q,
  CASE WHEN type <> 'blob' AND length(z) <= ${INLINE_OBJECT_BYTES} AND max(length(z), size) <= ? THEN hex(z) END AS zh FROM objects`;

const LOOK_UP_FOR_CHECK = `SELECT o.oid, o.type, o.size, length(o.z) AS stored, q.oid IS NOT NULL AS q,
  CASE WHEN o.type <> 'blob' AND q.oid IS NOT NULL AND length(o.z) <= ${INLINE_OBJECT_BYTES} AND max(length(o.z), o.size) <= ? THEN hex(o.z) END AS zh
  FROM objects o LEFT JOIN quarantine q ON q.oid = o.oid`;

type SizedRow = { oid: string; type: ObjectType; size: number; stored: number; q: number; zh: string | null };

/** Ids one query of the deltas' bases names, as one JSON parameter; `walk::Plan` asks as many at a time. */

// What an id read from the parents index is charged: about its row.
const ID_BYTES = 100;

/** Approximate cost of indexing a commit and parent id. */

// Refs one query reads.

// Reading an object costs what it inflates to, or what it takes stored if that is more.
const inflatedCost = (o: { stored: number; size: number }) => Math.max(o.stored, o.size);

type TagPrefixRow = { oid: string; size: number; stored: number; zh: string | null };

function tagPrefixReadCost({ size, stored }: TagPrefixRow): number {
  const wholeTag = size <= TAG_COMPRESSED_PREFIX_BYTES && stored <= TAG_COMPRESSED_PREFIX_BYTES;
  const inspectedBytes = wholeTag ? size : Math.min(size, TAG_INFLATED_HEADER_BYTES);

  return Math.max(Math.min(stored, TAG_COMPRESSED_PREFIX_BYTES), inspectedBytes);
}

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

  /** A stored object, in quarantine or not; its body comes only if it fits the meter. */
  async object(oid: string): Promise<GitObject | null> {
    return this.#one("SELECT type, size, length(z) AS stored, CASE WHEN max(length(z), size) <= ? THEN hex(z) END AS zh FROM objects WHERE oid = ?", oid);
  }

  /** An object out of quarantine: one a ref has reached. */
  async publishedObject(oid: string): Promise<GitObject | null> {
    return this.#one(`SELECT type, size, length(z) AS stored, CASE WHEN max(length(z), size) <= ? THEN hex(z) END AS zh FROM objects
      WHERE oid = ? AND oid NOT IN (SELECT oid FROM quarantine)`, oid);
  }

  /** Direct targets of published tags. Absent keys are not published tags. */
  async publishedTagTargets(oids: string[]): Promise<Map<string, string | null>> {
    const tags = await this.#publishedTagPrefixes(oids);

    for (const tag of tags) this.meter.charge("bytes", tagPrefixReadCost(tag));

    const deferredIds = tags.flatMap(({ oid, zh }) => zh === null ? [oid] : []);
    const deferredPrefixes = await this.#readTagPrefixes(deferredIds);
    const targets = new Map<string, string | null>();
    const needWholeTag: TagPrefixRow[] = [];

    for (const tag of tags) {
      const prefix = tag.zh ?? deferredPrefixes.get(tag.oid);

      if (prefix === undefined) {
        targets.set(tag.oid, null);
        continue;
      }

      const truncated = tag.stored > TAG_COMPRESSED_PREFIX_BYTES;
      const target = tagTarget(Buffer.from(prefix, "hex"), truncated);

      targets.set(tag.oid, target === "more" ? null : target);

      if (target === "more") needWholeTag.push(tag);
    }

    for await (const tag of this.#objects(needWholeTag, (item) => item.stored)) {
      const target = tagTarget(tag.z, false);

      if (target === "more") throw new Error(`${tag.oid}: the core asked for more of a whole stream`);

      targets.set(tag.oid, target);
    }

    return targets;
  }

  #publishedTagPrefixes(oids: string[]): Promise<TagPrefixRow[]> {
    const prefixesFit = this.meter.left("bytes") >= TAG_COMPRESSED_PREFIX_BYTES * oids.length;

    return this.#sql.execute<TagPrefixRow>(`SELECT oid, size, length(z) AS stored,
      CASE WHEN ? THEN hex(substr(z, 1, ?)) END AS zh FROM objects
      WHERE oid IN (${marks(oids.length)}) AND type = 'tag' AND oid NOT IN (SELECT oid FROM quarantine)`,
    Number(prefixesFit), TAG_COMPRESSED_PREFIX_BYTES, ...oids);
  }

  async #readTagPrefixes(oids: string[]): Promise<Map<string, string>> {
    if (oids.length === 0) return new Map();

    const rows = await this.#sql.execute<{ oid: string; zh: string }>(`SELECT oid, hex(substr(z, 1, ?)) AS zh
      FROM objects WHERE oid IN (${marks(oids.length)})`, TAG_COMPRESSED_PREFIX_BYTES, ...oids);

    return new Map(rows.map(({ oid, zh }) => [oid, zh]));
  }

  async #one(query: string, oid: string): Promise<GitObject | null> {
    const [r] = await this.#sql.execute<{ type: ObjectType; size: number; stored: number; zh: string | null }>(query, this.meter.left("bytes"), oid);

    if (!r) return null;

    // Over the meter the query brought no body, and this throws before one is read.
    this.meter.charge("bytes", inflatedCost(r));

    return { type: r.type, data: decompress(Buffer.from(r.zh ?? "", "hex"), r.size) };
  }

  /** The stored objects among `oids` (at most READ_BATCH_IDS), each with its sizes and, for a small commit, tree or tag, its body. */
  lookUp(oids: string[]): Promise<Sized[]> {
    return this.#sized(`${LOOK_UP} WHERE oid IN (${marks(oids.length)})`, this.#fits(), ...oids);
  }

  /** As `lookUp`, only those of `type`. */
  lookUpOfType(oids: string[], type: ObjectType): Promise<Sized[]> {
    return this.#sized(`${LOOK_UP} WHERE oid IN (${marks(oids.length)}) AND type = ?`, this.#fits(), ...oids, type);
  }

  /** The commits and tags among `oids` (at most READ_BATCH_IDS), with their sizes and no body: negotiation charges `reach` first. */
  lookUpCommitsAndTags(oids: string[]): Promise<Sized[]> {
    return this.#sized(`SELECT oid, type, size, length(z) AS stored, 0 AS q, NULL AS zh FROM objects
      WHERE oid IN (${marks(oids.length)}) AND type IN ('commit', 'tag')`, ...oids);
  }

  /** As `lookUp`, saying which are in quarantine; only those bring their bodies (the graph check reads no other). */
  lookUpForCheck(oids: string[]): Promise<Sized[]> {
    return this.#sized(`${LOOK_UP_FOR_CHECK} WHERE o.oid IN (${marks(oids.length)})`, this.#fits(), ...oids);
  }

  // The most one body a lookUp brings may cost: READ_BATCH_IDS of them fit the meter.
  #fits(): number {
    return Math.floor(this.meter.left("bytes") / READ_BATCH_IDS);
  }

  async #sized(query: string, ...params: SqlValue[]): Promise<Sized[]> {
    const rows = await this.#sql.execute<SizedRow>(query, ...params);

    return rows.map((r) => {
      const s: Sized = { oid: r.oid, type: r.type, size: r.size, stored: r.stored, quarantined: Boolean(r.q) };

      if (r.zh !== null) {
        this.meter.charge("bytes", inflatedCost(s));
        s.z = Buffer.from(r.zh, "hex");
      }

      return s;
    });
  }

  /**
   * The objects `items` name, to inflate: those whose body came with their sizes as they are, the
   * rest RUN_BYTES a query, each run charged before it is read. One gone meanwhile is left out.
   */
  objects(items: Sized[]): AsyncGenerator<StoredObject> {
    return this.#objects(items, inflatedCost);
  }

  /**
   * What a fetch sends of `oids` (at most READ_BATCH_IDS), from `objects` or from `deltas`, in one
   * query: the entries whose stored bytes are small (and fit the meter, as `lookUp`'s) come with
   * them, charged as stored; the rest come as their sizes, for `objectsToSend` and `deltas` to read
   * a run at a time.
   */
  async lookUpToSend(table: "objects" | "deltas", oids: string[]): Promise<{ ready: PackEntry[]; later: { oid: string; stored: number; size: number }[] }> {
    const ready: PackEntry[] = [];
    const later: { oid: string; stored: number; size: number }[] = [];

    if (!oids.length) return { ready, later };

    const kind = table === "objects" ? "type, NULL AS base" : "NULL AS type, base";

    const rows = await this.#sql.execute<{ oid: string; type: ObjectType | null; base: string | null; size: number; stored: number; zh: string | null }>(
      `SELECT oid, ${kind}, size, length(z) AS stored, CASE WHEN length(z) <= ? THEN hex(z) END AS zh FROM ${table} WHERE oid IN (${marks(oids.length)})`,
      Math.min(INLINE_OBJECT_BYTES, this.#fits()), ...oids);

    for (const { oid, type, base, size, stored, zh } of rows) {
      if (zh === null) {
        later.push({ oid, stored, size });
        continue;
      }

      this.meter.charge("bytes", stored);

      const z = Buffer.from(zh, "hex");

      ready.push(type === null ? { oid, base: base ?? "", size, z } : { oid, type, size, z });
    }

    return { ready, later };
  }

  /** The objects `items` name, charged as stored: a pack sends them without inflating them. */
  objectsToSend(items: { oid: string; stored: number; size: number }[]): AsyncGenerator<StoredObject> {
    return this.#objects(items, (i) => i.stored);
  }

  async* #objects(items: (Sized | { oid: string; stored: number; size: number })[], cost: (i: { stored: number; size: number }) => number): AsyncGenerator<StoredObject> {
    for (const i of items) if ("z" in i && i.z) yield { oid: i.oid, type: i.type, size: i.size, z: i.z };

    for (const run of runs(items.filter((i) => !("z" in i && i.z)), (i) => i.stored)) {
      for (const i of run) this.meter.charge("bytes", cost(i));

      const rows = await this.#sql.execute<ObjectRow>(`SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${marks(run.length)})`, ...run.map((i) => i.oid));
      const byOid = new Map(rows.map((r) => [r.oid, r]));

      for (const { oid } of run) {
        const r = byOid.get(oid);

        if (r) yield storedObject(r);
      }
    }
  }

  /** The stored deltas of `items`, a run its caller sized by their stored sizes, charged before it is read. */
  async deltas(items: { oid: string; stored: number }[]): Promise<Map<string, StoredDelta>> {
    const out = new Map<string, StoredDelta>();

    for (const i of items) this.meter.charge("bytes", i.stored);

    for (const part of chunks(items.map((i) => i.oid), READ_BATCH_IDS)) {
      const rows = await this.#sql.execute<DeltaRow>(`SELECT oid, base, size, hex(z) AS zh FROM deltas WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) out.set(r.oid, storedDelta(r));
    }

    return out;
  }

  /**
   * The refs under `prefix`, a page at a time in name order, each charged as an item as it is
   * read. A page asks for at most one more than the meter has left, so a request past its
   * allowance fails after reading one ref too many, not a page.
   */
  async* refPages(prefix = "refs/"): AsyncGenerator<{ name: string; oid: string }[]> {
    // The first name after every name under `prefix`: its last character, plus one.
    const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    let after = prefix;

    for (;;) {
      const rows = await this.#sql.execute<{ name: string; oid: string }>(
        "SELECT name, oid FROM refs WHERE name > ? AND name < ? ORDER BY name LIMIT ?", after, end, Math.min(REF_PAGE_ROWS, this.meter.left("items") + 1));

      this.meter.charge("items", rows.length);

      if (rows.length) yield rows;

      if (rows.length < REF_PAGE_ROWS) return;

      after = rows.at(-1)?.name ?? after;
    }
  }

  async refs(): Promise<Map<string, string>> {
    const refs = new Map<string, string>();

    for await (const page of this.refPages()) for (const r of page) refs.set(r.name, r.oid);

    return refs;
  }

  // Lookups by key: a short row, or the ids and sizes of ids the caller holds. No body.

  async ref(name: string): Promise<string | null> {
    const [r] = await this.#sql.execute<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", name);

    return r?.oid ?? null;
  }

  /**
   * A ref that a new ref `name` would clash with, since git keeps refs as files: one at a directory
   * of `name` (`dirs`), or one under `name` itself. Names under `x/` sort between `x/` and `x0`,
   * as '0' is the byte after '/', so both are lookups in the primary key. The directories go as
   * one parameter: a name of MAX_REF_NAME_BYTES bytes has some 2,000 of them.
   */
  async clashingRef(dirs: string[], name: string): Promise<string | null> {
    const [r] = await this.#sql.execute<{ name: string }>(
      "SELECT name FROM refs WHERE name IN (SELECT value FROM json_each(?)) OR (name > ? AND name < ?) LIMIT 1", JSON.stringify(dirs), `${name}/`, `${name}0`);

    return r?.name ?? null;
  }

  /** The type of an object out of quarantine. */
  async publishedType(oid: string): Promise<ObjectType | null> {
    const [r] = await this.#sql.execute<{ type: ObjectType }>("SELECT type FROM objects WHERE oid = ? AND oid NOT IN (SELECT oid FROM quarantine)", oid);

    return r?.type ?? null;
  }

  async sizeOf(oid: string): Promise<number | null> {
    const [r] = await this.#sql.execute<{ size: number }>("SELECT size FROM objects WHERE oid = ?", oid);

    return r?.size ?? null;
  }

  /** Which of `oids` are stored out of quarantine. */
  published(oids: string[]): Promise<Set<string>> {
    return this.#ids("SELECT oid FROM objects WHERE oid IN (%) AND oid NOT IN (SELECT oid FROM quarantine)", oids);
  }

  /** Which of `oids` are commits stored out of quarantine. */
  publishedCommits(oids: string[]): Promise<Set<string>> {
    return this.#ids("SELECT oid FROM objects WHERE oid IN (%) AND type = 'commit' AND oid NOT IN (SELECT oid FROM quarantine)", oids);
  }

  // `query` with its `%` as an IN list, READ_BATCH_IDS ids at a time.
  async #ids(query: string, oids: string[]): Promise<Set<string>> {
    const out = new Set<string>();

    for (const part of chunks(oids, READ_BATCH_IDS)) {
      for (const r of await this.#sql.execute<{ oid: string }>(query.replace("%", marks(part.length)), ...part)) out.add(r.oid);
    }

    return out;
  }

  /** The base of each stored delta of `oids`, DELTA_BASE_BATCH_IDS ids a query: the rows are two ids each. */
  async deltaBases(oids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();

    for (const part of chunks(oids, DELTA_BASE_BATCH_IDS)) {
      const rows = await this.#sql.execute<{ oid: string; base: string }>(
        "SELECT oid, base FROM deltas WHERE oid IN (SELECT value FROM json_each(?))", JSON.stringify(part));

      for (const r of rows) out.set(r.oid, r.base);
    }

    return out;
  }

  /**
   * The commits `oids` reach, them included, through the parents index: one query for a whole
   * history. It stops one id past what the meter has left, and each id is charged ID_BYTES.
   * Ids among `oids` that aren't commits come back as they are.
   */
  async ancestors(oids: string[]): Promise<string[]> {
    const most = Math.floor(this.meter.left("bytes") / ID_BYTES) + 1;

    const rows = await this.#sql.execute<{ oid: string }>(
      `WITH RECURSIVE walk(oid) AS (SELECT value FROM json_each(?) UNION SELECT p.parent FROM parents p JOIN walk w ON p.oid = w.oid LIMIT ?)
       SELECT oid FROM walk WHERE oid <> ''`, JSON.stringify(oids), most);

    this.meter.charge("bytes", rows.length * ID_BYTES);

    return rows.map((r) => r.oid);
  }

  async hasTrigger(name: string): Promise<boolean> {
    return (await this.#sql.execute("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?", name)).length > 0;
  }

  /** Published commits in id order. Size lookups are paged, and bodies are read in bounded runs. */
  async *commitsAfter(after: string): AsyncGenerator<StoredObject> {
    for (;;) {
      const items = await this.#sized(
        `SELECT oid, type, size, length(z) AS stored, 0 AS q, NULL AS zh FROM objects
         WHERE oid > ? AND type = 'commit' AND oid NOT IN (SELECT oid FROM quarantine)
         ORDER BY oid LIMIT ${READ_BATCH_IDS}`, after);

      const last = items.at(-1);

      if (!last) return;

      yield* this.objects(items);
      after = last.oid;
    }
  }

  /** The verdicts kept on `oids` as special files, by `${oid} ${kind}`: read only through connected.ts's `storeOf`. */
  async verdicts(oids: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();

    for (const part of chunks(oids, READ_BATCH_IDS)) {
      const rows = await this.#sql.execute<{ oid: string; kind: string; problem: string | null }>(
        `SELECT oid, kind, problem FROM special WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) out.set(`${r.oid} ${r.kind}`, r.problem);
    }

    return out;
  }

  async meta(k: string): Promise<string | null> {
    const [r] = await this.#sql.execute<{ v: string }>("SELECT v FROM meta WHERE k = ?", k);

    return r?.v ?? null;
  }
}

/**
 * Indexes each commit's parents, so a history is walked in one query (`ancestors`). A root
 * commit's one row names '', so every commit a move publishes has a row. Commits published
 * another way have none (gc.ts, and an old commit the fill in storage.ts skips), which is safe:
 * the index only says which commits to read, and a walk still reads each commit it sends and
 * follows the parents the commit names.
 */
export async function putParents(d: Db, rows: [string, string][]): Promise<void> {
  if (rows.length) await d.run(`INSERT OR IGNORE INTO parents (oid, parent) VALUES ${rows.map(() => "(?, ?)").join(",")}`, ...rows.flat());
}

/** A row of `objects`, and the delta it came as in a pushed pack, if it did. */
export interface NewObject {
  o: StoredObject;
  delta?: StoredDelta | undefined;
}

// Rows one INSERT names: 4 bound values each, under SQLite's oldest limit of 999.

/** A Db inside a transaction: the only one that can store objects, so an object and its quarantine row land together. */
export class Tx extends Db {
  /**
   * Stores `rows` OBJECT_INSERT_ROWS a statement, each new object in quarantine (connected.ts) first. An
   * object stored already keeps its place in or out of quarantine, and so does its delta.
   */
  async putObjects(rows: NewObject[]): Promise<void> {
    for (const part of chunks(rows, OBJECT_INSERT_ROWS)) {
      const oids = part.map((r) => r.o.oid);

      await this.run(`INSERT OR IGNORE INTO quarantine (oid) SELECT column1 FROM (VALUES ${oids.map(() => "(?)").join(",")})
        WHERE column1 NOT IN (SELECT oid FROM objects)`, ...oids);
      await this.run(`INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES ${part.map(() => "(?, ?, ?, ?)").join(",")}`,
        ...part.flatMap(({ o }) => [o.oid, o.type, o.size, o.z]));

      const deltas = part.flatMap(({ o, delta }) => (delta ? [[o.oid, delta.base, delta.size, delta.z]] : []));

      if (deltas.length) await this.run(`INSERT OR IGNORE INTO deltas (oid, base, size, z) VALUES ${deltas.map(() => "(?, ?, ?, ?)").join(",")}`, ...deltas.flat());
    }
  }
}
