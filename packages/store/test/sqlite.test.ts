import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { sqliteFile } from "../../../examples/workspace/sqlite.js";
import type { Sql } from "../src/sql.js";
import { newRepo } from "./repos.js";
import { STATEMENTS_KEPT, forkSql, memorySql } from "./sqlite.js";

async function preparedWhile(run: () => Promise<void>): Promise<string[]> {
  const prepare = DatabaseSync.prototype.prepare;
  const texts: string[] = [];

  DatabaseSync.prototype.prepare = function counted(this: DatabaseSync, text: string) {
    texts.push(text);

    return prepare.call(this, text);
  };

  try {
    await run();
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }

  return texts;
}

async function preparedByRuns(sql: Sql): Promise<string[]> {
  return preparedWhile(async () => {
    for (let i = 0; i < 3; i++) await sql.execute("SELECT 0 AS n");

    for (let i = 1; i <= STATEMENTS_KEPT; i++) await sql.execute(`SELECT ${i} AS n`);

    await sql.execute("SELECT 0 AS n");
    await sql.transaction((tx) => tx.execute(`SELECT ${STATEMENTS_KEPT} AS n`));
  });
}

const preparedOnce = ["SELECT 0 AS n", ...Array.from({ length: STATEMENTS_KEPT }, (_, i) => `SELECT ${i + 1} AS n`), "SELECT 0 AS n"];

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

  it("prepares a statement's text once, and again only after 128 newer texts pushed it out", async () => {
    const sql = memorySql();

    assert.deepEqual(await preparedByRuns(sql), preparedOnce);
  });
});

describe("the workspace example's SQLite file", () => {
  it("prepares a statement's text once, and again only after 128 newer texts pushed it out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grove-prepared-"));
    const file = sqliteFile(join(dir, "db"));

    try {
      assert.deepEqual(await preparedByRuns(file.sql), preparedOnce);
    } finally {
      file.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
