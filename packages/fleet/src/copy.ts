import { LimitError, NotFoundError, type Sql } from "grove-store";

const MAX_PACKED_BYTES = 32 * 2 ** 20;
const MAX_OBJECTS = 20_000;

const COPIED = {
  held: "obj",
  refs: "name, oid",
  meta: "k, v",
  quarantine: "oid",
  parents: "oid, parent",
  special: "oid, kind, problem",
  whole_bases: "oid, size, z",
};

const PACK_ROWS = [
  "INSERT INTO fleet_pack_chunks (pack, seq, z) SELECT ?2, seq, z FROM fleet_pack_chunks WHERE pack = ?1 AND ?3 IS NOT NULL ORDER BY seq",
  "INSERT INTO fleet_located (pack, at, repo, oid, type, size, len, base_at, base) SELECT ?2, at, ?3, oid, type, size, len, base_at, base FROM fleet_located WHERE pack = ?1 ORDER BY at",
  "INSERT INTO fleet_thinned (pack) SELECT ?2 FROM fleet_thinned WHERE pack = ?1 AND ?3 IS NOT NULL",
];

async function copyPacks(tx: Sql, from: number, to: number): Promise<void> {
  const packs = await tx.execute<{ id: number; bytes: number }>("SELECT id, bytes FROM fleet_packs WHERE repo = ? AND state = 'live' ORDER BY id", from);

  if (packs.reduce((n, p) => n + p.bytes, 0) > MAX_PACKED_BYTES) throw new LimitError(`a repository with more than ${MAX_PACKED_BYTES / 2 ** 20} MiB in packs cannot be forked in one transaction`);

  for (const { id, bytes } of packs) {
    await tx.execute("INSERT INTO fleet_packs (repo, state, bytes) VALUES (?, 'live', ?)", to, bytes);

    const [made] = await tx.execute<{ id: number }>("SELECT max(id) AS id FROM fleet_packs WHERE repo = ?", to);

    for (const text of PACK_ROWS) await tx.execute(text, id, made?.id ?? null, to);
  }
}

export async function copyRepository(tx: Sql, from: number, to: number): Promise<void> {
  const [emptied] = await tx.execute("SELECT 1 AS n FROM fleet_meta WHERE repo = ? AND k = 'emptied'", from);

  if (emptied) throw new NotFoundError("the repository to fork is being deleted");

  const [held] = await tx.execute<{ n: number }>("SELECT count(*) AS n FROM fleet_held WHERE repo = ?", from);

  if ((held?.n ?? 0) > MAX_OBJECTS) throw new LimitError(`a repository of more than ${MAX_OBJECTS} unpacked objects cannot be forked in one transaction`);

  for (const [table, columns] of Object.entries(COPIED)) await tx.execute(`INSERT INTO fleet_${table} (repo, ${columns}) SELECT ?2, ${columns} FROM fleet_${table} WHERE repo = ?1`, from, to);

  await tx.execute("UPDATE fleet_meta SET v = '0' WHERE repo = ? AND k = 'readOnly'", to);
  await copyPacks(tx, from, to);
}
