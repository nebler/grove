// A repository's tables, and reading and writing them. Every object is stored compressed, as its
// body in a packfile; a delta it was pushed as is kept beside it for the packs we send.
import { type ObjectType, hashObject } from "./format/objects.js";
import type { StoredDelta, StoredObject } from "./format/pack.js";
import { compress, decompress } from "./format/zlib.js";
import { type Sql, marks } from "./sql.js";

const SCHEMA = [
  // z: the zlib-compressed content, which is also the object's body in a packfile.
  "CREATE TABLE IF NOT EXISTS objects (oid TEXT PRIMARY KEY, type TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL)",
  // A table of its own so reading objects never walks past the deltas.
  "CREATE TABLE IF NOT EXISTS deltas (oid TEXT PRIMARY KEY, base TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL)",
  "CREATE TABLE IF NOT EXISTS refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  // Objects a push or a copy stored that no ref move has checked yet (connected.ts): until then
  // nothing says the objects they name exist.
  "CREATE TABLE IF NOT EXISTS quarantine (oid TEXT PRIMARY KEY)",
];

export async function migrate(d: Sql) {
  for (const statement of SCHEMA) await d.execute(statement);
}

const READ_BATCH = 400;

// RivetKit 3.1.1 returns a BLOB column as a JS array of numbers, which is slow and large;
// hex() makes SQLite return a string instead, which crosses into JS cheaply: both row types
// read `z` as `zh`.
type ObjectRow = { oid: string; type: ObjectType; size: number; zh: string };

type DeltaRow = { oid: string; base: string; size: number; zh: string };

export const storedObject = (r: ObjectRow): StoredObject => ({ oid: r.oid, type: r.type, size: r.size, z: Buffer.from(r.zh, "hex") });
export const storedDelta = (r: DeltaRow): StoredDelta & { oid: string } => ({ oid: r.oid, base: r.base, size: r.size, z: Buffer.from(r.zh, "hex") });

export interface GitObject {
  type: ObjectType;
  data: Buffer;
}

export async function getObject(d: Sql, oid: string): Promise<GitObject | null> {
  const [r] = await d.execute<ObjectRow>("SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid = ?", oid);

  return r ? { type: r.type, data: decompress(Buffer.from(r.zh, "hex"), r.size) } : null;
}

/** The size of a stored object, without reading it. */
export async function objectSize(d: Sql, oid: string): Promise<number | null> {
  const [r] = await d.execute<{ size: number }>("SELECT size FROM objects WHERE oid = ?", oid);

  return r?.size ?? null;
}

export async function hasObject(d: Sql, oid: string): Promise<boolean> {
  return (await d.execute("SELECT 1 FROM objects WHERE oid = ?", oid)).length > 0;
}

export async function putObject(d: Sql, type: ObjectType, data: Uint8Array): Promise<string> {
  const oid = hashObject(type, data);

  await d.execute("INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES (?, ?, ?, ?)", oid, type, data.length, compress(data));

  return oid;
}

/** Stores an object as it came in a pack (in quarantine if it is new), and the delta it came as. */
export async function putStored(d: Sql, o: StoredObject, delta: StoredDelta | undefined) {
  await d.execute("INSERT OR IGNORE INTO quarantine (oid) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM objects WHERE oid = ?)", o.oid, o.oid);
  await d.execute("INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES (?, ?, ?, ?)", o.oid, o.type, o.size, o.z);

  if (delta) await putDelta(d, o.oid, delta);
}

export async function putDelta(d: Sql, oid: string, delta: StoredDelta) {
  await d.execute("INSERT OR IGNORE INTO deltas (oid, base, size, z) VALUES (?, ?, ?, ?)", oid, delta.base, delta.size, delta.z);
}

/** Loads many stored objects with one query per few hundred. */
export async function getMany(d: Sql, oids: string[]): Promise<Map<string, StoredObject>> {
  const out = new Map<string, StoredObject>();

  for (let i = 0; i < oids.length; i += READ_BATCH) {
    const part = oids.slice(i, i + READ_BATCH);
    const rows = await d.execute<ObjectRow>(`SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, storedObject(r));
  }

  return out;
}

/** The bases of the stored deltas of `oids`. */
export async function deltaBases(d: Sql, oids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();

  for (let i = 0; i < oids.length; i += READ_BATCH) {
    const part = oids.slice(i, i + READ_BATCH);
    const rows = await d.execute<{ oid: string; base: string }>(`SELECT oid, base FROM deltas WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, r.base);
  }

  return out;
}

export async function getDeltas(d: Sql, oids: string[]): Promise<Map<string, StoredDelta>> {
  const out = new Map<string, StoredDelta>();

  for (let i = 0; i < oids.length; i += READ_BATCH) {
    const part = oids.slice(i, i + READ_BATCH);
    const rows = await d.execute<DeltaRow>(`SELECT oid, base, size, hex(z) AS zh FROM deltas WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, storedDelta(r));
  }

  return out;
}

export const inflate = (o: StoredObject) => decompress(o.z, o.size);

/** Pages of `objects` or `deltas` rows in oid order, for a copy. */
export async function objectRowsAfter(d: Sql, after: string, limit: number): Promise<StoredObject[]> {
  return (await d.execute<ObjectRow>("SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid > ? ORDER BY oid LIMIT ?", after, limit)).map(storedObject);
}

export async function deltaRowsAfter(d: Sql, after: string, limit: number): Promise<(StoredDelta & { oid: string })[]> {
  return (await d.execute<DeltaRow>("SELECT oid, base, size, hex(z) AS zh FROM deltas WHERE oid > ? ORDER BY oid LIMIT ?", after, limit)).map(storedDelta);
}

export async function getRefs(d: Sql): Promise<Map<string, string>> {
  const rows = await d.execute<{ name: string; oid: string }>("SELECT name, oid FROM refs ORDER BY name");

  return new Map(rows.map((r) => [r.name, r.oid]));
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

/** A branch name as a full ref name: `main` is `refs/heads/main`; a name under refs/ stays. */
export const fullRef = (b: string) => (b.startsWith("refs/") ? b : `refs/heads/${b}`);
