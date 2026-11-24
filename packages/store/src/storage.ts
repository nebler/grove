import { OBJECT_INSERT_ROWS, PUSH_BATCH_BYTES, READ_BATCH_IDS } from "./limits.js";
import { type Body, Db, type NewObject, ROOT_COMMIT_PARENT, type Tx, type WalkBody, insertParentRows } from "./db.js";
import { InputError } from "./errors.js";
import { OID_HEX_BYTES, type ObjectType } from "./format/objects.js";
import type { StoredObject } from "./format/pack.js";
import { addon, asBuffer, hashObject, rustCall } from "./format/addon.js";
import { compress } from "./format/zlib.js";
import { unmetered } from "./meter.js";
import { type Sql } from "./sql.js";

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS objects (oid TEXT PRIMARY KEY, type TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL)",
  "CREATE TABLE IF NOT EXISTS refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS quarantine (oid TEXT PRIMARY KEY)",
  "CREATE TABLE IF NOT EXISTS parents (oid TEXT NOT NULL, parent TEXT NOT NULL, PRIMARY KEY (oid, parent)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS special (oid TEXT NOT NULL, kind TEXT NOT NULL, problem TEXT, PRIMARY KEY (oid, kind))",
  "CREATE TABLE IF NOT EXISTS packs (id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL CHECK (state IN ('quarantine', 'live', 'dead')), bytes INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS pack_chunks (pack INTEGER NOT NULL, seq INTEGER NOT NULL, z BLOB NOT NULL, PRIMARY KEY (pack, seq))",
  `CREATE TABLE IF NOT EXISTS located (pack INTEGER NOT NULL, at INTEGER NOT NULL, oid BLOB NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL,
    len INTEGER NOT NULL, base_at INTEGER, base BLOB, PRIMARY KEY (pack, at)) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS located_oid ON located (oid)",
];

export async function migrate(sql: Sql) {
  for (const statement of SCHEMA) await sql.execute(statement);

  await sql.execute("INSERT OR IGNORE INTO meta (k, v) SELECT 'emptied', '1' FROM meta WHERE k = 'fence' AND v = '9007199254740991'");

  for (const table of ["exports", "pinned", "captured"]) await sql.execute(`DROP TABLE IF EXISTS ${table}`);

  await indexParents(sql);
  await sql.execute(`DELETE FROM meta WHERE k IN ('generation', 'refsVersion', 'pushStarted', 'fence', 'sealed', 'sealGc', 'copiedFrom', 'lastPushAt')
    OR k LIKE 'copy:%'`);
}

async function indexParents(sql: Sql) {
  const d = new Db(sql, unmetered());

  if (!(await d.hasTrigger("quarantine_new"))) return;

  const write = sql.execute.bind(sql);
  const parentPageBytes = OID_HEX_BYTES * READ_BATCH_IDS;

  for await (const { oid, data } of d.commitsAfter("")) {
    let packedParents: string;

    try {
      packedParents = asBuffer(rustCall(() => addon.commitParents(data))).toString("latin1");
    } catch (e) {
      if (e instanceof InputError) continue;

      throw e;
    }

    if (packedParents.length === 0) await insertParentRows(write, [[oid, ROOT_COMMIT_PARENT]]);

    for (let start = 0; start < packedParents.length; start += parentPageBytes) {
      const rows: [string, string][] = [];
      const end = Math.min(packedParents.length, start + parentPageBytes);

      for (let offset = start; offset < end; offset += OID_HEX_BYTES) rows.push([oid, packedParents.slice(offset, offset + OID_HEX_BYTES)]);

      await insertParentRows(write, rows);
    }
  }

  await sql.execute("DROP TRIGGER quarantine_new");
}

export type ObjectRow = { oid: string; type: ObjectType; size: number; compressedHex: string };

export const storedObject = (r: ObjectRow): StoredObject => ({ oid: r.oid, type: r.type, size: r.size, z: Buffer.from(r.compressedHex, "hex") });

export class ObjectBatch {
  readonly #tx: Tx;
  #rows: NewObject[] = [];
  #bytes = 0;

  constructor(tx: Tx) {
    this.#tx = tx;
  }

  async put(type: ObjectType, data: Uint8Array, expected?: string): Promise<string> {
    const oid = hashObject(type, data);
    const z = compress(data);

    if (expected !== undefined && oid !== expected) throw new InputError(`a ${type}'s bytes changed while it was committed: the commit is refused`);

    if (this.#rows.length === OBJECT_INSERT_ROWS || (this.#rows.length && this.#bytes + z.length > PUSH_BATCH_BYTES)) await this.flush();

    this.#rows.push({ o: { oid, type, size: data.length, z } });
    this.#bytes += z.length;

    if (this.#bytes >= PUSH_BATCH_BYTES) await this.flush();

    return oid;
  }

  async flush(): Promise<void> {
    const rows = this.#rows;

    this.#rows = [];
    this.#bytes = 0;

    if (rows.length) await this.#tx.putObjects(rows);
  }
}

