import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { NotFoundError, type Row, type Sql, type SqlValue } from "grove-store";

const REPO = "?1";
const OWN_PACK = (pack: string) => `EXISTS (SELECT 1 FROM fleet_packs k WHERE k.id = ${pack} AND k.repo = ${REPO})`;

const VIEWS = {
  objects: `(SELECT h.n AS rowid, p.oid, p.type, p.size, p.z FROM fleet_held h JOIN fleet_pool p ON p.id = h.obj WHERE h.repo = ${REPO})`,
  refs: `(SELECT name, oid FROM fleet_refs WHERE repo = ${REPO})`,
  meta: `(SELECT k, v FROM fleet_meta WHERE repo = ${REPO})`,
  quarantine: `(SELECT oid FROM fleet_quarantine WHERE repo = ${REPO})`,
  parents: `(SELECT oid, parent FROM fleet_parents WHERE repo = ${REPO})`,
  special: `(SELECT oid, kind, problem FROM fleet_special WHERE repo = ${REPO})`,
  packs: `(SELECT id, state, bytes FROM fleet_packs WHERE repo = ${REPO})`,
  located: `(SELECT pack, at, oid, type, size, len, base_at, base FROM fleet_located WHERE repo = ${REPO})`,
  pack_chunks: `(SELECT pack, seq, z FROM fleet_pack_chunks c WHERE ${OWN_PACK("c.pack")})`,
  whole_bases: `(SELECT n AS rowid, oid, size, z FROM fleet_whole_bases WHERE repo = ${REPO})`,
  thinned: `(SELECT pack FROM fleet_thinned t WHERE ${OWN_PACK("t.pack")})`,
};

type Table = keyof typeof VIEWS;

const isTable = (name: string): name is Table => Object.hasOwn(VIEWS, name);

function viewOf(name: string): string {
  if (!isTable(name)) throw new Error(`the store has no table ${name}`);

  return VIEWS[name];
}

const TABLE = Object.keys(VIEWS).join("|");
const READ = new RegExp(`\\b(FROM|JOIN)\\s+(${TABLE})\\b(?=(\\s+(?:AS\\s+)?([a-z_]\\w*))?)`, "gi");
const NOT_AN_ALIAS = /^(where|order|limit|on|join|left|group|union|set|cross|indexed|and|or|when)$/i;
const DELETE = new RegExp(`^\\s*DELETE FROM (${TABLE})\\b(?:\\s+WHERE\\s+([\\s\\S]*))?$`);
const UPDATE = /^\s*UPDATE (packs|located) SET ([\s\S]*)$/;
const INSERT = new RegExp(`^\\s*(INSERT(?: OR \\w+)?) INTO (${TABLE}) \\(([^)]*)\\)\\s*(SELECT|VALUES)\\b([\\s\\S]*)$`);
const PUT_OBJECTS = /^\s*INSERT OR IGNORE INTO objects \(oid, type, size, z\)/;
const ALREADY_PACKED = "column1";
const SCHEMA_CHANGE = /^\s*(CREATE|DROP|ALTER)\b/;
const SCHEMA_MARKS = "FROM sqlite_master WHERE name IN ('located_thinned'";
const OBJECT_COLUMNS = 4;

const PLANNER_HINT = /\s+INDEXED BY \w+/g;
const OPTIONAL_OBJECT = /\bLEFT JOIN objects (\w+) ON\b/g;

const reads = (text: string) => text.replace(PLANNER_HINT, "")
  .replace(OPTIONAL_OBJECT, `LEFT JOIN fleet_pool $1 ON EXISTS (SELECT 1 FROM fleet_held h WHERE h.repo = ${REPO} AND h.obj = $1.id) AND`)
  .replace(READ, (_, keyword: string, table: string, __, alias: string | undefined) =>
  `${keyword} ${viewOf(table.toLowerCase())}${alias === undefined || NOT_AN_ALIAS.test(alias) ? ` AS ${table}` : ""}`);

function numbered(text: string): string {
  let n = 1;

  return text.replace(/\?(?!\d)/g, () => `?${++n}`);
}

const packKeyed = (table: string) => table === "pack_chunks" || table === "thinned";

function deleted(table: string, where: string | undefined): string[] {
  if (table === "objects") {
    if (where === undefined) return [
      `DELETE FROM fleet_pool WHERE id IN (SELECT obj FROM fleet_held WHERE repo = ${REPO}) AND NOT EXISTS (SELECT 1 FROM fleet_held o WHERE o.obj = fleet_pool.id AND o.repo <> ${REPO})`,
      `DELETE FROM fleet_held WHERE repo = ${REPO}`,
    ];

    return [
      `DELETE FROM fleet_held WHERE repo = ${REPO} AND obj IN (SELECT id FROM fleet_pool WHERE ${reads(where)})`,
      `DELETE FROM fleet_pool WHERE (${reads(where)}) AND ${REPO} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM fleet_held o WHERE o.obj = fleet_pool.id)`,
    ];
  }

  const rest = where === undefined ? "" : ` AND (${reads(where)})`;

  const ownPacks = `pack IN (SELECT id FROM fleet_packs WHERE repo = ${REPO})`;

  if (where === undefined && table === "packs") return [`DELETE FROM fleet_thinned WHERE ${ownPacks}`, `DELETE FROM fleet_packs WHERE repo = ${REPO}`];

  return [`DELETE FROM fleet_${table} AS ${table} WHERE ${packKeyed(table) ? ownPacks : `repo = ${REPO}`}${rest}`];
}

