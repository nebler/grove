import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newRepo } from "./repos.js";
import { forkSql, memorySql } from "./sqlite.js";

describe("the tests' SQLite", () => {
  it("a copy keeps the source's indexes, triggers and AUTOINCREMENT counters", async () => {
    const sql = memorySql();

    await newRepo(sql);
    await sql.execute("CREATE TRIGGER marked AFTER INSERT ON refs BEGIN SELECT 1; END");
    await sql.execute("INSERT INTO packs (state, bytes) VALUES ('dead', 0), ('dead', 0)");
    await sql.execute("DELETE FROM packs WHERE id = 2");

    const schema = "SELECT type, name, sql FROM sqlite_master ORDER BY type, name";
    const copy = await forkSql(sql);

    assert.deepEqual(await copy.execute(schema), await sql.execute(schema));
    assert.deepEqual((await copy.execute("INSERT INTO packs (state, bytes) VALUES ('dead', 0) RETURNING id")).map((r) => r.id), [3]);
  });
});
