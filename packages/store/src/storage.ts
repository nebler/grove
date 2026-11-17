// A repository's tables, and reading and writing them. Every object is stored compressed, as its
// body in a packfile; a delta it was pushed as is kept beside it for the packs we send.
import type { Budget } from "./budget.js";
import { type ObjectType, hashObject } from "./format/objects.js";
import type { StoredDelta, StoredObject } from "./format/pack.js";
import { compress, decompress } from "./format/zlib.js";
import type { Sql } from "./sql.js";

const SCHEMA = [
  // z: the zlib-compressed content, which is also the object's body in a packfile.
  "CREATE TABLE IF NOT EXISTS objects (oid TEXT PRIMARY KEY, type TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL)",
  // A table of its own so reading objects never walks past the deltas.
  "CREATE TABLE IF NOT EXISTS deltas (oid TEXT PRIMARY KEY, base TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL)",
  "CREATE TABLE IF NOT EXISTS refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  // Objects no ref move has checked yet (connected.ts): until then nothing says the objects they
  // name exist. Every new object starts here; the trigger costs no round trip per row.
  "CREATE TABLE IF NOT EXISTS quarantine (oid TEXT PRIMARY KEY)",
  "CREATE TRIGGER IF NOT EXISTS quarantine_new AFTER INSERT ON objects BEGIN INSERT OR IGNORE INTO quarantine (oid) VALUES (NEW.oid); END",
  // Reads under way that gc must not pull objects from under: a copy of this repository
  // (copy.ts) or a fetch (send.ts). Each keeps what its roots reach until it expires.
  "CREATE TABLE IF NOT EXISTS exports (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
  // A pin's roots (pins.ts), a row each.
  "CREATE TABLE IF NOT EXISTS pinned (id TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY (id, oid))",
  // The refs a copy into this repository captured from its source, by export session (copy.ts).
  "CREATE TABLE IF NOT EXISTS captured (session TEXT NOT NULL, name TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY (session, name))",
  // What checking a blob as .gitmodules or .gitattributes found (problem null: nothing), so each is
  // parsed once in its life (connected.ts): a verdict is a function of the bytes alone.
  "CREATE TABLE IF NOT EXISTS special (oid TEXT NOT NULL, kind TEXT NOT NULL, problem TEXT, PRIMARY KEY (oid, kind))",
];

export async function migrate(d: Sql) {
  for (const statement of SCHEMA) await d.execute(statement);

  // A column repositories made before 2026-11-17f have, which nothing writes or reads.
  if ((await d.execute("SELECT 1 FROM pragma_table_info('exports') WHERE name = 'roots'")).length) await d.execute("ALTER TABLE exports DROP COLUMN roots");
}

// RivetKit 3.1.1 returns a BLOB column as a JS array of numbers, which is slow and large;
// hex() makes SQLite return a string instead, which crosses into JS cheaply: both row types
// read `z` as `zh`.
export type ObjectRow = { oid: string; type: ObjectType; size: number; zh: string };

export type DeltaRow = { oid: string; base: string; size: number; zh: string };

export const storedObject = (r: ObjectRow): StoredObject => ({ oid: r.oid, type: r.type, size: r.size, z: Buffer.from(r.zh, "hex") });
export const storedDelta = (r: DeltaRow): StoredDelta & { oid: string } => ({ oid: r.oid, base: r.base, size: r.size, z: Buffer.from(r.zh, "hex") });

export interface GitObject {
  type: ObjectType;
  data: Buffer;
}

/**
 * One object, sized and charged before it is read: the query brings its body only if it fits
 * what is left of the budget, which is charged its stored and inflated size before it inflates.
 */
