import type { Sql } from "grove-store";

const BATCH = 500;

const markEmptied = "INSERT INTO fleet_meta (repo, k, v) VALUES (?, 'emptied', '1') ON CONFLICT(repo, k) DO UPDATE SET v = '1'";
const FIRST_HELD = `SELECT n, obj FROM fleet_held WHERE repo = ?1 ORDER BY obj LIMIT ${BATCH}`;

export async function removeObjects(sql: Sql, repo: number): Promise<void> {
  await sql.execute(markEmptied, repo);

  for (let left = true; left;) {
    left = await sql.transaction(async (tx) => {
      const held = await tx.execute<{ n: number; obj: number }>(FIRST_HELD, repo);

      await tx.execute("DELETE FROM fleet_held WHERE n IN (SELECT value FROM json_each(?))", JSON.stringify(held.map((h) => h.n)));
      await tx.execute("DELETE FROM fleet_pool WHERE id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM fleet_held o WHERE o.obj = fleet_pool.id)", JSON.stringify(held.map((h) => h.obj)));

      return held.length === BATCH;
    });
  }
}
