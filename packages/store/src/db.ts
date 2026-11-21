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

export interface Sized {
  oid: string;
  type: ObjectType;
  size: number;
  stored: number;
  quarantined: boolean;
  z?: Buffer;
}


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


const LOOK_UP = `SELECT oid, type, size, length(z) AS stored, 0 AS q,
  CASE WHEN type <> 'blob' AND length(z) <= ${INLINE_OBJECT_BYTES} AND max(length(z), size) <= ? THEN hex(z) END AS zh FROM objects`;

const LOOK_UP_FOR_CHECK = `SELECT o.oid, o.type, o.size, length(o.z) AS stored, q.oid IS NOT NULL AS q,
  CASE WHEN o.type <> 'blob' AND q.oid IS NOT NULL AND length(o.z) <= ${INLINE_OBJECT_BYTES} AND max(length(o.z), o.size) <= ? THEN hex(o.z) END AS zh
  FROM objects o LEFT JOIN quarantine q ON q.oid = o.oid`;

type SizedRow = { oid: string; type: ObjectType; size: number; stored: number; q: number; zh: string | null };


const ID_BYTES = 100;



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

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.#sql.transaction((tx) => fn(new Tx(tx, this.meter)));
  }

  async run(query: string, ...params: SqlValue[]): Promise<void> {
    await this.#sql.execute(query, ...params);
  }

  async object(oid: string): Promise<GitObject | null> {
    return this.#one("SELECT type, size, length(z) AS stored, CASE WHEN max(length(z), size) <= ? THEN hex(z) END AS zh FROM objects WHERE oid = ?", oid);
  }

  async publishedObject(oid: string): Promise<GitObject | null> {
    return this.#one(`SELECT type, size, length(z) AS stored, CASE WHEN max(length(z), size) <= ? THEN hex(z) END AS zh FROM objects
      WHERE oid = ? AND oid NOT IN (SELECT oid FROM quarantine)`, oid);
  }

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

    this.meter.charge("bytes", inflatedCost(r));

    return { type: r.type, data: decompress(Buffer.from(r.zh ?? "", "hex"), r.size) };
  }

  lookUp(oids: string[]): Promise<Sized[]> {
    return this.#sized(`${LOOK_UP} WHERE oid IN (${marks(oids.length)})`, this.#fits(), ...oids);
  }

  lookUpOfType(oids: string[], type: ObjectType): Promise<Sized[]> {
    return this.#sized(`${LOOK_UP} WHERE oid IN (${marks(oids.length)}) AND type = ?`, this.#fits(), ...oids, type);
  }

  lookUpCommitsAndTags(oids: string[]): Promise<Sized[]> {
    return this.#sized(`SELECT oid, type, size, length(z) AS stored, 0 AS q, NULL AS zh FROM objects
      WHERE oid IN (${marks(oids.length)}) AND type IN ('commit', 'tag')`, ...oids);
  }

  lookUpForCheck(oids: string[]): Promise<Sized[]> {
    return this.#sized(`${LOOK_UP_FOR_CHECK} WHERE o.oid IN (${marks(oids.length)})`, this.#fits(), ...oids);
  }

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

  objects(items: Sized[]): AsyncGenerator<StoredObject> {
    return this.#objects(items, inflatedCost);
  }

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

  async deltas(items: { oid: string; stored: number }[]): Promise<Map<string, StoredDelta>> {
    const out = new Map<string, StoredDelta>();

    for (const i of items) this.meter.charge("bytes", i.stored);

    for (const part of chunks(items.map((i) => i.oid), READ_BATCH_IDS)) {
      const rows = await this.#sql.execute<DeltaRow>(`SELECT oid, base, size, hex(z) AS zh FROM deltas WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) out.set(r.oid, storedDelta(r));
    }

    return out;
  }

  async* refPages(prefix = "refs/"): AsyncGenerator<{ name: string; oid: string }[]> {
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


  async ref(name: string): Promise<string | null> {
    const [r] = await this.#sql.execute<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", name);

    return r?.oid ?? null;
  }

  async clashingRef(dirs: string[], name: string): Promise<string | null> {
    const [r] = await this.#sql.execute<{ name: string }>(
      "SELECT name FROM refs WHERE name IN (SELECT value FROM json_each(?)) OR (name > ? AND name < ?) LIMIT 1", JSON.stringify(dirs), `${name}/`, `${name}0`);

    return r?.name ?? null;
  }

  async publishedType(oid: string): Promise<ObjectType | null> {
    const [r] = await this.#sql.execute<{ type: ObjectType }>("SELECT type FROM objects WHERE oid = ? AND oid NOT IN (SELECT oid FROM quarantine)", oid);

    return r?.type ?? null;
  }

  async sizeOf(oid: string): Promise<number | null> {
    const [r] = await this.#sql.execute<{ size: number }>("SELECT size FROM objects WHERE oid = ?", oid);

    return r?.size ?? null;
  }

  published(oids: string[]): Promise<Set<string>> {
    return this.#ids("SELECT oid FROM objects WHERE oid IN (%) AND oid NOT IN (SELECT oid FROM quarantine)", oids);
  }

  publishedCommits(oids: string[]): Promise<Set<string>> {
    return this.#ids("SELECT oid FROM objects WHERE oid IN (%) AND type = 'commit' AND oid NOT IN (SELECT oid FROM quarantine)", oids);
  }

  async #ids(query: string, oids: string[]): Promise<Set<string>> {
    const out = new Set<string>();

    for (const part of chunks(oids, READ_BATCH_IDS)) {
      for (const r of await this.#sql.execute<{ oid: string }>(query.replace("%", marks(part.length)), ...part)) out.add(r.oid);
    }

    return out;
  }

  async deltaBases(oids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();

    for (const part of chunks(oids, DELTA_BASE_BATCH_IDS)) {
      const rows = await this.#sql.execute<{ oid: string; base: string }>(
        "SELECT oid, base FROM deltas WHERE oid IN (SELECT value FROM json_each(?))", JSON.stringify(part));

      for (const r of rows) out.set(r.oid, r.base);
    }

    return out;
  }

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

export async function putParents(d: Db, rows: [string, string][]): Promise<void> {
  if (rows.length) await d.run(`INSERT OR IGNORE INTO parents (oid, parent) VALUES ${rows.map(() => "(?, ?)").join(",")}`, ...rows.flat());
}

export interface NewObject {
  o: StoredObject;
  delta?: StoredDelta | undefined;
}


export class Tx extends Db {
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