async function readCharged(d: Sql, oid: string, budget: Budget, published: boolean): Promise<GitObject | null> {
  const [r] = await d.execute<{ type: ObjectType; size: number; stored: number; zh: string | null }>(
    `SELECT type, size, length(z) AS stored, CASE WHEN length(z) <= ? AND size <= ? THEN hex(z) END AS zh FROM objects
     WHERE oid = ?${published ? " AND oid NOT IN (SELECT oid FROM quarantine)" : ""}`, budget.left("read"), budget.left("inflate"), oid);

  if (!r) return null;

  budget.charge("read", r.stored);
  budget.charge("inflate", r.size);

  return { type: r.type, data: decompress(Buffer.from(r.zh ?? "", "hex"), r.size) };
}

export const getObject = (d: Sql, oid: string, budget: Budget) => readCharged(d, oid, budget, false);

/**
 * An object a caller names by id: only one out of quarantine, which a ref has reached. Objects a
 * refused push left, or a fork set aside (lifecycle.ts's `seal`), stay unreadable until gc decides.
 */
export const getPublished = (d: Sql, oid: string, budget: Budget) => readCharged(d, oid, budget, true);

/** A stored object's type, without reading it; only one out of quarantine if `published`. */
export async function typeOf(d: Sql, oid: string, published: boolean): Promise<ObjectType | null> {
  const [r] = await d.execute<{ type: ObjectType }>(`SELECT type FROM objects WHERE oid = ?${published ? " AND oid NOT IN (SELECT oid FROM quarantine)" : ""}`, oid);

  return r?.type ?? null;
}

/** The size of a stored object, without reading it. */
export async function objectSize(d: Sql, oid: string): Promise<number | null> {
  const [r] = await d.execute<{ size: number }>("SELECT size FROM objects WHERE oid = ?", oid);

  return r?.size ?? null;
}

export async function putObject(d: Sql, type: ObjectType, data: Uint8Array): Promise<string> {
  const oid = hashObject(type, data);

  await d.execute("INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES (?, ?, ?, ?)", oid, type, data.length, compress(data));

  return oid;
}

/** Stores an object as it came in a pack, and the delta it came as. */
export async function putStored(d: Sql, o: StoredObject, delta: StoredDelta | undefined) {
  await d.execute("INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES (?, ?, ?, ?)", o.oid, o.type, o.size, o.z);

  if (delta) await putDelta(d, o.oid, delta);
}

export async function putDelta(d: Sql, oid: string, delta: StoredDelta) {
  await d.execute("INSERT OR IGNORE INTO deltas (oid, base, size, z) VALUES (?, ?, ?, ?)", oid, delta.base, delta.size, delta.z);
}

export const inflate = (o: StoredObject) => decompress(o.z, o.size);

/** Refs a query reads. */
const REF_PAGE = 2000;

/**
 * The refs under `prefix`, a page at a time in name order, each page charged to the budget's
 * `refs` as it is read: a page asks for at most one ref past what is left, which is then refused.
 */
export async function* refPages(d: Sql, budget: Budget, prefix = "refs/"): AsyncGenerator<{ name: string; oid: string }[]> {
  const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);

  for (let after = prefix, n = REF_PAGE; n === REF_PAGE;) {
    const rows = await d.execute<{ name: string; oid: string }>(
      "SELECT name, oid FROM refs WHERE name > ? AND name < ? ORDER BY name LIMIT ?", after, end, Math.min(REF_PAGE, budget.left("refs") + 1));

    budget.charge("refs", rows.length);

    if (rows.length) yield rows;

    n = rows.length;
    after = rows.at(-1)?.name ?? after;
  }
}

/** Every ref, charged as `refPages` does. */
export async function readRefs(d: Sql, budget: Budget): Promise<Map<string, string>> {
  const refs = new Map<string, string>();

  for await (const page of refPages(d, budget)) for (const r of page) refs.set(r.name, r.oid);

  return refs;
}

export async function getRef(d: Sql, name: string): Promise<string | null> {
  const [r] = await d.execute<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", name);

  return r?.oid ?? null;
}

