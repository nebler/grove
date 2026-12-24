import { MAX_REF_NAME_BYTES, FIXED_READ_ROWS, INLINE_OBJECT_BYTES, OBJECT_INSERT_ROWS, READ_BATCH_IDS, TAG_COMPRESSED_PREFIX_BYTES, TAG_INFLATED_HEADER_BYTES, TIP_PREFIX_BYTES, CHAIN_ROW_BYTES, CHUNK_BYTES, CHUNK_DELETE_ROWS, CHUNK_GROUP, CHUNK_WRITE_ROWS, READ_BACK_ROWS, GC_DELETE_BATCH_ROWS, GC_PAGE_ROWS, JOIN_PACKS, LEFT_TIP_COMMITS, LOCATED_PAGE_ROWS, LOCATED_TRANSACTION_ROWS, SMALL_PACK_BYTES, FREE_WHOLE_BASE_BYTES, UNPACK_FREE_BYTES, UNPACK_GROWTH, WHOLE_BASE_ROWS } from "./limits.js";
import type { ObjectType } from "./format/objects.js";
import { PACK_HEADER_BYTES, PACK_TRAILER_BYTES } from "./format/pack.js";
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
  readonly widths: readonly number[];
  readonly most: number;
  count(...a: A): number;
}

export interface Write<A extends unknown[]> {
  readonly kind: "write";
  readonly text: string;
  readonly values?: Values<A>;
  readonly widths?: readonly number[];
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

export const width = (v: SqlValue) => (typeof v === "string" || v instanceof Uint8Array ? v.length : 0);

export function fits(values: readonly SqlValue[], widths: readonly number[]): void {
  for (let i = 0; i < values.length; i++) {
    const v = values[i] ?? null;

    if (width(v) > (widths[i % widths.length] ?? 0)) throw new RangeError(`a value of ${width(v)} is wider than the ${widths[i % widths.length]} its column holds`);
  }
}

const ids = (list: readonly string[]): string => {
  fits(list, [ID]);

  return JSON.stringify(list);
};

const rowsOf = (rows: readonly (readonly SqlValue[])[], widths: readonly number[]): string => {
  for (const row of rows) fits(row, widths);

  return JSON.stringify(rows);
};

const one = () => 1;

const NUMBER = 0;
const ID = 40;
const TYPE = 6;
const STATE = 10;

export type CandidateRow = {
  oid: string; type: ObjectType; size: number; stored: number; quarantined: number; rank: number;
  pack: number | null; at: number | null; baseAt: number | null; base: string | null; compressedHex: string | null; pick: number | null;
};

type LooseRow = { type: ObjectType; size: number; stored: number; compressedHex: string | null };

const CANDIDATE_COLUMNS = { oid: ID, type: TYPE, size: NUMBER, stored: NUMBER, quarantined: NUMBER, rank: NUMBER, pack: NUMBER, at: NUMBER, baseAt: NUMBER, base: ID, pick: NUMBER } as const;

const OLDEST_LIVE_FIRST = `min(CASE WHEN p.state = 'live' THEN l.pack - ${Number.MAX_SAFE_INTEGER} ELSE l.pack END) AS pick`;

const candidates = (types: string, inline: string) => `SELECT j.value AS oid, o.type, o.size, length(o.z) AS stored,
    j.value IN (SELECT oid FROM quarantine) AS quarantined, 0 AS rank, NULL AS pack, NULL AS at, NULL AS baseAt, NULL AS base,
    CASE WHEN ${inline} THEN hex(o.z) END AS compressedHex, NULL AS pick
    FROM json_each(?) j JOIN objects o ON o.oid = j.value${types.replace("type", "o.type")}
  UNION ALL
  SELECT j.value, l.type, l.size, l.len, CASE WHEN p.state = 'live' THEN j.value IN (SELECT oid FROM quarantine) ELSE 1 END,
    CASE WHEN p.state = 'live' THEN 1 ELSE 2 END, l.pack, l.at, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END, NULL,
    ${OLDEST_LIVE_FIRST}
    FROM json_each(?) j JOIN located l ON l.oid = unhex(j.value) JOIN packs p ON p.id = l.pack
    WHERE (p.state = 'live' OR (? AND (p.state = 'dead' OR p.id = ?)))
      AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = j.value)${types.replace("type", "l.type")}
    GROUP BY j.value`;

export type CheckCandidateRow = Omit<CandidateRow, "size" | "stored"> & { size: number | null; stored: number | null };

const QUARANTINED_LOOSE = "q.oid IS NOT NULL";

const CHECK_CANDIDATES = `SELECT j.value AS oid, o.type, CASE WHEN ${QUARANTINED_LOOSE} THEN o.size END AS size,
    CASE WHEN ${QUARANTINED_LOOSE} THEN length(o.z) END AS stored, ${QUARANTINED_LOOSE} AS quarantined, 0 AS rank,
    NULL AS pack, NULL AS at, NULL AS baseAt, NULL AS base,
    CASE WHEN ${QUARANTINED_LOOSE} AND ? AND o.type <> 'blob' AND length(o.z) <= ${INLINE_OBJECT_BYTES} AND max(length(o.z), o.size) <= ? THEN hex(o.z) END AS compressedHex,
    NULL AS pick
    FROM json_each(?) j JOIN objects o INDEXED BY objects_type ON o.oid = j.value LEFT JOIN quarantine q ON q.oid = j.value
  UNION ALL
  SELECT j.value, l.type, l.size, l.len, CASE WHEN p.state = 'live' THEN j.value IN (SELECT oid FROM quarantine) ELSE 1 END,
    CASE WHEN p.state = 'live' THEN 1 ELSE 2 END, l.pack, l.at, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END, NULL,
    ${OLDEST_LIVE_FIRST}
    FROM json_each(?) j JOIN located l ON l.oid = unhex(j.value) JOIN packs p ON p.id = l.pack
    WHERE (p.state = 'live' OR p.state = 'dead' OR p.id = ?)
      AND NOT EXISTS (SELECT 1 FROM objects o INDEXED BY objects_type WHERE o.oid = j.value)
    GROUP BY j.value`;

function inlineCheckCost(rows: CheckCandidateRow[]): number {
  let n = 0;

  for (const r of rows) if (r.compressedHex !== null) n += Math.max(r.stored ?? 0, r.size ?? 0);

  return n;
}

const SMALL_WALK_BODY = `? AND o.type <> 'blob' AND length(o.z) <= ${INLINE_OBJECT_BYTES} AND max(length(o.z), o.size) <= ? AND (NOT ? OR j.value IN (SELECT oid FROM quarantine))`;

const IN_LIVE_PACK = (oid: string) => `SELECT 1 FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live' WHERE l.oid = unhex(${oid})`;

export const inflatedCost = (o: { stored: number; size: number }) => Math.max(o.stored, o.size);

function inlineCost(rows: { stored: number; size: number; compressedHex: string | null }[]): number {
  let n = 0;

  for (const r of rows) if (r.compressedHex !== null) n += inflatedCost(r);

  return n;
}

function inlineStored(rows: { stored: number; compressedHex: string | null }[]): number {
  let n = 0;

  for (const r of rows) if (r.compressedHex !== null) n += r.stored;

  return n;
}

export function tagPrefixReadCost({ size, stored }: { size: number; stored: number }): number {
  const wholeTag = size <= TAG_COMPRESSED_PREFIX_BYTES && stored <= TAG_COMPRESSED_PREFIX_BYTES;
  const inspectedBytes = wholeTag ? size : Math.min(size, TAG_INFLATED_HEADER_BYTES);

  return Math.max(Math.min(stored, TAG_COMPRESSED_PREFIX_BYTES), inspectedBytes);
}

function looseTagPrefixesRead(rows: CandidateRow[]): number {
  let n = 0;

  for (const r of rows) if (r.pack === null && r.compressedHex !== null) n += tagPrefixReadCost(r);

  return n;
}

export const PARENT_INDEX_ID_COST_BYTES = 100;

const REF_NAME = MAX_REF_NAME_BYTES;
const KIND = 13;
const SCHEMA_NAME = 15;
const PROBLEM = 4096;
const META_VALUE = 4096;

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

