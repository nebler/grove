import { CHAIN_ROW_BYTES, CHUNK_BYTES, CHUNK_DELETE_ROWS, CHUNK_GROUP, CHUNK_WRITE_ROWS, READ_BACK_ROWS, GC_DELETE_BATCH_ROWS, GC_PAGE_ROWS, JOIN_PACKS, LOCATED_PAGE_ROWS, SMALL_PACK_BYTES } from "./limits.js";
import type { ObjectType } from "./format/objects.js";
import type { Row, SqlValue } from "./sql.js";

type Columns<R> = { readonly [K in keyof R]: number };

interface Read<R, A extends unknown[]> {
  readonly row?: R;
  readonly text: string;
  readonly limit: number | "?";
  params(...a: A): SqlValue[];
  most(...a: A): number;
}

export interface FixedRead<R, A extends unknown[]> extends Read<R, A> {
  readonly kind: "fixed";
  readonly columns: Columns<R>;
}

export interface PageRead<R, A extends unknown[]> extends Read<R, A> {
  readonly kind: "page";
  readonly columns: Columns<R>;
}

export type Charge = { bytes: number } | { items: number };

export interface ChargedRead<R, A extends unknown[]> extends Read<R, A> {
  readonly kind: "charged";
  readonly columns: Partial<Columns<R>>;
  readonly sized: Partial<Columns<R>>;
  charge(...a: A): Charge;
  used?(rows: R[], ...a: A): number;
}

export interface Values<A extends unknown[]> {
  readonly tuple: string;
  readonly most: number;
  count(...a: A): number;
}

export interface Write<A extends unknown[]> {
  readonly kind: "write";
  readonly text: string;
  readonly values?: Values<A>;
  params(...a: A): SqlValue[];
}

export type Declared = FixedRead<Row, unknown[]> | PageRead<Row, unknown[]> | ChargedRead<Row, unknown[]> | Write<unknown[]>;

const charged = <R, A extends unknown[]>(d: Omit<ChargedRead<R, A>, "kind">): ChargedRead<R, A> => ({ kind: "charged", ...d });
const fixed = <R, A extends unknown[]>(d: Omit<FixedRead<R, A>, "kind">): FixedRead<R, A> => ({ kind: "fixed", ...d });
const page = <R, A extends unknown[]>(d: Omit<PageRead<R, A>, "kind">): PageRead<R, A> => ({ kind: "page", ...d });
const write = <A extends unknown[]>(d: Omit<Write<A>, "kind">): Write<A> => ({ kind: "write", ...d });

const HEX_PER_BYTE = 2;

const storedBytes = (rows: { hex: string }[]) => rows.reduce((n, r) => n + r.hex.length / HEX_PER_BYTE, 0);

export type ChainRow = { oid: string; pack: number; at: number; len: number; size: number; baseAt: number | null; base: string | null };

export type BaseRow = { oid: string; pack: number | null; at: number | null; len: number | null; size: number; stored: number; baseAt: number | null; base: string | null; pick: number | null };

const none = (): SqlValue[] => [];
const one = () => 1;

const NUMBER = 0;
const ID = 40;
const TYPE = 6;
const STATE = 10;

const SCHEMA = {
  objectsTable: "CREATE TABLE IF NOT EXISTS objects (oid TEXT PRIMARY KEY, type TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL)",
  refsTable: "CREATE TABLE IF NOT EXISTS refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL)",
  metaTable: "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  quarantineTable: "CREATE TABLE IF NOT EXISTS quarantine (oid TEXT PRIMARY KEY)",
  parentsTable: "CREATE TABLE IF NOT EXISTS parents (oid TEXT NOT NULL, parent TEXT NOT NULL, PRIMARY KEY (oid, parent)) WITHOUT ROWID",
  specialTable: "CREATE TABLE IF NOT EXISTS special (oid TEXT NOT NULL, kind TEXT NOT NULL, problem TEXT, PRIMARY KEY (oid, kind))",
  packsTable: "CREATE TABLE IF NOT EXISTS packs (id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL CHECK (state IN ('quarantine', 'live', 'dead')), bytes INTEGER NOT NULL)",
  chunksTable: "CREATE TABLE IF NOT EXISTS pack_chunks (pack INTEGER NOT NULL, seq INTEGER NOT NULL, z BLOB NOT NULL, PRIMARY KEY (pack, seq))",
  locatedTable: `CREATE TABLE IF NOT EXISTS located (pack INTEGER NOT NULL, at INTEGER NOT NULL, oid BLOB NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL,
    len INTEGER NOT NULL, base_at INTEGER, base BLOB, PRIMARY KEY (pack, at)) WITHOUT ROWID`,
  locatedIndex: "CREATE INDEX IF NOT EXISTS located_oid ON located (oid)",
} as const;