export async function getMeta(d: Sql, k: string): Promise<string | null> {
  const [r] = await d.execute<{ v: string }>("SELECT v FROM meta WHERE k = ?", k);

  return r?.v ?? null;
}

export async function setMeta(d: Sql, k: string, v: string) {
  await d.execute("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
}

export async function deleteMeta(d: Sql, k: string) {
  await d.execute("DELETE FROM meta WHERE k = ?", k);
}

/**
 * The generation: advanced in the transaction of every ref move and every new read pin, read by
 * gc inside each of its delete transactions. Transactions run one at a time (sql.ts), so a gc
 * that finds it unchanged knows nothing it marked dead has become reachable since.
 */
export async function generation(d: Sql): Promise<number> {
  return Number((await getMeta(d, "generation")) ?? 0);
}

const bump = (tx: Sql, k: string) => tx.execute("INSERT INTO meta (k, v) VALUES (?, '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1", k);

export async function bumpGeneration(tx: Sql) {
  await bump(tx, "generation");
}

/** Advanced with every ref move: a copy's refs pages (copy-export.ts) need it unchanged while they are read. */
export async function bumpRefsVersion(tx: Sql) {
  await bump(tx, "refsVersion");
}

/**
 * Records, durably, that objects no ref reaches may be stored. A count, so a gc clears it only if
 * no write set it again while the gc ran.
 */
export async function needGc(d: Sql) {
  await bump(d, "gcNeeded");
}

/** A branch name as a full ref name: `main` is `refs/heads/main`; a name under refs/ stays. */
export const fullRef = (b: string) => (b.startsWith("refs/") ? b : `refs/heads/${b}`);

export interface Metrics {
  objects: number;
  /** The objects' size as git counts it. */
  bytes: number;
  /** What they take compressed. */
  storedBytes: number;
  /** What the deltas they were pushed as take beside them, compressed. */
  deltaBytes: number;
}

/** Counts and sums over every object: a scan of the tables, for a host's diagnostics, not a request's path. */
export async function metricsOf(d: Sql): Promise<Metrics> {
  const [n] = await d.execute<{ n: number; size: number; stored: number }>(
    "SELECT count(*) AS n, coalesce(sum(size), 0) AS size, coalesce(sum(length(z)), 0) AS stored FROM objects");

  const [dz] = await d.execute<{ stored: number }>("SELECT coalesce(sum(length(z)), 0) AS stored FROM deltas");

  return { objects: n?.n ?? 0, bytes: n?.size ?? 0, storedBytes: n?.stored ?? 0, deltaBytes: dz?.stored ?? 0 };
}

/** Empties every table, then runs `after` in the same transaction. */
export async function clearAll(d: Sql, after: (tx: Sql) => Promise<void>) {
  await d.transaction(async (tx) => {
    for (const table of ["objects", "deltas", "quarantine", "special", "exports", "pinned", "captured", "refs", "meta"]) await tx.execute(`DELETE FROM ${table}`);

    await after(tx);
  });
}

export interface Settings {
  defaultBranch: string;
  readOnly: boolean;
}

/** A new repository's settings; ones already there stay. */
export async function initSettings(d: Sql, s: Settings) {
  for (const [k, v] of [["defaultBranch", s.defaultBranch], ["readOnly", s.readOnly ? "1" : "0"]] as const) {
    await d.execute("INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)", k, v);
  }
}

export async function readSettings(d: Sql): Promise<Settings> {
  return { defaultBranch: (await getMeta(d, "defaultBranch")) ?? "main", readOnly: (await getMeta(d, "readOnly")) === "1" };
}

export async function writeSettings(d: Sql, s: Partial<Settings>) {
  if (s.defaultBranch !== undefined) await setMeta(d, "defaultBranch", s.defaultBranch);

  if (s.readOnly !== undefined) await setMeta(d, "readOnly", s.readOnly ? "1" : "0");
}