  wholeBasesTable: "CREATE TABLE IF NOT EXISTS whole_bases (oid TEXT PRIMARY KEY, size INTEGER NOT NULL, z BLOB NOT NULL)",
  objectsTypeIndex: "CREATE INDEX IF NOT EXISTS objects_type ON objects (oid, type)",
} as const;

// SAFETY: Object.keys of a literal object lists exactly its keys.
export const SCHEMA_STATEMENTS = Object.keys(SCHEMA) as (keyof typeof SCHEMA)[];

const TABLES = ["objects", "quarantine", "parents", "special", "refs", "meta", "located", "pack_chunks", "packs", "thinned", "whole_bases"] as const;

const statementsOf = <T extends Record<string, string>>(texts: T) =>
  // SAFETY: one write is made for each key of texts, under that key.
  Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, write({ text, params: none })])) as { [K in keyof T]: Write<[]> };

export const META = {
  clean: "clean",
  gcNeeded: "gcNeeded",
  emptied: "emptied",
  defaultBranch: "defaultBranch",
  readOnly: "readOnly",
  forkedAt: "forkedAt",
  verdictsBy: "verdictsBy",
} as const;

export type MetaKey = (typeof META)[keyof typeof META];

const quoted = (k: MetaKey) => `'${k}'`;
const CLEAN = quoted(META.clean);

const REPACKABLE = `state = 'live' AND id > ? AND (bytes < ${SMALL_PACK_BYTES} OR EXISTS (SELECT 1 FROM thinned t WHERE t.pack = p.id))`;

const HIDDEN = "(lower(hex(a.oid)) IN (SELECT oid FROM quarantine))";

const STORED_ELSEWHERE = `(EXISTS (SELECT 1 FROM objects o WHERE o.oid = lower(hex(a.oid)))
      OR EXISTS (SELECT 1 FROM located b JOIN packs p ON p.id = b.pack AND p.state = 'live' WHERE b.oid = a.oid AND b.pack <> a.pack))`;

