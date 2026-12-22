import type { Row, Sql, SqlValue } from "grove-store";
import { hashObject } from "grove-store/testing";
import { deflateSync } from "node:zlib";
import { STATEMENTS } from "../../store/src/statements.js";
import { groupedSql } from "../src/group.js";
import { runningSeveral } from "./several.js";
import { FLEET_SCHEMA, FLEET_STATISTICS } from "../src/schema.js";
import { scopedSql } from "../src/scope.js";

const TESTED = 7;
const NEIGHBOURS = [6, 8];
const BOGUS = "ab".repeat(20);
const SAME_FILES = ["hello\n", "hello again\n", "deep\n", "one\n", "two\n", "a\n", "x\n"];
const VALUES = "{values}";
const texts = Object.values(STATEMENTS).map((s) => s.text);
const whole = new Set(texts.filter((t) => !t.includes(VALUES)));
const listed = texts.filter((t) => t.includes(VALUES)).map((t) => t.slice(0, t.indexOf(VALUES)));
const isOfTheStore = (text: string) => whole.has(text) || listed.some((head) => text.startsWith(head));

const keyed = (table: string, columns: string[], key: string[], numbered = "") => {
  const same = key.map((k) => `${k} IS OLD.${k}`).join(" AND ");
  const fresh = columns.map((c) => `NEW.${c}`).join(", ");

  return [
    `CREATE TEMP VIEW IF NOT EXISTS ${table} AS SELECT ${numbered}${columns.join(", ")} FROM fleet_${table} WHERE repo = ${TESTED}`,
    `CREATE TEMP TRIGGER IF NOT EXISTS ${table}_i INSTEAD OF INSERT ON ${table} BEGIN INSERT INTO fleet_${table} (repo, ${columns.join(", ")}) VALUES (${TESTED}, ${fresh}); END`,
    `CREATE TEMP TRIGGER IF NOT EXISTS ${table}_d INSTEAD OF DELETE ON ${table} BEGIN DELETE FROM fleet_${table} WHERE repo = ${TESTED} AND ${same}; END`,
    `CREATE TEMP TRIGGER IF NOT EXISTS ${table}_u INSTEAD OF UPDATE ON ${table} BEGIN UPDATE fleet_${table} SET ${columns.map((c) => `${c} = NEW.${c}`).join(", ")} WHERE repo = ${TESTED} AND ${same}; END`,
  ];
};

const RAW_VIEWS = [
  ...keyed("refs", ["name", "oid"], ["name"]),
  ...keyed("meta", ["k", "v"], ["k"]),
  ...keyed("quarantine", ["oid"], ["oid"]),
  ...keyed("parents", ["oid", "parent"], ["oid", "parent"]),
  ...keyed("special", ["oid", "kind", "problem"], ["oid", "kind"]),
  ...keyed("whole_bases", ["oid", "size", "z"], ["oid"], "n AS rowid, "),
  ...keyed("packs", ["id", "state", "bytes"], ["id"]),
  ...keyed("located", ["pack", "at", "oid", "type", "size", "len", "base_at", "base"], ["pack", "at"]),
  "CREATE TEMP VIEW IF NOT EXISTS pack_chunks AS SELECT pack, seq, z FROM fleet_pack_chunks",
  "CREATE TEMP TRIGGER IF NOT EXISTS pack_chunks_i INSTEAD OF INSERT ON pack_chunks BEGIN INSERT INTO fleet_pack_chunks (pack, seq, z) VALUES (NEW.pack, NEW.seq, NEW.z); END",
  "CREATE TEMP VIEW IF NOT EXISTS thinned AS SELECT pack FROM fleet_thinned",
  `CREATE TEMP VIEW IF NOT EXISTS objects AS SELECT h.n AS rowid, p.oid, p.type, p.size, p.z FROM fleet_held h JOIN fleet_pool p ON p.id = h.obj WHERE h.repo = ${TESTED}`,
  `CREATE TEMP TRIGGER IF NOT EXISTS objects_i INSTEAD OF INSERT ON objects BEGIN
    INSERT OR IGNORE INTO fleet_pool (oid, strong, type, size, z) VALUES (NEW.oid, NEW.z, NEW.type, NEW.size, NEW.z);
    INSERT OR IGNORE INTO fleet_held (repo, obj) SELECT ${TESTED}, id FROM fleet_pool WHERE oid = NEW.oid AND strong = NEW.z; END`,
  `CREATE TEMP TRIGGER IF NOT EXISTS objects_d INSTEAD OF DELETE ON objects BEGIN DELETE FROM fleet_held WHERE n = OLD.rowid; END`,
  `CREATE TEMP TRIGGER IF NOT EXISTS objects_u INSTEAD OF UPDATE ON objects BEGIN UPDATE fleet_pool SET type = NEW.type, size = NEW.size, z = NEW.z WHERE id = (SELECT obj FROM fleet_held WHERE n = OLD.rowid); END`,
];

async function migrate(shared: Sql) {
  for (const statement of [...FLEET_SCHEMA, ...FLEET_STATISTICS, ...RAW_VIEWS]) await shared.execute(statement);

  for (const repo of NEIGHBOURS) {
    for (const [k, v] of [["defaultBranch", "theirs"], ["readOnly", "1"], ["emptied", "1"], ["gcNeeded", "1"], ["forkedAt", "9999"]]) await shared.execute("INSERT OR IGNORE INTO fleet_meta VALUES (?, ?, ?)", repo, k ?? "", v ?? "");

    for (const name of ["refs/heads/main", "refs/heads/feature", "refs/heads/theirs", "refs/tags/v1", "refs/heads/a/b"]) await shared.execute("INSERT OR IGNORE INTO fleet_refs VALUES (?, ?, ?)", repo, name, BOGUS);

    await shared.execute("INSERT OR IGNORE INTO fleet_quarantine VALUES (?, ?)", repo, BOGUS);
    await shared.execute("INSERT OR IGNORE INTO fleet_parents VALUES (?, ?, '')", repo, BOGUS);

    for (const file of SAME_FILES) {
      const oid = hashObject("blob", Buffer.from(file));

      await shared.execute("INSERT OR IGNORE INTO fleet_whole_bases (repo, oid, size, z) VALUES (?, ?, 6, ?)", repo, oid, deflateSync("theirs"));

      await shared.execute("INSERT OR IGNORE INTO fleet_quarantine VALUES (?, ?)", repo, oid);
      await shared.execute("INSERT OR IGNORE INTO fleet_pool (oid, strong, type, size, z) VALUES (?, x'01', 'blob', ?, ?)", oid, file.length, deflateSync(file));
      await shared.execute("INSERT OR IGNORE INTO fleet_held (repo, obj) SELECT ?, id FROM fleet_pool WHERE oid = ? AND strong = x'01'", repo, oid);
    }
  }
}

export function fleetNeighbour(plain: Sql): Sql {
  const shared = groupedSql(runningSeveral(plain));
  let ready: Promise<void> | undefined;
  const migrated = () => (ready ??= migrate(shared));

  const routed = (raw: Sql, own: Sql): Sql => ({
    execute: async <R extends Row = Row>(text: string, ...params: SqlValue[]) => {
      await migrated();

      return isOfTheStore(text) ? own.execute<R>(text, ...params) : raw.execute<R>(text, ...params);
    },
    transaction: async (fn) => {
      await migrated();

      return raw.transaction((tx) => fn(routed(tx, scopedSql(tx, TESTED, undefined, true))));
    },
  });

  return routed(shared, scopedSql(shared, TESTED));
}
