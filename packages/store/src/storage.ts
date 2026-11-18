// A repository's tables, and reading and writing them. Every object is stored compressed, as its
// body in a packfile; a delta it was pushed as is kept beside it for the packs we send.
import { type Db, type Tx, putParents } from "./db.js";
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
  // name exist. Every new object starts here, in the transaction that stores it (Tx.putObjects).
  "CREATE TABLE IF NOT EXISTS quarantine (oid TEXT PRIMARY KEY)",
  // Each commit's parents (Tx.putObjects writes them with the commit, gc deletes them with it).
  "CREATE TABLE IF NOT EXISTS parents (oid TEXT NOT NULL, parent TEXT NOT NULL, PRIMARY KEY (oid, parent)) WITHOUT ROWID",
  // What checking a blob as .gitmodules or .gitattributes found (problem null: nothing), so each is
  // parsed once in its life (connected.ts): a verdict is a function of the bytes alone.
  "CREATE TABLE IF NOT EXISTS special (oid TEXT NOT NULL, kind TEXT NOT NULL, problem TEXT, PRIMARY KEY (oid, kind))",
];

export async function migrate(d: Db) {
  for (const statement of SCHEMA) await d.run(statement);

  // A repository emptied before the "emptied" mark had its fences retired instead: it keeps refusing writes.
  await d.run("INSERT OR IGNORE INTO meta (k, v) SELECT 'emptied', '1' FROM meta WHERE k = 'fence' AND v = '9007199254740991'");

  // What older repositories keep: read pins and their counters, a page-by-page copy's state, fences.
  for (const table of ["exports", "pinned", "captured"]) await d.run(`DROP TABLE IF EXISTS ${table}`);

  await indexParents(d);
  await d.run(`DELETE FROM meta WHERE k IN ('generation', 'refsVersion', 'pushStarted', 'fence', 'sealed', 'sealGc', 'copiedFrom')
    OR k LIKE 'copy:%'`);
}

/**
 * Fills the parents index of a repository stored before it. Those filled quarantine by a trigger,
 * a statement per row: the trigger goes once the index is whole, so a fill a crash stopped is done
 * again, and a start reads no row to know (it would page the tables in, through a fork's chain).
 */
async function indexParents(d: Db) {
  if (!(await d.hasTrigger("quarantine_new"))) return;

  for (let page = await d.commitsAfter(""); page.length; page = await d.commitsAfter(page.at(-1)?.oid ?? "")) await putParents(d, page);

  await d.run("DROP TRIGGER quarantine_new");
}

// RivetKit 3.1.1 returns a BLOB column as a JS array of numbers, which is slow and large;
// hex() makes SQLite return a string instead, which crosses into JS cheaply: both row types
// read `z` as `zh`.
export type ObjectRow = { oid: string; type: ObjectType; size: number; zh: string };

export type DeltaRow = { oid: string; base: string; size: number; zh: string };

export const storedObject = (r: ObjectRow): StoredObject => ({ oid: r.oid, type: r.type, size: r.size, z: Buffer.from(r.zh, "hex") });
export const storedDelta = (r: DeltaRow): StoredDelta & { oid: string } => ({ oid: r.oid, base: r.base, size: r.size, z: Buffer.from(r.zh, "hex") });

export async function putObject(tx: Tx, type: ObjectType, data: Uint8Array): Promise<string> {
  const oid = hashObject(type, data);

  await tx.putObjects([{ o: { oid, type, size: data.length, z: compress(data) } }]);

  return oid;
}

export const inflate = (o: StoredObject) => decompress(o.z, o.size);

export async function setMeta(d: Db, k: string, v: string) {
  await d.run("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
}

export async function deleteMeta(d: Db, k: string) {
  await d.run("DELETE FROM meta WHERE k = ?", k);
}

/** Records, durably, that objects no ref reaches may be stored, until a gc completes. */
export async function markGcNeeded(d: Db) {
  await setMeta(d, "gcNeeded", "1");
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
export async function clearAll(d: Db, after: (tx: Db) => Promise<void>) {
  await d.transaction(async (tx) => {
    for (const table of ["objects", "deltas", "quarantine", "parents", "special", "refs", "meta"]) await tx.run(`DELETE FROM ${table}`);

    await after(tx);
  });
}

export interface Settings {
  defaultBranch: string;
  readOnly: boolean;
}

/** A new repository's settings; ones already there stay. */
export async function initSettings(d: Db, s: Settings) {
  for (const [k, v] of [["defaultBranch", s.defaultBranch], ["readOnly", s.readOnly ? "1" : "0"]] as const) {
    await d.run("INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)", k, v);
  }
}

export async function readSettings(d: Db): Promise<Settings> {
  return { defaultBranch: (await d.meta("defaultBranch")) ?? "main", readOnly: (await d.meta("readOnly")) === "1" };
}

export async function writeSettings(d: Db, s: Partial<Settings>) {
  if (s.defaultBranch !== undefined) await setMeta(d, "defaultBranch", s.defaultBranch);

  if (s.readOnly !== undefined) await setMeta(d, "readOnly", s.readOnly ? "1" : "0");
}