export function walkBody(object: Body): WalkBody {
  if (object.type === "blob") throw new Error(`the walk did not ask for blob body ${object.oid}`);

  return { oid: object.oid, type: object.type, data: object.data };
}

export async function setMeta(d: Tx, k: string, v: string) {
  await d.run("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
}

export async function deleteMeta(d: Tx, k: string) {
  await d.run("DELETE FROM meta WHERE k = ?", k);
}

export async function markGcNeeded(d: Tx) {
  await setMeta(d, "gcNeeded", "1");
}

const CLEAN = "clean";

export async function forgetClean(d: Tx) {
  await deleteMeta(d, CLEAN);
}

export async function settleClean(d: Tx, orphaned: boolean, livened: Iterable<number>) {
  await d.run(`DELETE FROM meta WHERE k = '${CLEAN}' AND (?
    OR EXISTS (SELECT 1 FROM json_each(?) j JOIN located a ON a.pack = j.value WHERE EXISTS (SELECT 1 FROM objects o WHERE o.oid = lower(hex(a.oid)))
      OR EXISTS (SELECT 1 FROM located b JOIN packs p ON p.id = b.pack AND p.state = 'live' WHERE b.oid = a.oid AND b.pack <> a.pack)))`,
  Number(orphaned), JSON.stringify([...livened]));
}

export async function markCleanIfSo(d: Tx) {
  const [found] = await d.all<{ dirty: number }>(`SELECT EXISTS (SELECT 1 FROM quarantine)
    OR EXISTS (SELECT 1 FROM packs WHERE state <> 'live')
    OR EXISTS (SELECT 1 FROM objects o WHERE EXISTS (SELECT 1 FROM located l WHERE l.oid = unhex(o.oid)))
    OR EXISTS (SELECT 1 FROM located a JOIN located b ON b.oid = a.oid AND b.pack > a.pack) AS dirty`);

  if (found && !found.dirty) await setMeta(d, CLEAN, "1");
}

export const fullRef = (b: string) => (b.startsWith("refs/") ? b : `refs/heads/${b}`);

export interface Metrics {
  objects: number;
  bytes: number;
  storedBytes: number;
}

export async function metricsOf(d: Sql): Promise<Metrics> {
  const [n] = await d.execute<{ n: number; size: number; stored: number }>(
    "SELECT count(*) AS n, coalesce(sum(size), 0) AS size, coalesce(sum(length(z)), 0) AS stored FROM objects");

  const [packed] = await d.execute<{ n: number; size: number }>(
    "SELECT count(*) AS n, coalesce(sum(l.size), 0) AS size FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live'");

  const [packs] = await d.execute<{ bytes: number }>("SELECT coalesce(sum(bytes), 0) AS bytes FROM packs");

  return {
    objects: (n?.n ?? 0) + (packed?.n ?? 0),
    bytes: (n?.size ?? 0) + (packed?.size ?? 0),
    storedBytes: (n?.stored ?? 0) + (packs?.bytes ?? 0),
  };
}

export async function clearAll(d: Db, after: (tx: Tx) => Promise<void>) {
  await d.transaction(async (tx) => {
    for (const table of ["objects", "quarantine", "parents", "special", "refs", "meta", "located", "pack_chunks", "packs"]) await tx.run(`DELETE FROM ${table}`);

    await after(tx);
  });
}

export interface Settings {
  defaultBranch: string;
  readOnly: boolean;
}

export async function initSettings(sql: Sql, s: Settings) {
  for (const [k, v] of [["defaultBranch", s.defaultBranch], ["readOnly", s.readOnly ? "1" : "0"]] as const) {
    await sql.execute("INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)", k, v);
  }

  await sql.execute(`INSERT OR IGNORE INTO meta (k, v) SELECT '${CLEAN}', '1' WHERE NOT EXISTS (SELECT 1 FROM refs) AND NOT EXISTS (SELECT 1 FROM objects)
    AND NOT EXISTS (SELECT 1 FROM packs) AND NOT EXISTS (SELECT 1 FROM quarantine)`);
}

export async function readSettings(d: Db): Promise<Settings> {
  return { defaultBranch: (await d.meta("defaultBranch")) ?? "main", readOnly: (await d.meta("readOnly")) === "1" };
}

export async function writeSettings(d: Tx, s: Partial<Settings>) {
  if (s.defaultBranch !== undefined) await setMeta(d, "defaultBranch", s.defaultBranch);

  if (s.readOnly !== undefined) await setMeta(d, "readOnly", s.readOnly ? "1" : "0");
}