function inserted(verb: string, table: string, columns: string, kind: string, rest: string): string {
  if (packKeyed(table)) return `${verb} INTO fleet_${table} (${columns}) ${kind}${reads(rest)}`;

  const body = kind === "SELECT" ? ` ${REPO},${reads(rest)}` : rest.replace(/\(/, `(${REPO}, `);

  return `${verb} INTO fleet_${table} (repo, ${columns}) ${kind}${body.replace(/ON CONFLICT\((\w+)\)/, "ON CONFLICT(repo, $1)")}`;
}

function splitAtWhere(text: string): [string, string] {
  let depth = 0;

  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    else if (depth === 0 && /^\s+WHERE\s/.test(text.slice(i, i + 20))) return [text.slice(0, i), text.slice(i).replace(/^\s+WHERE\s+/, "")];
  }

  throw new Error(`an update of every row: ${text.slice(0, 80)}`);
}

function rewritten(text: string): string[] {
  const del = DELETE.exec(text);

  if (del?.[1]) return deleted(del[1], del[2]);

  const update = UPDATE.exec(text);

  if (update) {
    const [set, where] = splitAtWhere(update[2] ?? "");

    return [`UPDATE fleet_${update[1]} AS ${update[1]} SET ${reads(set)} WHERE ${update[1]}.repo = ${REPO} AND (${reads(where)})`];
  }

  const insert = INSERT.exec(text);

  if (insert) return [inserted(insert[1] ?? "", insert[2] ?? "", insert[3] ?? "", insert[4] ?? "", insert[5] ?? "")];

  if (/^\s*(INSERT|UPDATE|DELETE|REPLACE|WITH\b[\s\S]*\bINSERT)\b/i.test(text)) throw new Error(`no scoped form of the write ${text.slice(0, 80)}`);

  return [reads(text)];
}

const NAMES_A_TABLE = new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE)\\s+(?:${TABLE})\\b`, "i");
const compiled = new Map<string, string[]>();

export function scopedText(text: string): string[] {
  const known = compiled.get(text);

  if (known) return known;

  const made = rewritten(text).map(numbered);

  compiled.set(text, made);

  return made;
}

function strongId(type: SqlValue, size: SqlValue, z: SqlValue): Uint8Array {
  if (!(z instanceof Uint8Array)) throw new Error("an object is stored with its compressed bytes");

  const body = inflateSync(z, { maxOutputLength: Math.max(Number(size), 1) });

  if (body.length !== Number(size)) throw new Error(`an object of ${size} bytes inflates to ${body.length}`);

  return createHash("sha256").update(`${type} ${size}\0`).update(body).digest();
}

const tuples = (rows: number, tuple: string) => Array.from({ length: rows }, () => tuple).join(", ");

async function putObjects(tx: Sql, repo: number, text: string, params: SqlValue[]): Promise<void> {
  const rows = new Map(Array.from({ length: params.length / OBJECT_COLUMNS }, (_, i) => params.slice(i * OBJECT_COLUMNS, (i + 1) * OBJECT_COLUMNS)).reverse().map((row) => [row[0], row]));
  const keyed = [...rows.values()].reverse().map(([oid = null, type = null, size = null, z = null]) => ({ oid, type, size, z, strong: strongId(type, size, z) }));

  const unpacked = text.includes(ALREADY_PACKED)
    ? `AND NOT EXISTS (SELECT 1 FROM fleet_located l JOIN fleet_packs k ON k.id = l.pack AND k.state = 'live' WHERE l.repo = ${REPO} AND l.oid = unhex(column1))`
    : "";

  const isNew = `NOT EXISTS (SELECT 1 FROM fleet_pool q JOIN fleet_held h ON h.obj = q.id AND h.repo = ${REPO} WHERE q.oid = column1) ${unpacked}`;

  await tx.execute(
    numbered(`INSERT OR IGNORE INTO fleet_pool (oid, strong, type, size, z) SELECT column1, column2, column3, column4, column5 FROM (VALUES ${tuples(rows.size, "(?, ?, ?, ?, ?)")}) WHERE ${isNew}`),
    repo, ...keyed.flatMap((o) => [o.oid, o.strong, o.type, o.size, o.z]),
  );
  await tx.execute(
    numbered(`INSERT INTO fleet_held (repo, obj) SELECT ${REPO}, p.id FROM (VALUES ${tuples(rows.size, "(?, ?)")}) JOIN fleet_pool p ON p.oid = column1 AND p.strong = column2 WHERE ${isNew}
      ON CONFLICT(repo, obj) DO NOTHING`),
    repo, ...keyed.flatMap((o) => [o.oid, o.strong]),
  );
}

const NONE: ReadonlySet<number> = new Set();

export function scopedSql(sql: Sql, repo: number, removed: ReadonlySet<number> = NONE, inTransaction = false): Sql {
  const together = (step: (tx: Sql) => Promise<void>) => (inTransaction ? step(sql) : sql.transaction(step));

  return {
    execute: async <R extends Row = Row>(text: string, ...params: SqlValue[]): Promise<R[]> => {
      if (removed.has(repo)) throw new NotFoundError("the repository was removed");

      if (SCHEMA_CHANGE.test(text)) return [];

      if (text.includes(SCHEMA_MARKS)) return sql.execute<R>("SELECT 'located_thinned' AS name UNION ALL SELECT 'whole_bases' ORDER BY name");

      if (PUT_OBJECTS.test(text)) {
        await together((tx) => putObjects(tx, repo, text, params));

        return [];
      }

      if (!NAMES_A_TABLE.test(text)) return sql.execute<R>(text, ...params);

      const [first = "", ...rest] = scopedText(text);

      if (rest.length === 0) return sql.execute<R>(first, repo, ...params);

      await together(async (tx) => {
        for (const statement of [first, ...rest]) await tx.execute(statement, repo, ...params);
      });

      return [];
    },
    transaction: (fn) => sql.transaction((tx) => fn(scopedSql(tx, repo, removed, true))),
  };
}
