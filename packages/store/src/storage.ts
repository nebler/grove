// A repository's tables, and reading and writing them. Every object is stored compressed, as its
// body in a packfile; a delta it was pushed as is kept beside it for the packs we send.
import { type ObjectType, hashObject } from "./format/objects.js";
import type { StoredDelta, StoredObject } from "./format/pack.js";
import { compress, decompress } from "./format/zlib.js";
import { type Sql, inBatches, marks } from "./sql.js";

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
  "CREATE TABLE IF NOT EXISTS exports (id TEXT PRIMARY KEY, roots TEXT NOT NULL, expires INTEGER NOT NULL)",
  // What checking a blob as .gitmodules or .gitattributes found (problem null: nothing), so each is
  // parsed once in its life (connected.ts): a verdict is a function of the bytes alone.
  "CREATE TABLE IF NOT EXISTS special (oid TEXT NOT NULL, kind TEXT NOT NULL, problem TEXT, PRIMARY KEY (oid, kind))",
];

export async function migrate(d: Sql) {
  for (const statement of SCHEMA) await d.execute(statement);
}

// RivetKit 3.1.1 returns a BLOB column as a JS array of numbers, which is slow and large;
// hex() makes SQLite return a string instead, which crosses into JS cheaply: both row types
// read `z` as `zh`.
type ObjectRow = { oid: string; type: ObjectType; size: number; zh: string };

type DeltaRow = { oid: string; base: string; size: number; zh: string };

const storedObject = (r: ObjectRow): StoredObject => ({ oid: r.oid, type: r.type, size: r.size, z: Buffer.from(r.zh, "hex") });
const storedDelta = (r: DeltaRow): StoredDelta & { oid: string } => ({ oid: r.oid, base: r.base, size: r.size, z: Buffer.from(r.zh, "hex") });

export interface GitObject {
  type: ObjectType;
  data: Buffer;
}

export async function getObject(d: Sql, oid: string): Promise<GitObject | null> {
  const [r] = await d.execute<ObjectRow>("SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid = ?", oid);

  return r ? { type: r.type, data: decompress(Buffer.from(r.zh, "hex"), r.size) } : null;
}

/**
 * An object a caller names by id: only one out of quarantine, which a ref has reached. Objects a
 * refused push left, or a fork set aside (lifecycle.ts's `seal`), stay unreadable until gc decides.
 */
export async function getPublished(d: Sql, oid: string): Promise<GitObject | null> {
  const [r] = await d.execute<ObjectRow>(
    "SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid = ? AND oid NOT IN (SELECT oid FROM quarantine)", oid);

  return r ? { type: r.type, data: decompress(Buffer.from(r.zh, "hex"), r.size) } : null;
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

/** Loads many stored objects with one query per few hundred; with `types`, only objects of those types. */
export async function getMany(d: Sql, oids: string[], types?: ObjectType[]): Promise<Map<string, StoredObject>> {
  const out = new Map<string, StoredObject>();
  const only = types ? ` AND type IN (${types.map((t) => `'${t}'`).join(",")})` : "";

  await inBatches(oids, async (part) => {
    const rows = await d.execute<ObjectRow>(`SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${marks(part.length)})${only}`, ...part);

    for (const r of rows) out.set(r.oid, storedObject(r));
  });

  return out;
}

/** What each of `oids` takes stored (compressed) in `table`, without reading it. */
export async function storedSizes(d: Sql, table: "objects" | "deltas", oids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();

  await inBatches(oids, async (part) => {
    const rows = await d.execute<{ oid: string; n: number }>(`SELECT oid, length(z) AS n FROM ${table} WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, r.n);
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

export async function getDeltas(d: Sql, oids: string[]): Promise<Map<string, StoredDelta>> {
  const out = new Map<string, StoredDelta>();

  await inBatches(oids, async (part) => {
    const rows = await d.execute<DeltaRow>(`SELECT oid, base, size, hex(z) AS zh FROM deltas WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, storedDelta(r));
  });

  return out;
}

export const inflate = (o: StoredObject) => decompress(o.z, o.size);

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

/**
 * The generation: advanced in the transaction of every ref move and every new read pin, read by
 * gc inside each of its delete transactions. Transactions run one at a time (sql.ts), so a gc
 * that finds it unchanged knows nothing it marked dead has become reachable since.
 */
export async function generation(d: Sql): Promise<number> {
  return Number((await getMeta(d, "generation")) ?? 0);
}

export async function bumpGeneration(tx: Sql) {
  await tx.execute("INSERT INTO meta (k, v) VALUES ('generation', '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1");
}

/**
 * Records, durably, that objects no ref reaches may be stored. A count, so a gc clears it only if
 * no write set it again while the gc ran.
 */
export async function needGc(d: Sql) {
  await d.execute("INSERT INTO meta (k, v) VALUES ('gcNeeded', '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1");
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
    for (const table of ["objects", "deltas", "quarantine", "special", "exports", "refs", "meta"]) await tx.execute(`DELETE FROM ${table}`);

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