// SAFETY: Object.keys of a literal object lists exactly its keys.
export const SCHEMA_STATEMENTS = Object.keys(SCHEMA) as (keyof typeof SCHEMA)[];

const TABLES = ["objects", "quarantine", "parents", "special", "refs", "meta", "located", "pack_chunks", "packs"] as const;

const statementsOf = <T extends Record<string, string>>(texts: T) =>
  // SAFETY: one write is made for each key of texts, under that key.
  Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, write({ text, params: none })])) as { [K in keyof T]: Write<[]> };

const CLEAN = "'clean'";

export const STATEMENTS = {
  ...statementsOf(SCHEMA),
  // SAFETY: one text is made for each table, under its clear_ name.
  ...statementsOf(Object.fromEntries(TABLES.map((t) => [`clear_${t}`, `DELETE FROM ${t}`])) as Record<`clear_${(typeof TABLES)[number]}`, string>),

  markEmptiedFromFence: write({ text: "INSERT OR IGNORE INTO meta (k, v) SELECT 'emptied', '1' FROM meta WHERE k = 'fence' AND v = '9007199254740991'", params: none }),
  dropExports: write({ text: "DROP TABLE IF EXISTS exports", params: none }),
  dropPinned: write({ text: "DROP TABLE IF EXISTS pinned", params: none }),
  dropCaptured: write({ text: "DROP TABLE IF EXISTS captured", params: none }),
  forgetOldMeta: write({
    text: `DELETE FROM meta WHERE k IN ('generation', 'refsVersion', 'pushStarted', 'fence', 'sealed', 'sealGc', 'copiedFrom', 'lastPushAt')
    OR k LIKE 'copy:%'`,
    params: none,
  }),
  dropQuarantineTrigger: write({ text: "DROP TRIGGER quarantine_new", params: none }),

  setMeta: write({ text: "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", params: (k: string, v: string) => [k, v] }),
  initMeta: write({ text: "INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)", params: (k: string, v: string) => [k, v] }),
  deleteMeta: write({ text: "DELETE FROM meta WHERE k = ?", params: (k: string) => [k] }),
  markCleanIfEmpty: write({
    text: `INSERT OR IGNORE INTO meta (k, v) SELECT ${CLEAN}, '1' WHERE NOT EXISTS (SELECT 1 FROM refs) AND NOT EXISTS (SELECT 1 FROM objects)
    AND NOT EXISTS (SELECT 1 FROM packs) AND NOT EXISTS (SELECT 1 FROM quarantine)`,
    params: none,
  }),
  settleClean: write({
    text: `DELETE FROM meta WHERE k = ${CLEAN} AND (?
    OR EXISTS (SELECT 1 FROM json_each(?) j JOIN located a ON a.pack = j.value WHERE EXISTS (SELECT 1 FROM objects o WHERE o.oid = lower(hex(a.oid)))
      OR EXISTS (SELECT 1 FROM located b JOIN packs p ON p.id = b.pack AND p.state = 'live' WHERE b.oid = a.oid AND b.pack <> a.pack)))`,
    params: (orphaned: boolean, livened: number[]) => [Number(orphaned), JSON.stringify(livened)],
  }),
  dirty: fixed<{ dirty: number }, []>({
    text: `SELECT EXISTS (SELECT 1 FROM quarantine)
    OR EXISTS (SELECT 1 FROM packs WHERE state <> 'live')
    OR EXISTS (SELECT 1 FROM objects o WHERE EXISTS (SELECT 1 FROM located l WHERE l.oid = unhex(o.oid)))
    OR EXISTS (SELECT 1 FROM located a JOIN located b ON b.oid = a.oid AND b.pack > a.pack) AS dirty LIMIT 2`,
    limit: 2, params: none, most: one, columns: { dirty: NUMBER },
  }),
  looseMetrics: fixed<{ n: number; size: number; stored: number }, []>({
    text: "SELECT count(*) AS n, coalesce(sum(size), 0) AS size, coalesce(sum(length(z)), 0) AS stored FROM objects LIMIT 2",
    limit: 2, params: none, most: one, columns: { n: NUMBER, size: NUMBER, stored: NUMBER },
  }),
  packedMetrics: fixed<{ n: number; size: number }, []>({
    text: "SELECT count(*) AS n, coalesce(sum(l.size), 0) AS size FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live' LIMIT 2",
    limit: 2, params: none, most: one, columns: { n: NUMBER, size: NUMBER },
  }),
  packBytes: fixed<{ bytes: number }, []>({
    text: "SELECT coalesce(sum(bytes), 0) AS bytes FROM packs LIMIT 2",
    limit: 2, params: none, most: one, columns: { bytes: NUMBER },
  }),

  forkedAt: write({ text: "INSERT INTO meta (k, v) SELECT 'forkedAt', coalesce(max(id), 0) FROM packs WHERE true ON CONFLICT(k) DO UPDATE SET v = excluded.v", params: none }),
  anyQuarantined: page<{ one: number }, []>({ text: "SELECT 1 AS one FROM quarantine LIMIT 1", limit: 1, params: none, most: one, columns: { one: NUMBER } }),
  anyPackNotLive: page<{ one: number }, []>({ text: "SELECT 1 AS one FROM packs WHERE state <> 'live' LIMIT 1", limit: 1, params: none, most: one, columns: { one: NUMBER } }),

  smallLivePacks: fixed<{ n: number }, []>({
    text: `SELECT count(*) AS n FROM (SELECT 1 FROM packs WHERE state = 'live' AND bytes < ${SMALL_PACK_BYTES} LIMIT ${JOIN_PACKS + 1}) LIMIT 2`,
    limit: 2, params: none, most: one, columns: { n: NUMBER },
  }),
  livePacksAfter: page<{ id: number; bytes: number; rows: number; live: number }, [after: number]>({
    text: `SELECT id, bytes, (SELECT count(*) FROM located l WHERE l.pack = p.id) AS rows,
        (SELECT coalesce(sum(len), 0) FROM located l WHERE l.pack = p.id) AS live
      FROM packs p WHERE state = 'live' AND id > ? ORDER BY id LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { id: NUMBER, bytes: NUMBER, rows: NUMBER, live: NUMBER },
  }),
  repackRowsAfter: page<{ at: number; oid: string; type: ObjectType; size: number; len: number; baseAt: number | null; base: string | null; basePack: number | null; baseEntry: number | null }, [pack: number, after: number]>({
    text: `SELECT at, lower(hex(oid)) AS oid, type, size, len, base_at AS baseAt, nullif(lower(hex(base)), '') AS base,
        (SELECT b.pack FROM located b WHERE b.oid = l.base ORDER BY b.pack LIMIT 1) AS basePack,
        (SELECT b.at FROM located b WHERE b.oid = l.base ORDER BY b.pack LIMIT 1) AS baseEntry
      FROM located l WHERE pack = ? AND at > ? ORDER BY at LIMIT ${LOCATED_PAGE_ROWS}`,
    limit: LOCATED_PAGE_ROWS, params: (pack, after) => [pack, after], most: () => LOCATED_PAGE_ROWS,
    columns: { at: NUMBER, oid: ID, type: TYPE, size: NUMBER, len: NUMBER, baseAt: NUMBER, base: ID, basePack: NUMBER, baseEntry: NUMBER },
  }),
  packLive: write({ text: "UPDATE packs SET state = 'live' WHERE id = ?", params: (id: number) => [id] }),
  packsDead: write({ text: "UPDATE packs SET state = 'dead' WHERE id IN (SELECT value FROM json_each(?))", params: (ids: number[]) => [JSON.stringify(ids)] }),
  gcObjectsAfter: page<{ k: string; oid: string; size: number; type: ObjectType }, [after: string]>({
    text: `SELECT oid AS k, oid, size, type FROM objects WHERE oid > ? ORDER BY oid LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { k: ID, oid: ID, size: NUMBER, type: TYPE },
  }),
  gcQuarantineAfter: page<{ k: string; oid: string; size: number }, [after: string]>({
    text: `SELECT oid AS k, oid, 0 AS size FROM quarantine WHERE oid > ? ORDER BY oid LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { k: ID, oid: ID, size: NUMBER },
  }),
  gcOrphansAfter: page<{ k: string; oid: string; size: number }, [after: string]>({
    text: `SELECT oid AS k, oid, 0 AS size FROM quarantine WHERE oid > ?
    AND NOT EXISTS (SELECT 1 FROM objects WHERE objects.oid = quarantine.oid)
    AND NOT EXISTS (SELECT 1 FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live' WHERE l.oid = unhex(quarantine.oid)) ORDER BY oid LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { k: ID, oid: ID, size: NUMBER },
  }),
  gcEntriesAfter: page<{ at: number; oid: string; type: ObjectType; size: number; len: number; baseAt: number | null; base: string | null; elsewhere: number }, [pack: number, after: number]>({
    text: `SELECT at, lower(hex(oid)) AS oid, type, size, len, base_at AS baseAt, nullif(lower(hex(base)), '') AS base,
        EXISTS (SELECT 1 FROM objects o WHERE o.oid = lower(hex(l.oid)))
          OR EXISTS (SELECT 1 FROM located b JOIN packs p ON p.id = b.pack AND p.state = 'live' WHERE b.oid = l.oid AND b.pack < l.pack) AS elsewhere
      FROM located l WHERE pack = ? AND at > ? ORDER BY at LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (pack, after) => [pack, after], most: () => GC_PAGE_ROWS,
    columns: { at: NUMBER, oid: ID, type: TYPE, size: NUMBER, len: NUMBER, baseAt: NUMBER, base: ID, elsewhere: NUMBER },
  }),
  gcPacksAfter: page<{ id: number; state: string; rows: number }, [after: number]>({
    text: `SELECT id, state, (SELECT count(*) FROM located WHERE pack = packs.id) AS rows FROM packs WHERE id > ? ORDER BY id LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { id: NUMBER, state: STATE, rows: NUMBER },
  }),
  emptyLivePacks: page<{ id: number }, []>({
    text: `SELECT id FROM packs p WHERE state = 'live' AND NOT EXISTS (SELECT 1 FROM located WHERE pack = p.id) ORDER BY id LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: none, most: () => GC_PAGE_ROWS, columns: { id: NUMBER },
  }),
  quarantineIds: write({ text: "INSERT OR IGNORE INTO quarantine (oid) SELECT value FROM json_each(?)", params: (oids: string[]) => [JSON.stringify(oids)] }),
  deleteEntriesAt: write({ text: "DELETE FROM located WHERE pack = ? AND at IN (SELECT value FROM json_each(?))", params: (pack: number, ats: number[]) => [pack, JSON.stringify(ats)] }),
  restoreObjects: write({
    text: "INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES {values}",
    values: { tuple: "(?, ?, ?, ?)", most: GC_DELETE_BATCH_ROWS, count: (rows: [string, ObjectType, number, Uint8Array][]) => rows.length },
    params: (rows) => rows.flat(),
  }),
  forgetObjects: write({ text: "DELETE FROM objects WHERE oid IN (SELECT value FROM json_each(?))", params: (oids: string[]) => [JSON.stringify(oids)] }),
  forgetQuarantine: write({ text: "DELETE FROM quarantine WHERE oid IN (SELECT value FROM json_each(?))", params: (oids: string[]) => [JSON.stringify(oids)] }),
  forgetParents: write({ text: "DELETE FROM parents WHERE oid IN (SELECT value FROM json_each(?))", params: (oids: string[]) => [JSON.stringify(oids)] }),
  forgetSpecial: write({ text: "DELETE FROM special WHERE oid IN (SELECT value FROM json_each(?))", params: (oids: string[]) => [JSON.stringify(oids)] }),

  deleteRef: write({ text: "DELETE FROM refs WHERE name = ?", params: (name: string) => [name] }),
  setRef: write({ text: "INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", params: (name: string, oid: string) => [name, oid] }),

  forgetVerdicts: write({ text: "DELETE FROM special", params: none }),
  keepVerdict: write({ text: "INSERT OR REPLACE INTO special (oid, kind, problem) VALUES (?, ?, ?)", params: (oid: string, kind: string, problem: string | null) => [oid, kind, problem] }),
  publishIds: write({ text: "DELETE FROM quarantine WHERE oid IN (SELECT value FROM json_each(?))", params: (oids: string[]) => [JSON.stringify(oids)] }),
  quarantineRestOfPack: write({
    text: `INSERT OR IGNORE INTO quarantine (oid) SELECT lower(hex(l.oid)) FROM located l WHERE l.pack = ?
      AND l.oid NOT IN (SELECT unhex(value) FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = lower(hex(l.oid)))
      AND NOT EXISTS (SELECT 1 FROM located v JOIN packs p ON p.id = v.pack AND p.state = 'live' WHERE v.oid = l.oid)`,
    params: (pack: number, checked: string) => [pack, checked],
  }),
  packDead: write({ text: "UPDATE packs SET state = 'dead' WHERE id = ?", params: (id: number) => [id] }),
  newPack: fixed<{ id: number }, []>({ text: "INSERT INTO packs (state, bytes) VALUES ('quarantine', 0) RETURNING id", limit: 1, params: none, most: one, columns: { id: NUMBER } }),
  setPackBytes: write({ text: "UPDATE packs SET bytes = ? WHERE id = ?", params: (bytes: number, id: number) => [bytes, id] }),
  readBackChunks: charged<{ seq: number; hex: string }, [pack: number, first: number, last: number]>({
    text: `SELECT seq, hex(z) AS hex FROM pack_chunks WHERE pack = ? AND seq BETWEEN ? AND ? ORDER BY seq LIMIT ${READ_BACK_ROWS + 1}`,
    limit: READ_BACK_ROWS + 1, params: (pack, first, last) => [pack, first, last], most: (_, first, last) => last - first + 1,
    columns: { seq: NUMBER }, sized: { hex: 1 },
    charge: (_, first, last) => ({ bytes: (last - first + 1) * CHUNK_BYTES * HEX_PER_BYTE }),
    used: () => 0,
  }),
  writeChunks: write({
    text: "INSERT INTO pack_chunks (pack, seq, z) VALUES {values}",
    values: { tuple: "(?, ?, ?)", most: CHUNK_WRITE_ROWS, count: (rows: [number, number, Uint8Array][]) => rows.length },
    params: (rows) => rows.flat(),
  }),
  putLocated: write({
    text: `INSERT INTO located (pack, at, oid, type, size, len, base_at, base)
      SELECT ?, j.value ->> 0, unhex(j.value ->> 1), j.value ->> 2, j.value ->> 3, j.value ->> 4, j.value ->> 5, unhex(j.value ->> 6) FROM json_each(?) j`,
    params: (pack: number, rows: string) => [pack, rows],
  }),
  deleteLocatedOfPack: write({ text: "DELETE FROM located WHERE pack = ?", params: (pack: number) => [pack] }),
  chunkSeqsOfPack: page<{ seq: number }, [pack: number]>({
    text: `SELECT seq FROM pack_chunks WHERE pack = ? ORDER BY seq LIMIT ${CHUNK_DELETE_ROWS}`,
    limit: CHUNK_DELETE_ROWS, params: (pack) => [pack], most: () => CHUNK_DELETE_ROWS, columns: { seq: NUMBER },
  }),
  deleteChunksBetween: write({ text: "DELETE FROM pack_chunks WHERE pack = ? AND seq BETWEEN ? AND ?", params: (pack: number, first: number, last: number) => [pack, first, last] }),
  deletePackRow: write({ text: "DELETE FROM packs WHERE id = ?", params: (pack: number) => [pack] }),
  chunksBySeq: charged<{ seq: number; hex: string }, [pack: number, seqs: number[]]>({
    text: `SELECT seq, hex(z) AS hex FROM pack_chunks WHERE pack = ? AND seq IN (SELECT value FROM json_each(?)) LIMIT ${CHUNK_GROUP + 1}`,
    limit: CHUNK_GROUP + 1, params: (pack, seqs) => [pack, JSON.stringify(seqs)], most: (_, seqs) => seqs.length,
    columns: { seq: NUMBER }, sized: { hex: HEX_PER_BYTE },
    charge: (_, seqs) => ({ bytes: seqs.length * CHUNK_BYTES }),
    used: storedBytes,
  }),
  chunksBetween: charged<{ seq: number; hex: string }, [pack: number, first: number, last: number]>({
    text: `SELECT seq, hex(z) AS hex FROM pack_chunks WHERE pack = ? AND seq BETWEEN ? AND ? ORDER BY seq LIMIT ${CHUNK_GROUP + 1}`,
    limit: CHUNK_GROUP + 1, params: (pack, first, last) => [pack, first, last], most: (_, first, last) => last - first + 1,
    columns: { seq: NUMBER }, sized: { hex: HEX_PER_BYTE },
    charge: (_, first, last) => ({ bytes: (last - first + 1) * CHUNK_BYTES }),
    used: storedBytes,
  }),
  chunkSlices: charged<{ i: number; hex: string }, [pieces: [pack: number, seq: number, from: number, length: number][]]>({
    text: "SELECT j.key AS i, hex(substr(c.z, j.value ->> 2, j.value ->> 3)) AS hex FROM json_each(?) j JOIN pack_chunks c ON c.pack = j.value ->> 0 AND c.seq = j.value ->> 1 LIMIT ?",
    limit: "?", params: (pieces) => [JSON.stringify(pieces)], most: (pieces) => pieces.length,
    columns: { i: NUMBER }, sized: { hex: HEX_PER_BYTE },
    charge: (pieces) => ({ bytes: pieces.reduce((n, p) => n + p[3], 0) }),
  }),
  chainRows: charged<ChainRow, [from: [pack: number, at: number][], most: number]>({
    text: `WITH RECURSIVE chain(pack, at) AS (SELECT j.value ->> 0, j.value ->> 1 FROM json_each(?) j
        UNION SELECT l.pack, l.base_at FROM chain c JOIN located l ON l.pack = c.pack AND l.at = c.at WHERE l.base_at IS NOT NULL LIMIT ?)
      SELECT lower(hex(l.oid)) AS oid, l.pack, l.at, l.len, l.size, l.base_at AS baseAt, nullif(lower(hex(l.base)), '') AS base
      FROM chain c JOIN located l ON l.pack = c.pack AND l.at = c.at LIMIT ?`,
    limit: "?", params: (from, most) => [JSON.stringify(from), most], most: (_, most) => most,
    columns: { oid: ID, pack: NUMBER, at: NUMBER, len: NUMBER, size: NUMBER, baseAt: NUMBER, base: ID }, sized: {},
    charge: (from, most) => ({ bytes: (most - from.length) * CHAIN_ROW_BYTES }),
    used: (rows, from) => Math.max(0, rows.length - from.length) * CHAIN_ROW_BYTES,
  }),
  basesById: charged<BaseRow, [ids: string[]]>({
    text: `SELECT j.value AS oid, NULL AS pack, NULL AS at, NULL AS len, o.size, length(o.z) AS stored, NULL AS baseAt, NULL AS base,
        NULL AS pick FROM json_each(?) j JOIN objects o ON o.oid = j.value
      UNION ALL
      SELECT j.value, l.pack, l.at, l.len, l.size, l.len, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END, min(l.pack)
        FROM json_each(?) j JOIN located l ON l.oid = unhex(j.value) JOIN packs p ON p.id = l.pack AND p.state = 'live'
        WHERE NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = j.value) GROUP BY j.value LIMIT ?`,
    limit: "?", params: (ids) => [JSON.stringify(ids), JSON.stringify(ids)], most: (ids) => ids.length,
    columns: { oid: ID, pack: NUMBER, at: NUMBER, len: NUMBER, size: NUMBER, stored: NUMBER, baseAt: NUMBER, base: ID, pick: NUMBER }, sized: {},
    charge: (ids) => ({ bytes: ids.length * CHAIN_ROW_BYTES }),
  }),
  looseBodies: charged<{ oid: string; hex: string }, [oids: string[], bytes: number]>({
    text: "SELECT oid, hex(z) AS hex FROM objects WHERE oid IN (SELECT value FROM json_each(?)) LIMIT ?",
    limit: "?", params: (oids) => [JSON.stringify(oids)], most: (oids) => oids.length,
    columns: { oid: ID }, sized: { hex: HEX_PER_BYTE },
    charge: (_, bytes) => ({ bytes }),
  }),
};

export { TABLES };