export const STATEMENTS = {
  ...statementsOf(SCHEMA),
  // SAFETY: one text is made for each table, under its clear_ name.
  ...statementsOf(Object.fromEntries(TABLES.map((t) => [`clear_${t}`, `DELETE FROM ${t}`])) as Record<`clear_${(typeof TABLES)[number]}`, string>),

  markEmptiedFromFence: write({ text: `INSERT OR IGNORE INTO meta (k, v) SELECT ${quoted(META.emptied)}, '1' FROM meta WHERE k = 'fence' AND v = '9007199254740991'`, params: none }),
  dropExports: write({ text: "DROP TABLE IF EXISTS exports", params: none }),
  dropPinned: write({ text: "DROP TABLE IF EXISTS pinned", params: none }),
  dropCaptured: write({ text: "DROP TABLE IF EXISTS captured", params: none }),
  forgetOldMeta: write({
    text: `DELETE FROM meta WHERE k IN ('generation', 'refsVersion', 'pushStarted', 'fence', 'sealed', 'sealGc', 'copiedFrom', 'lastPushAt')
    OR k LIKE 'copy:%'`,
    params: none,
  }),
  dropQuarantineTrigger: write({ text: "DROP TRIGGER quarantine_new", params: none }),

  setMeta: write({ text: "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", widths: [META_VALUE, META_VALUE], params: (k: MetaKey, v: string) => [k, v] }),
  initMeta: write({ text: "INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)", widths: [META_VALUE, META_VALUE], params: (k: MetaKey, v: string) => [k, v] }),
  askGc: write({ text: `INSERT INTO meta (k, v) VALUES (${quoted(META.gcNeeded)}, '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v + 1 AS TEXT)`, params: none }),
  gcAnswered: write({ text: `DELETE FROM meta WHERE k = ${quoted(META.gcNeeded)} AND v = ?`, params: (asked: string) => [asked] }),
  cleanUnlessAskedAgain: write({
    text: `INSERT OR IGNORE INTO meta (k, v) SELECT ${CLEAN}, '1' WHERE NOT EXISTS (SELECT 1 FROM meta WHERE k = ${quoted(META.gcNeeded)} AND v IS NOT ?)`,
    params: (asked: string | null) => [asked],
  }),
  deleteMeta: write({ text: "DELETE FROM meta WHERE k = ?", params: (k: MetaKey) => [k] }),
  markCleanIfEmpty: write({
    text: `INSERT OR IGNORE INTO meta (k, v) SELECT ${CLEAN}, '1' WHERE NOT EXISTS (SELECT 1 FROM refs) AND NOT EXISTS (SELECT 1 FROM objects)
    AND NOT EXISTS (SELECT 1 FROM packs) AND NOT EXISTS (SELECT 1 FROM quarantine)`,
    params: none,
  }),
  holdsCopies: fixed<{ published: number; hidden: number }, [pack: number]>({
    text: `WITH copies AS (SELECT ${HIDDEN} AS hidden FROM located a WHERE a.pack = ? AND ${STORED_ELSEWHERE})
      SELECT coalesce(max(NOT hidden), 0) AS published, coalesce(max(hidden), 0) AS hidden FROM copies LIMIT 2`,
    limit: 2, params: (pack) => [pack], most: one, columns: { published: NUMBER, hidden: NUMBER },
  }),
  leanOnCopiesById: write({
    text: `UPDATE located SET base = (SELECT b.oid FROM located b WHERE b.pack = located.pack AND b.at = located.base_at), base_at = NULL
      WHERE pack = ? AND base_at IN (SELECT a.at FROM located a WHERE a.pack = ? AND ${STORED_ELSEWHERE} AND NOT ${HIDDEN})`,
    params: (pack: number) => [pack, pack],
  }),
  dropCopies: write({
    text: `DELETE FROM located WHERE pack = ? AND at IN (SELECT a.at FROM located a WHERE a.pack = ? AND ${STORED_ELSEWHERE} AND NOT ${HIDDEN})`,
    params: (pack: number) => [pack, pack],
  }),
  askGcIfMostlyDead: write({
    text: `INSERT INTO meta (k, v) SELECT ${quoted(META.gcNeeded)}, '1' FROM packs p WHERE p.id = ?
      AND 2 * (SELECT coalesce(sum(len), 0) FROM located l WHERE l.pack = p.id) <= p.bytes - ${PACK_HEADER_BYTES + PACK_TRAILER_BYTES}
      ON CONFLICT(k) DO UPDATE SET v = CAST(v + 1 AS TEXT)`,
    params: (pack: number) => [pack],
  }),
  looseMetrics: fixed<{ n: number; size: number; stored: number }, []>({
    text: "SELECT count(*) AS n, coalesce(sum(size), 0) AS size, coalesce(sum(length(z)), 0) AS stored FROM objects LIMIT 2",
    limit: 2, params: none, most: one, columns: { n: NUMBER, size: NUMBER, stored: NUMBER },
  }),
  wholeBaseBytes: fixed<{ bytes: number }, []>({
    text: "SELECT coalesce(sum(length(z)), 0) AS bytes FROM whole_bases LIMIT 2",
    limit: 2, params: none, most: one, columns: { bytes: NUMBER },
  }),
  packedMetrics: fixed<{ n: number; size: number }, []>({
    text: "SELECT count(*) AS n, coalesce(sum(l.size), 0) AS size FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live' LIMIT 2",
    limit: 2, params: none, most: one, columns: { n: NUMBER, size: NUMBER },
  }),
  packBytes: fixed<{ bytes: number }, []>({
    text: "SELECT coalesce(sum(bytes), 0) AS bytes FROM packs LIMIT 2",
    limit: 2, params: none, most: one, columns: { bytes: NUMBER },
  }),

  forkedAt: write({ text: `INSERT INTO meta (k, v) SELECT ${quoted(META.forkedAt)}, coalesce(max(id), 0) FROM packs WHERE true ON CONFLICT(k) DO UPDATE SET v = excluded.v`, params: none }),

  repackableRowsAfter: page<{ id: number; rows: number }, [after: number]>({
    text: `SELECT id, (SELECT count(*) FROM located l WHERE l.pack = p.id) AS rows FROM packs p WHERE ${REPACKABLE} ORDER BY id LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { id: NUMBER, rows: NUMBER },
  }),
  repackableAfter: page<{ id: number; bytes: number; rows: number; live: number }, [after: number]>({
    text: `SELECT id, bytes, (SELECT count(*) FROM located l WHERE l.pack = p.id) AS rows,
        (SELECT coalesce(sum(len), 0) FROM located l WHERE l.pack = p.id) AS live
      FROM packs p WHERE ${REPACKABLE} ORDER BY id LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { id: NUMBER, bytes: NUMBER, rows: NUMBER, live: NUMBER },
  }),
  repackRowsAfter: page<{ at: number; oid: string; type: ObjectType; size: number; len: number; baseAt: number | null; base: string | null; basePack: number | null; baseEntry: number | null; whole: string | null }, [pack: number, after: number]>({
    text: `SELECT at, lower(hex(oid)) AS oid, type, size, len, base_at AS baseAt, nullif(lower(hex(base)), '') AS base,
        (SELECT b.pack FROM located b WHERE b.oid = l.base ORDER BY b.pack LIMIT 1) AS basePack,
        (SELECT b.at FROM located b WHERE b.oid = l.base ORDER BY b.pack LIMIT 1) AS baseEntry,
        (SELECT w.oid FROM whole_bases w WHERE w.oid = lower(hex(coalesce(l.base, (SELECT b.oid FROM located b WHERE b.pack = l.pack AND b.at = l.base_at))))) AS whole
      FROM located l WHERE pack = ? AND at > ? ORDER BY at LIMIT ${LOCATED_PAGE_ROWS}`,
    limit: LOCATED_PAGE_ROWS, params: (pack, after) => [pack, after], most: () => LOCATED_PAGE_ROWS,
    columns: { at: NUMBER, oid: ID, type: TYPE, size: NUMBER, len: NUMBER, baseAt: NUMBER, base: ID, basePack: NUMBER, baseEntry: NUMBER, whole: ID },
  }),
  packLive: write({ text: "UPDATE packs SET state = 'live' WHERE id = ?", params: (id: number) => [id] }),
  packsGoing: write({ text: "UPDATE packs SET state = 'quarantine' WHERE id IN (SELECT value FROM json_each(?))", params: (ids: number[]) => [JSON.stringify(ids)] }),
  livePackIdsAfter: page<{ id: number }, [after: number]>({
    text: `SELECT id FROM packs WHERE state = 'live' AND id > ? ORDER BY id LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { id: NUMBER },
  }),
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
  verdictsOfNoObject: page<{ oid: string }, []>({
    text: `SELECT DISTINCT oid FROM special s WHERE NOT EXISTS (SELECT 1 FROM objects WHERE objects.oid = s.oid)
      AND NOT EXISTS (SELECT 1 FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live' WHERE l.oid = unhex(s.oid)) ORDER BY oid LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: none, most: () => GC_PAGE_ROWS, columns: { oid: ID },
  }),
  quarantinedLooseAfter: page<{ k: string; oid: string; size: number }, [after: string]>({
    text: `SELECT o.oid AS k, o.oid, o.size FROM quarantine q JOIN objects o ON o.oid = q.oid WHERE q.oid > ? ORDER BY q.oid LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { k: ID, oid: ID, size: NUMBER },
  }),
  unpackableAfter: page<{ id: number }, [after: number, maxRows: number]>({
    text: `SELECT id FROM packs p WHERE state = 'live' AND id > ? AND (SELECT count(*) FROM (SELECT 1 FROM located l WHERE l.pack = p.id LIMIT ? + 1)) BETWEEN 1 AND ?
      AND (SELECT sum(l.size) <= ${UNPACK_FREE_BYTES} + ${UNPACK_GROWTH} * sum(l.len) FROM located l WHERE l.pack = p.id) ORDER BY id LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after, maxRows) => [after, maxRows, maxRows], most: () => GC_PAGE_ROWS, columns: { id: NUMBER },
  }),
  quarantinedPacksAfter: page<{ id: number }, [after: number]>({
    text: `SELECT id FROM packs WHERE state = 'live' AND id > ? AND id IN (SELECT l.pack FROM quarantine q JOIN located l ON l.oid = unhex(q.oid)) ORDER BY id LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { id: NUMBER },
  }),
  idlePacksAfter: page<{ id: number; rows: number }, [after: number]>({
    text: `SELECT id, (SELECT count(*) FROM located WHERE pack = packs.id) AS rows FROM packs WHERE state <> 'live' AND id > ? ORDER BY id LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (after) => [after], most: () => GC_PAGE_ROWS, columns: { id: NUMBER, rows: NUMBER },
  }),
  quarantinedAmong: page<{ oid: string }, [oids: string[]]>({
    text: `SELECT oid FROM quarantine WHERE oid IN (SELECT value FROM json_each(?)) LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: (oids) => [ids(oids)], most: (oids) => oids.length, columns: { oid: ID },
  }),
  leanById: write({
    text: `UPDATE located SET base = unhex(j.value ->> 1), base_at = NULL FROM json_each(?) j WHERE located.pack = ? AND located.at = j.value ->> 0`,
    params: (pack: number, onto: [at: number, base: string][]) => [JSON.stringify(onto), pack],
  }),
  emptyLivePacks: page<{ id: number }, []>({
    text: `SELECT id FROM packs p WHERE state = 'live' AND NOT EXISTS (SELECT 1 FROM located WHERE pack = p.id) ORDER BY id LIMIT ${GC_PAGE_ROWS}`,
    limit: GC_PAGE_ROWS, params: none, most: () => GC_PAGE_ROWS, columns: { id: NUMBER },
  }),
  quarantineIds: write({ text: "INSERT OR IGNORE INTO quarantine (oid) SELECT value FROM json_each(?)", params: (oids: string[]) => [ids(oids)] }),
  thinnedTable: write({ text: "CREATE TABLE IF NOT EXISTS thinned (pack INTEGER PRIMARY KEY)", params: none }),
  thinnedOlderPacks: write({
    text: "INSERT OR IGNORE INTO thinned (pack) SELECT id FROM packs WHERE NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'located_thinned')",
    params: none,
  }),
  thinnedTrigger: write({
    text: "CREATE TRIGGER IF NOT EXISTS located_thinned AFTER DELETE ON located WHEN (SELECT state FROM packs WHERE id = old.pack) = 'live' BEGIN INSERT OR IGNORE INTO thinned (pack) VALUES (old.pack); END",
    params: none,
  }),
  forgetThinned: write({ text: "DELETE FROM thinned WHERE pack = ?", params: (pack: number) => [pack] }),
  deleteEntriesAt: write({ text: "DELETE FROM located WHERE pack = ? AND at IN (SELECT value FROM json_each(?))", params: (pack: number, ats: number[]) => [pack, JSON.stringify(ats)] }),
  restoreObjects: write({
    text: "INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES {values}",
    values: { tuple: "(?, ?, ?, ?)", widths: [ID, TYPE, NUMBER, Number.POSITIVE_INFINITY], most: GC_DELETE_BATCH_ROWS, count: (rows: [string, ObjectType, number, Uint8Array][]) => rows.length },
    params: (rows) => rows.flat(),
  }),
  keepWholeBases: write({
    text: "INSERT OR IGNORE INTO whole_bases (oid, size, z) SELECT v.column1, v.column2, v.column3 FROM (VALUES {values}) v WHERE NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = v.column1)",
    values: { tuple: "(?, ?, ?)", widths: [ID, NUMBER, Number.POSITIVE_INFINITY], most: WHOLE_BASE_ROWS, count: (rows: [string, number, Uint8Array][]) => rows.length },
    params: (rows) => rows.flat(),
  }),
  forgetWholeBases: write({
    text: `DELETE FROM whole_bases WHERE NOT EXISTS (SELECT 1 FROM located l WHERE l.oid = unhex(whole_bases.oid))
      OR EXISTS (SELECT 1 FROM objects o WHERE o.oid = whole_bases.oid)
      OR rowid IN (SELECT n FROM (SELECT rowid AS n, sum(length(z)) OVER (ORDER BY rowid DESC) AS newer FROM whole_bases)
        WHERE newer > max(${FREE_WHOLE_BASE_BYTES}, (SELECT coalesce(sum(bytes), 0) / 4 FROM packs WHERE state = 'live')))`,
    params: none,
  }),
  forgetObjects: write({ text: "DELETE FROM objects WHERE oid IN (SELECT value FROM json_each(?))", params: (oids: string[]) => [JSON.stringify(oids)] }),
  forgetQuarantine: write({ text: "DELETE FROM quarantine WHERE oid IN (SELECT value FROM json_each(?))", params: (oids: string[]) => [JSON.stringify(oids)] }),
  forgetParents: write({ text: "DELETE FROM parents WHERE oid IN (SELECT value FROM json_each(?))", params: (oids: string[]) => [JSON.stringify(oids)] }),
  forgetSpecial: write({ text: "DELETE FROM special WHERE oid IN (SELECT value FROM json_each(?))", params: (oids: string[]) => [JSON.stringify(oids)] }),

  deleteRef: write({ text: "DELETE FROM refs WHERE name = ?", params: (name: string) => [name] }),
  setRef: write({ text: "INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", widths: [REF_NAME, ID], params: (name: string, oid: string) => [name, oid] }),

  forgetVerdicts: write({ text: "DELETE FROM special", params: none }),
  keepVerdict: write({ text: "INSERT OR REPLACE INTO special (oid, kind, problem) VALUES (?, ?, ?)", widths: [ID, KIND, PROBLEM], params: (oid: string, kind: string, problem: string | null) => [oid, kind, problem] }),
  hasQuarantine: fixed<{ present: number }, []>({
    text: "SELECT EXISTS (SELECT 1 FROM quarantine) AS present LIMIT 2",
    limit: 2, params: none, most: one, columns: { present: NUMBER },
  }),
  publishIds: write({ text: "DELETE FROM quarantine WHERE oid IN (SELECT value FROM json_each(?))", params: (oids: string[]) => [JSON.stringify(oids)] }),
  quarantineRestOfPack: write({
    text: `INSERT OR IGNORE INTO quarantine (oid) SELECT lower(hex(l.oid)) FROM located l WHERE l.pack = ?
      AND l.oid NOT IN (SELECT unhex(value) FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = lower(hex(l.oid)))
      AND NOT EXISTS (SELECT 1 FROM located v JOIN packs p ON p.id = v.pack AND p.state = 'live' WHERE v.oid = l.oid)`,
    params: (pack: number, checked: string) => [pack, checked],
  }),
  packDead: write({ text: "UPDATE packs SET state = 'dead' WHERE id = ?", params: (id: number) => [id] }),
  newPack: page<{ id: number }, []>({ text: "INSERT INTO packs (state, bytes) VALUES ('quarantine', 0) RETURNING id", limit: 1, params: none, most: one, columns: { id: NUMBER } }),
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
    values: { tuple: "(?, ?, ?)", widths: [NUMBER, NUMBER, Number.POSITIVE_INFINITY], most: CHUNK_WRITE_ROWS, count: (rows: [number, number, Uint8Array][]) => rows.length },
    params: (rows) => rows.flat(),
  }),
  putLocated: write({
    text: `INSERT INTO located (pack, at, oid, type, size, len, base_at, base)
      SELECT ?, j.value ->> 0, unhex(j.value ->> 1), j.value ->> 2, j.value ->> 3, j.value ->> 4, j.value ->> 5, unhex(j.value ->> 6) FROM json_each(?) j`,
    params: (pack: number, rows: readonly (readonly SqlValue[])[]) => [pack, rowsOf(rows, [NUMBER, ID, TYPE, NUMBER, NUMBER, NUMBER, ID])],
  }),
  packQuarantined: write({ text: "UPDATE packs SET state = 'quarantine' WHERE id = ?", params: (pack: number) => [pack] }),
  locatedAtsOfPack: page<{ at: number }, [pack: number]>({
    text: `SELECT at FROM located WHERE pack = ? ORDER BY at LIMIT ${LOCATED_TRANSACTION_ROWS}`,
    limit: LOCATED_TRANSACTION_ROWS, params: (pack) => [pack], most: () => LOCATED_TRANSACTION_ROWS, columns: { at: NUMBER },
  }),
  deleteLocatedBetween: write({ text: "DELETE FROM located WHERE pack = ? AND at BETWEEN ? AND ?", params: (pack: number, first: number, last: number) => [pack, first, last] }),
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
        NULL AS pick FROM json_each(?) j JOIN (SELECT oid, size, z FROM objects UNION ALL SELECT oid, size, z FROM whole_bases) o ON o.oid = j.value
      UNION ALL
      SELECT j.value, l.pack, l.at, l.len, l.size, l.len, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END, min(l.pack)
        FROM json_each(?) j JOIN located l ON l.oid = unhex(j.value) JOIN packs p ON p.id = l.pack AND p.state = 'live'
        WHERE NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = j.value) AND NOT EXISTS (SELECT 1 FROM whole_bases w WHERE w.oid = j.value)
        GROUP BY j.value LIMIT ${FIXED_READ_ROWS + 1}`,
    limit: FIXED_READ_ROWS + 1, params: (ids) => [JSON.stringify(ids), JSON.stringify(ids)], most: (ids) => ids.length,
    columns: { oid: ID, pack: NUMBER, at: NUMBER, len: NUMBER, size: NUMBER, stored: NUMBER, baseAt: NUMBER, base: ID, pick: NUMBER }, sized: {},
    charge: (ids) => ({ bytes: ids.length * CHAIN_ROW_BYTES }),
  }),
  looseBodies: charged<{ oid: string; hex: string }, [oids: string[], bytes: number]>({
    text: `SELECT oid, hex(z) AS hex FROM (SELECT oid, z FROM objects UNION ALL SELECT oid, z FROM whole_bases)
      WHERE oid IN (SELECT value FROM json_each(?)) LIMIT ?`,
    limit: "?", params: (oids) => [JSON.stringify(oids)], most: (oids) => oids.length,
    columns: { oid: ID }, sized: { hex: HEX_PER_BYTE },
    charge: (_, bytes) => ({ bytes }),
  }),
  candidates: charged<CandidateRow, [ids: string[], maxInline: number, check: number, own: number | null]>({
    text: `${candidates("", SMALL_WALK_BODY)} LIMIT ${READ_BATCH_IDS + 1}`,
    limit: READ_BATCH_IDS + 1, params: (ids, maxInline, check, own) => [Number(maxInline > 0), maxInline, check, JSON.stringify(ids), JSON.stringify(ids), check, own],
    most: (ids) => ids.length, columns: CANDIDATE_COLUMNS, sized: { compressedHex: HEX_PER_BYTE },
    charge: (ids, maxInline) => ({ bytes: maxInline * ids.length }),
    used: inlineCost,
  }),
  commitAndTagCandidates: fixed<CandidateRow, [ids: string[]]>({
    text: `${candidates(" AND type IN ('commit', 'tag')", "0")} LIMIT ${READ_BATCH_IDS + 1}`,
    limit: READ_BATCH_IDS + 1, params: (ids) => [JSON.stringify(ids), JSON.stringify(ids), 0, null], most: (ids) => ids.length,
    columns: { ...CANDIDATE_COLUMNS, compressedHex: 0 },
  }),
  candidatesWithoutBodies: fixed<CandidateRow, [ids: string[], check: number, own: number | null]>({
    text: `${candidates("", "0")} LIMIT ${FIXED_READ_ROWS + 1}`,
    limit: FIXED_READ_ROWS + 1, params: (ids, check, own) => [JSON.stringify(ids), JSON.stringify(ids), check, own], most: (ids) => ids.length,
    columns: { ...CANDIDATE_COLUMNS, compressedHex: 0 },
  }),
  looseObject: charged<LooseRow, [oid: string, most: number]>({
    text: "SELECT type, size, length(z) AS stored, CASE WHEN max(length(z), size) <= ? THEN hex(z) END AS compressedHex FROM objects WHERE oid = ? LIMIT 2",
    limit: 2, params: (oid, most) => [most, oid], most: one,
    columns: { type: TYPE, size: NUMBER, stored: NUMBER }, sized: { compressedHex: HEX_PER_BYTE },
    charge: (_, most) => ({ bytes: most }), used: inlineCost,
  }),
  publishedLooseObject: charged<LooseRow, [oid: string, most: number]>({
    text: "SELECT type, size, length(z) AS stored, CASE WHEN max(length(z), size) <= ? THEN hex(z) END AS compressedHex FROM objects WHERE oid = ? AND oid NOT IN (SELECT oid FROM quarantine) LIMIT 2",
    limit: 2, params: (oid, most) => [most, oid], most: one,
    columns: { type: TYPE, size: NUMBER, stored: NUMBER }, sized: { compressedHex: HEX_PER_BYTE },
    charge: (_, most) => ({ bytes: most }), used: inlineCost,
  }),
  publishedTagPrefixes: charged<CandidateRow, [ids: string[], fit: boolean]>({
    text: `SELECT oid, 'tag' AS type, size, length(z) AS stored, 0 AS quarantined, 0 AS rank,
        NULL AS pack, NULL AS at, NULL AS baseAt, NULL AS base, CASE WHEN ? THEN hex(substr(z, 1, ${TAG_COMPRESSED_PREFIX_BYTES})) END AS compressedHex, NULL AS pick FROM objects
        WHERE oid IN (SELECT value FROM json_each(?)) AND type = 'tag' AND oid NOT IN (SELECT oid FROM quarantine)
      UNION ALL
      SELECT j.value, 'tag', l.size, l.len, 0, 1, l.pack, l.at, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END, NULL, min(l.pack)
        FROM json_each(?) j JOIN located l ON l.oid = unhex(j.value) JOIN packs p ON p.id = l.pack AND p.state = 'live'
        WHERE l.type = 'tag' AND j.value NOT IN (SELECT oid FROM quarantine) AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = j.value)
        GROUP BY j.value LIMIT ${READ_BATCH_IDS + 1}`,
    limit: READ_BATCH_IDS + 1, params: (ids, fit) => [Number(fit), JSON.stringify(ids), JSON.stringify(ids)], most: (ids) => ids.length,
    columns: CANDIDATE_COLUMNS, sized: { compressedHex: HEX_PER_BYTE },
    charge: (ids, fit) => ({ bytes: fit ? TAG_COMPRESSED_PREFIX_BYTES * ids.length : 0 }),
    used: looseTagPrefixesRead,
  }),
  tagPrefixes: charged<{ oid: string; compressedHex: string }, [tags: CandidateRow[]]>({
    text: `SELECT oid, hex(substr(z, 1, ${TAG_COMPRESSED_PREFIX_BYTES})) AS compressedHex FROM objects WHERE oid IN (SELECT value FROM json_each(?)) LIMIT ${READ_BATCH_IDS + 1}`,
    limit: READ_BATCH_IDS + 1, params: (tags) => [JSON.stringify(tags.map((t) => t.oid))], most: (tags) => tags.length,
    columns: { oid: ID }, sized: { compressedHex: HEX_PER_BYTE },
    charge: (tags) => ({ bytes: tags.reduce((n, t) => n + tagPrefixReadCost(t), 0) }),
  }),
  toSend: fixed<CandidateRow, [ids: string[]]>({
    text: `SELECT j.value AS oid, o.type, o.size, length(o.z) AS stored, 0 AS quarantined, 0 AS rank,
    NULL AS pack, NULL AS at, NULL AS baseAt, NULL AS base, NULL AS compressedHex, NULL AS pick FROM json_each(?) j JOIN objects o ON o.oid = j.value
  UNION ALL
  SELECT j.value, l.type, l.size, l.len, 0, 1, l.pack, l.at, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END, NULL, min(l.pack)
    FROM json_each(?) j JOIN located l ON l.oid = unhex(j.value) JOIN packs p ON p.id = l.pack AND p.state = 'live'
    WHERE NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = j.value) GROUP BY j.value LIMIT ${READ_BATCH_IDS + 1}`,
    limit: READ_BATCH_IDS + 1, params: (ids) => [JSON.stringify(ids), JSON.stringify(ids)], most: (ids) => ids.length,
    columns: { ...CANDIDATE_COLUMNS, compressedHex: 0 },
  }),
  storedCopyState: fixed<{ clean: number; tips: number; wanted: number }, [wants: string[]]>({
    text: `SELECT
          EXISTS (SELECT 1 FROM meta WHERE k = ${CLEAN} AND v = '1') AND NOT EXISTS (SELECT 1 FROM quarantine) AS clean,
          count(DISTINCT oid) AS tips, count(DISTINCT CASE WHEN oid IN (SELECT value FROM json_each(?)) THEN oid END) AS wanted FROM refs LIMIT 2`,
    limit: 2, params: (wants) => [JSON.stringify(wants)], most: one, columns: { clean: NUMBER, tips: NUMBER, wanted: NUMBER },
  }),
  livePackCount: fixed<{ n: number }, []>({ text: "SELECT count(*) AS n FROM packs WHERE state = 'live' LIMIT 2", limit: 2, params: none, most: one, columns: { n: NUMBER } }),
  livePacksToCopy: charged<{ id: number; bytes: number; rows: number | null; head: string }, [count: number]>({
    text: `SELECT id, bytes, CASE WHEN EXISTS (SELECT 1 FROM thinned t WHERE t.pack = packs.id) THEN (SELECT count(*) FROM located WHERE pack = packs.id) END AS rows,
          (SELECT hex(substr(z, 9, 4)) FROM pack_chunks c WHERE c.pack = packs.id AND c.seq = 0) AS head FROM packs WHERE state = 'live' ORDER BY id LIMIT ?`,
    limit: "?", params: none, most: (count) => count,
    columns: { id: NUMBER, bytes: NUMBER, rows: NUMBER, head: 8 }, sized: {},
    charge: (count) => ({ items: count }),
  }),
  looseCount: fixed<{ n: number; last: number }, []>({
    text: "SELECT count(*) AS n, coalesce(max(rowid), 0) AS last FROM objects LIMIT 2", limit: 2, params: none, most: one, columns: { n: NUMBER, last: NUMBER },
  }),
  entriesToSplice: page<{ at: number; len: number; baseAt: number | null; base: string | null; baseStored: number }, [pack: number, after: number]>({
    text: `SELECT at, len, base_at AS baseAt, nullif(lower(hex(base)), '') AS base,
          base_at IS NULL OR EXISTS (SELECT 1 FROM located b WHERE b.pack = l.pack AND b.at = l.base_at) AS baseStored
        FROM located l WHERE pack = ? AND at > ? ORDER BY at LIMIT ${LOCATED_PAGE_ROWS}`,
    limit: LOCATED_PAGE_ROWS, params: (pack, after) => [pack, after], most: () => LOCATED_PAGE_ROWS,
    columns: { at: NUMBER, len: NUMBER, baseAt: NUMBER, base: ID, baseStored: NUMBER },
  }),
  looseAfter: page<{ n: number; oid: string; size: number; stored: number }, [after: number, last: number]>({
    text: `SELECT rowid AS n, oid, size, length(z) AS stored FROM objects WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ${READ_BATCH_IDS}`,
    limit: READ_BATCH_IDS, params: (after, last) => [after, last], most: () => READ_BATCH_IDS,
    columns: { n: NUMBER, oid: ID, size: NUMBER, stored: NUMBER },
  }),
  looseToSend: charged<{ oid: string; type: ObjectType; size: number; stored: number; compressedHex: string | null }, [oids: string[], maxInline: number]>({
    text: `SELECT oid, type, size, length(z) AS stored, CASE WHEN length(z) <= ? THEN hex(z) END AS compressedHex FROM objects WHERE oid IN (SELECT value FROM json_each(?)) LIMIT ${READ_BATCH_IDS + 1}`,
    limit: READ_BATCH_IDS + 1, params: (oids, maxInline) => [maxInline, JSON.stringify(oids)], most: (oids) => oids.length,
    columns: { oid: ID, type: TYPE, size: NUMBER, stored: NUMBER }, sized: { compressedHex: HEX_PER_BYTE },
    charge: (oids, maxInline) => ({ bytes: maxInline * oids.length }),
    used: inlineStored,
  }),
  looseObjects: charged<{ oid: string; type: ObjectType; size: number; compressedHex: string }, [oids: string[], cost: number]>({
    text: "SELECT oid, type, size, hex(z) AS compressedHex FROM objects WHERE oid IN (SELECT value FROM json_each(?)) LIMIT ?",
    limit: "?", params: (oids) => [JSON.stringify(oids)], most: (oids) => oids.length,
    columns: { oid: ID, type: TYPE, size: NUMBER }, sized: { compressedHex: HEX_PER_BYTE },
    charge: (_, cost) => ({ bytes: cost }),
  }),
  refsBetween: page<{ name: string; oid: string }, [after: string, end: string, most: number]>({
    text: "SELECT name, oid FROM refs WHERE name > ? AND name < ? ORDER BY name LIMIT ?",
    limit: "?", params: (after, end) => [after, end], most: (_, __, most) => most, columns: { name: REF_NAME, oid: ID },
  }),
  refByName: fixed<{ oid: string }, [name: string]>({ text: "SELECT oid FROM refs WHERE name = ? LIMIT 2", limit: 2, params: (name) => [name], most: one, columns: { oid: ID } }),
  clashingRef: page<{ name: string }, [dirs: string[], from: string, to: string]>({
    text: "SELECT name FROM refs WHERE name IN (SELECT value FROM json_each(?)) OR (name > ? AND name < ?) LIMIT 1",
    limit: 1, params: (dirs, from, to) => [JSON.stringify(dirs), from, to], most: one, columns: { name: REF_NAME },
  }),
  baseIdsAt: fixed<{ i: number; base: string }, [at: [pack: number | null, at: number | null][]]>({
    text: `SELECT j.key AS i, lower(hex(l.oid)) AS base FROM json_each(?) j JOIN located l ON l.pack = j.value ->> 0 AND l.at = j.value ->> 1 LIMIT ${FIXED_READ_ROWS + 1}`,
    limit: FIXED_READ_ROWS + 1, params: (at) => [JSON.stringify(at)], most: (at) => at.length, columns: { i: NUMBER, base: ID },
  }),
  ancestors: charged<{ oid: string }, [oids: string[], fit: number]>({
    text: `WITH RECURSIVE walk(oid) AS (SELECT value FROM json_each(?) UNION SELECT p.parent FROM parents p JOIN walk w ON p.oid = w.oid LIMIT ?)
       SELECT oid FROM walk WHERE oid <> '' LIMIT ?`,
    limit: "?", params: (oids, fit) => [JSON.stringify(oids), fit + 1], most: (_, fit) => fit,
    columns: { oid: ID }, sized: {},
    charge: (_, fit) => ({ bytes: fit * PARENT_INDEX_ID_COST_BYTES }),
    used: (rows) => rows.length * PARENT_INDEX_ID_COST_BYTES,
  }),
  tipsStillReached: fixed<{ oid: string }, [oids: string[], movedTo: string[]]>({
    text: `WITH RECURSIVE near(oid) AS (
        SELECT oid FROM refs WHERE name IN (SELECT value FROM json_each(?) UNION SELECT CASE WHEN substr(v, 1, 5) = 'refs/' THEN v ELSE 'refs/heads/' || v END FROM meta WHERE k = ${quoted(META.defaultBranch)})
        UNION SELECT p.parent FROM parents p JOIN near n ON p.oid = n.oid WHERE p.parent <> '' LIMIT ${LEFT_TIP_COMMITS})
      SELECT value AS oid FROM json_each(?) WHERE value IN (SELECT oid FROM near) OR value IN (SELECT oid FROM refs) LIMIT ${READ_BATCH_IDS + 1}`,
    limit: READ_BATCH_IDS + 1, params: (oids, movedTo) => [JSON.stringify(movedTo), ids(oids)], most: (oids) => oids.length, columns: { oid: ID },
  }),
  nearestAncestors: charged<{ oid: string }, [oids: string[], most: number]>({
    text: `WITH RECURSIVE walk(oid) AS (SELECT value FROM json_each(?) UNION SELECT p.parent FROM parents p JOIN walk w ON p.oid = w.oid LIMIT ?)
       SELECT oid FROM walk WHERE oid <> '' LIMIT ?`,
    limit: "?", params: (oids, most) => [JSON.stringify(oids), most], most: (_, most) => most,
    columns: { oid: ID }, sized: {},
    charge: (_, most) => ({ bytes: most * PARENT_INDEX_ID_COST_BYTES }),
    used: (rows) => rows.length * PARENT_INDEX_ID_COST_BYTES,
  }),
  singleParentLine: charged<{ oid: string; n: number }, [oid: string, most: number]>({
    text: `WITH RECURSIVE line(oid, n) AS (SELECT ?, 0
        UNION ALL SELECT p.parent, l.n + 1 FROM line l JOIN parents p ON p.oid = l.oid
        WHERE l.n < ? AND NOT EXISTS (SELECT 1 FROM parents o WHERE o.oid = l.oid AND o.parent <> p.parent))
      SELECT oid, max(n) AS n FROM line LIMIT 2`,
    limit: 2, params: (oid, most) => [oid, most], most: one,
    columns: { oid: ID, n: NUMBER }, sized: {},
    charge: (_, most) => ({ items: most }),
    used: (rows) => rows[0]?.n ?? 0,
  }),
  commitPrefix: charged<{ type: ObjectType; prefix: string }, [oid: string]>({
    text: `SELECT type, hex(substr(z, 1, ${TIP_PREFIX_BYTES})) AS prefix FROM objects WHERE oid = ? LIMIT 2`,
    limit: 2, params: (oid) => [oid], most: one,
    columns: { type: TYPE }, sized: { prefix: HEX_PER_BYTE },
    charge: () => ({ bytes: TIP_PREFIX_BYTES }),
    used: () => 0,
  }),
  schemaMarks: fixed<{ name: string }, []>({
    text: "SELECT name FROM sqlite_master WHERE name IN ('located_thinned', 'whole_bases', 'exports', 'pinned', 'captured', 'quarantine_new') ORDER BY name LIMIT 7",
    limit: 7, params: none, most: () => 6, columns: { name: SCHEMA_NAME },
  }),
  trigger: fixed<{ one: number }, [name: string]>({ text: "SELECT 1 AS one FROM sqlite_master WHERE type = 'trigger' AND name = ? LIMIT 2", limit: 2, params: (name) => [name], most: one, columns: { one: NUMBER } }),
  commitsAfter: page<{ oid: string }, [after: string]>({
    text: `SELECT oid FROM objects WHERE oid > ? AND type = 'commit' AND oid NOT IN (SELECT oid FROM quarantine)
         UNION SELECT lower(hex(l.oid)) FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live'
         WHERE l.oid > unhex(?) AND l.type = 'commit' AND lower(hex(l.oid)) NOT IN (SELECT oid FROM quarantine)
         ORDER BY 1 LIMIT ${READ_BATCH_IDS}`,
    limit: READ_BATCH_IDS, params: (after) => [after, after], most: () => READ_BATCH_IDS, columns: { oid: ID },
  }),
  verdicts: fixed<{ oid: string; kind: string; problem: string | null }, [oids: string[]]>({
    text: `SELECT oid, kind, problem FROM special WHERE oid IN (SELECT value FROM json_each(?)) LIMIT ${2 * READ_BATCH_IDS + 1}`,
    limit: 2 * READ_BATCH_IDS + 1, params: (oids) => [JSON.stringify(oids)], most: (oids) => 2 * oids.length,
    columns: { oid: ID, kind: KIND, problem: PROBLEM },
  }),
  meta: fixed<{ v: string }, [k: MetaKey]>({ text: "SELECT v FROM meta WHERE k = ? LIMIT 2", limit: 2, params: (k) => [k], most: one, columns: { v: META_VALUE } }),
  putParents: write({ text: "INSERT OR IGNORE INTO parents (oid, parent) SELECT j.value ->> 0, j.value ->> 1 FROM json_each(?) j", params: (rows: [string, string][]) => [rowsOf(rows, [ID, ID])] }),
  storedAlready: fixed<{ oid: string }, [oids: string[]]>({
    text: `SELECT j.value AS oid FROM json_each(?) j
        WHERE EXISTS (SELECT 1 FROM objects o INDEXED BY objects_type WHERE o.oid = j.value) OR EXISTS (${IN_LIVE_PACK("j.value")}) LIMIT ${READ_BATCH_IDS + 1}`,
    limit: READ_BATCH_IDS + 1, params: (oids) => [ids(oids)], most: (oids) => oids.length, columns: { oid: ID },
  }),
  quarantineNew: write({
    text: `INSERT OR IGNORE INTO quarantine (oid) SELECT value FROM json_each(?)
        WHERE value NOT IN (SELECT oid FROM objects) AND NOT EXISTS (${IN_LIVE_PACK("value")})`,
    params: (oids: string[]) => [ids(oids)],
  }),
  putObjects: write({
    text: `INSERT OR IGNORE INTO objects (oid, type, size, z) SELECT column1, column2, column3, column4 FROM (VALUES {values})
        WHERE NOT EXISTS (${IN_LIVE_PACK("column1")})`,
    values: { tuple: "(?, ?, ?, ?)", widths: [ID, TYPE, NUMBER, Number.POSITIVE_INFINITY], most: OBJECT_INSERT_ROWS, count: (rows: [string, ObjectType, number, Uint8Array][]) => rows.length },
    params: (rows) => rows.flat(),
  }),

  firstParentPage: charged<{ oid: string }, [oid: string, most: number]>({
    text: `WITH RECURSIVE page(oid, n) AS (SELECT ?, 0
        UNION ALL SELECT p.parent, l.n + 1 FROM page l JOIN parents p ON p.oid = l.oid
        WHERE p.parent <> '' AND NOT EXISTS (SELECT 1 FROM parents o WHERE o.oid = l.oid AND o.parent <> p.parent) LIMIT ?)
      SELECT oid FROM page ORDER BY n LIMIT ${READ_BATCH_IDS + 1}`,
    limit: READ_BATCH_IDS + 1, params: (oid, most) => [oid, most], most: (_, most) => most,
    columns: { oid: ID }, sized: {},
    charge: (_, most) => ({ items: most }), used: (rows) => rows.length,
  }),
  namedReadRef: charged<{ name: string; oid: string; size: number; stored: number; compressedHex: string | null }, [head: string, name: string, readBody: boolean, most: number]>({
    text: `WITH wanted(name, precedence) AS (VALUES (?, 0), (?, 1), (?, 2)),
        tip AS (SELECT r.name, r.oid FROM wanted w JOIN refs r ON r.name = w.name ORDER BY w.precedence LIMIT 1)
      SELECT tip.name, tip.oid, coalesce(o.size, 0) AS size, coalesce(length(o.z), 0) AS stored,
        CASE WHEN max(length(o.z), o.size) <= ? THEN hex(o.z) END AS compressedHex
      FROM tip LEFT JOIN objects o ON ? AND o.oid = tip.oid AND o.type = 'commit' LIMIT 2`,
    limit: 2, params: (head, name, readBody, most) => [head, name, `refs/tags/${name}`, most, Number(readBody)], most: one,
    columns: { name: REF_NAME, oid: ID, size: NUMBER, stored: NUMBER }, sized: { compressedHex: HEX_PER_BYTE },
    charge: (_, __, ___, most) => ({ bytes: most }), used: inlineCost,
  }),
  publishedTypedLooseObject: charged<LooseRow, [oid: string, most: number, type: ObjectType]>({
    text: `SELECT type, size, length(z) AS stored, CASE WHEN max(length(z), size) <= ? THEN hex(z) END AS compressedHex
      FROM objects WHERE oid = ? AND type = ? AND oid NOT IN (SELECT oid FROM quarantine) LIMIT 2`,
    limit: 2, params: (oid, most, type) => [most, oid, type], most: one,
    columns: { type: TYPE, size: NUMBER, stored: NUMBER }, sized: { compressedHex: HEX_PER_BYTE },
    charge: (_, most) => ({ bytes: most }), used: inlineCost,
  }),

  gcDue: fixed<{ due: number }, []>({
    text: `SELECT NOT EXISTS (SELECT 1 FROM meta WHERE k = ${CLEAN}) OR EXISTS (SELECT 1 FROM meta WHERE k = ${quoted(META.gcNeeded)})
      OR EXISTS (SELECT 1 FROM quarantine) OR EXISTS (SELECT 1 FROM packs WHERE state <> 'live')
      OR (SELECT count(*) FROM (SELECT 1 FROM packs WHERE state = 'live' AND bytes < ${SMALL_PACK_BYTES} LIMIT ${JOIN_PACKS + 1})) > ${JOIN_PACKS} AS due LIMIT 2`,
    limit: 2, params: none, most: one, columns: { due: NUMBER },
  }),

  writable: fixed<{ k: string; v: string }, []>({
    text: `SELECT k, v FROM meta WHERE k IN (${quoted(META.emptied)}, ${quoted(META.defaultBranch)}, ${quoted(META.readOnly)}) LIMIT 4`,
    limit: 4, params: none, most: () => 3, columns: { k: META_VALUE, v: META_VALUE },
  }),

  checkCandidates: charged<CheckCandidateRow, [ids: string[], maxInline: number, own: number | null]>({
    text: `${CHECK_CANDIDATES} LIMIT ${READ_BATCH_IDS + 1}`,
    limit: READ_BATCH_IDS + 1, params: (ids, maxInline, own) => [Number(maxInline > 0), maxInline, JSON.stringify(ids), JSON.stringify(ids), own],
    most: (ids) => ids.length, columns: CANDIDATE_COLUMNS, sized: { compressedHex: HEX_PER_BYTE },
    charge: (ids, maxInline) => ({ bytes: maxInline * ids.length }),
    used: inlineCheckCost,
  }),
};

export { TABLES };
