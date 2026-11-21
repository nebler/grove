// A repository's tables, migrate, and its settings. Every object is stored zlib-compressed, which
// is also its body in a packfile; the delta it was pushed as is kept beside it, so the packs we
// send can reuse it.
import { READ_BATCH_IDS } from "./limits.js";
import { type Db, type Tx, putParents } from "./db.js";
import { InputError } from "./errors.js";
import type { ObjectType } from "./format/objects.js";
import type { StoredDelta, StoredObject } from "./format/pack.js";
import { addon, asBuffer, hashObject, rustCall } from "./format/addon.js";
import { compress, decompress } from "./format/zlib.js";
import { type Sql } from "./sql.js";

const SCHEMA = [
  // z: the zlib-compressed content, which is also the object's body in a packfile.
  "CREATE TABLE IF NOT EXISTS objects (oid TEXT PRIMARY KEY, type TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL)",
  // A delta an object was pushed as. A table of its own, so reading objects never pages past deltas.
  "CREATE TABLE IF NOT EXISTS deltas (oid TEXT PRIMARY KEY, base TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL)",
  "CREATE TABLE IF NOT EXISTS refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  // Objects no ref move has checked yet (connected.ts): until one does, nothing says the objects
  // they name exist, so no fetch or read by id may name them. Every new object starts here, in the
  // transaction that stores it (Tx.putObjects).
  "CREATE TABLE IF NOT EXISTS quarantine (oid TEXT PRIMARY KEY)",
  // Each commit's parents, so a clone names its whole history in one query (Db.ancestors).
  // Publication indexes checked commits, and gc deletes the rows with the commit.
  "CREATE TABLE IF NOT EXISTS parents (oid TEXT NOT NULL, parent TEXT NOT NULL, PRIMARY KEY (oid, parent)) WITHOUT ROWID",
  // What checking a blob as .gitmodules or .gitattributes found (problem null: nothing wrong). A
  // verdict depends on the bytes alone, so each blob is parsed as each kind once in its life.
  "CREATE TABLE IF NOT EXISTS special (oid TEXT NOT NULL, kind TEXT NOT NULL, problem TEXT, PRIMARY KEY (oid, kind))",
];

/**
 * Creates the tables, and brings a repository made by older code up to date. Safe to repeat; a
 * host runs it on every start, so it reads no row of the large tables to decide anything.
 */
export async function migrate(d: Db) {
  for (const statement of SCHEMA) await d.run(statement);

  // Older code marked an emptied repository by retiring its fence: it keeps refusing writes.
  await d.run("INSERT OR IGNORE INTO meta (k, v) SELECT 'emptied', '1' FROM meta WHERE k = 'fence' AND v = '9007199254740991'");

  // Tables and keys older code kept: read pins, a page-by-page copy's state, fences.
  for (const table of ["exports", "pinned", "captured"]) await d.run(`DROP TABLE IF EXISTS ${table}`);

  await indexParents(d);
  await d.run(`DELETE FROM meta WHERE k IN ('generation', 'refsVersion', 'pushStarted', 'fence', 'sealed', 'sealGc', 'copiedFrom', 'lastPushAt')
    OR k LIKE 'copy:%'`);
}

/**
 * Fills the parents index of a repository made before it. Such a repository still has the
 * trigger older code filled quarantine with, and the trigger is dropped only once the fill is
 * done (it skips a commit whose parent lines cannot be read): its presence is how a start knows
 * to fill (a fill a crash stopped is done again) without reading a row, which would page the
 * tables in through a fork's whole chain.
 */
async function indexParents(d: Db) {
  if (!(await d.hasTrigger("quarantine_new"))) return;

  for await (const commit of d.commitsAfter("")) {
    const data = inflate(commit);
    let ids: string;

    try {
      ids = asBuffer(rustCall(() => addon.commitParents(data))).toString("latin1");
    } catch (e) {
      // Older pushes could publish commits whose parent lines the strict reader refuses.
      if (e instanceof InputError) continue;

      throw e;
    }

    if (ids.length === 0) await putParents(d, [[commit.oid, ""]]);

    for (let start = 0; start < ids.length; start += 40 * READ_BATCH_IDS) {
      const rows: [string, string][] = [];
      const end = Math.min(ids.length, start + 40 * READ_BATCH_IDS);

      for (let i = start; i < end; i += 40) rows.push([commit.oid, ids.slice(i, i + 40)]);

      await putParents(d, rows);
    }
  }

  await d.run("DROP TRIGGER quarantine_new");
}

// RivetKit 3.1.1 returns a BLOB column as a JS array of numbers, which is slow and large; hex()
// makes SQLite return a string, which crosses into JS cheaply. So rows read `z` as `zh`.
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

/** Records, durably, that objects no ref reaches may be stored; a gc that completes clears it. */
export async function markGcNeeded(d: Tx) {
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

/** Counts and sums over every object: a scan of the tables, for a host's diagnostics, never on a request's path. */
export async function metricsOf(d: Sql): Promise<Metrics> {
  const [n] = await d.execute<{ n: number; size: number; stored: number }>(
    "SELECT count(*) AS n, coalesce(sum(size), 0) AS size, coalesce(sum(length(z)), 0) AS stored FROM objects");

  const [dz] = await d.execute<{ stored: number }>("SELECT coalesce(sum(length(z)), 0) AS stored FROM deltas");

  return { objects: n?.n ?? 0, bytes: n?.size ?? 0, storedBytes: n?.stored ?? 0, deltaBytes: dz?.stored ?? 0 };
}

/** Empties every table, then runs `after` in the same transaction. */
export async function clearAll(d: Db, after: (tx: Tx) => Promise<void>) {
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

export async function writeSettings(d: Tx, s: Partial<Settings>) {
  if (s.defaultBranch !== undefined) await setMeta(d, "defaultBranch", s.defaultBranch);

  if (s.readOnly !== undefined) await setMeta(d, "readOnly", s.readOnly ? "1" : "0");
}
