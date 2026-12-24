export const FLEET_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS fleet_repos (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE)",
  "CREATE TABLE IF NOT EXISTS fleet_pool (id INTEGER PRIMARY KEY, oid TEXT NOT NULL, strong BLOB NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL, UNIQUE (oid, strong))",
  "CREATE TABLE IF NOT EXISTS fleet_held (n INTEGER PRIMARY KEY, repo INTEGER NOT NULL, obj INTEGER NOT NULL, UNIQUE (repo, obj))",
  "CREATE INDEX IF NOT EXISTS fleet_held_obj ON fleet_held (obj, repo)",
  "CREATE TABLE IF NOT EXISTS fleet_refs (repo INTEGER NOT NULL, name TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY (repo, name)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS fleet_meta (repo INTEGER NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (repo, k)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS fleet_quarantine (repo INTEGER NOT NULL, oid TEXT NOT NULL, PRIMARY KEY (repo, oid)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS fleet_parents (repo INTEGER NOT NULL, oid TEXT NOT NULL, parent TEXT NOT NULL, PRIMARY KEY (repo, oid, parent)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS fleet_special (repo INTEGER NOT NULL, oid TEXT NOT NULL, kind TEXT NOT NULL, problem TEXT, PRIMARY KEY (repo, oid, kind)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS fleet_packs (id INTEGER PRIMARY KEY AUTOINCREMENT, repo INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('quarantine', 'live', 'dead')), bytes INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS fleet_packs_repo ON fleet_packs (repo, id)",
  "CREATE TABLE IF NOT EXISTS fleet_pack_chunks (pack INTEGER NOT NULL, seq INTEGER NOT NULL, z BLOB NOT NULL, PRIMARY KEY (pack, seq))",
  `CREATE TABLE IF NOT EXISTS fleet_located (pack INTEGER NOT NULL, at INTEGER NOT NULL, repo INTEGER NOT NULL, oid BLOB NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL,
    len INTEGER NOT NULL, base_at INTEGER, base BLOB, PRIMARY KEY (pack, at)) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS fleet_located_oid ON fleet_located (repo, oid)",
  "CREATE TABLE IF NOT EXISTS fleet_whole_bases (n INTEGER PRIMARY KEY, repo INTEGER NOT NULL, oid TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL, UNIQUE (repo, oid))",
  "CREATE TABLE IF NOT EXISTS fleet_thinned (pack INTEGER PRIMARY KEY)",
  `CREATE TRIGGER IF NOT EXISTS fleet_located_thinned AFTER DELETE ON fleet_located WHEN (SELECT state FROM fleet_packs WHERE id = old.pack) = 'live'
    BEGIN INSERT OR IGNORE INTO fleet_thinned (pack) VALUES (old.pack); END`,
] as const;

const PLANNED_FOR: [table: string, index: string, rows: string][] = [
  ["fleet_held", "sqlite_autoindex_fleet_held_1", "10000000 10000 1"],
  ["fleet_held", "fleet_held_obj", "10000000 10 1"],
  ["fleet_pool", "sqlite_autoindex_fleet_pool_1", "1000000 1 1"],
  ["fleet_located", "fleet_located_oid", "1000000 10000 1"],
  ["fleet_located", "fleet_located", "1000000 1000 1"],
  ["fleet_packs", "fleet_packs_repo", "10000 10 1"],
  ["fleet_whole_bases", "sqlite_autoindex_fleet_whole_bases_1", "10000 10 1"],
  ["fleet_quarantine", "fleet_quarantine", "100000 100 1"],
  ["fleet_parents", "fleet_parents", "1000000 1000 1 1"],
];

export const FLEET_STATISTICS = [
  "ANALYZE fleet_repos",
  "DELETE FROM sqlite_stat1 WHERE tbl GLOB 'fleet_*'",
  `INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES ${PLANNED_FOR.map(([table, index, rows]) => `('${table}', '${index}', '${rows}')`).join(", ")}`,
  "ANALYZE sqlite_schema",
] as const;

export const HAS_STATISTICS = "SELECT count(*) AS n FROM sqlite_master WHERE name = 'sqlite_stat1'";
