import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { describe, it } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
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

setFlagsFromString("--expose-gc");

// SAFETY: with --expose-gc set, a new context's global gc is V8's collector, a function of no arguments.
const collect = runInNewContext("gc") as () => void;

async function blobBytesKeptAfterCommits(sql: Sql): Promise<number> {
  const prepare = DatabaseSync.prototype.prepare;
  const prepared: WeakRef<StatementSync>[] = [];

  DatabaseSync.prototype.prepare = function watched(this: DatabaseSync, text: string) {
    const statement = prepare.call(this, text);

    prepared.push(new WeakRef(statement));

    return statement;
  };

  try {
    const repo = await newRepo(sql);

    for (let files = 1; files <= 4; files++) {
      await repo.commit({ expect: "any", changes: Object.fromEntries(Array.from({ length: files }, (_, n) => [`file${n}`, randomBytes(1 << 20)])), message: "blobs" });
    }
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }

  await new Promise(setImmediate);
  collect();

  const kept = prepared.flatMap((ref) => [...(ref.deref()?.expandedSQL ?? "").matchAll(/x'([0-9a-f]*)'/gi)]);

  return kept.reduce((n, [, hex]) => n + (hex?.length ?? 0) / 2, 0);
}

async function preparedAroundSchemaChanges(sql: Sql): Promise<{ prepared: string[]; columns: string[][] }> {
  const columns: string[][] = [];
  const selectAll = async (s: Sql) => void columns.push(Object.keys((await s.execute("SELECT * FROM shape"))[0] ?? {}));

  const prepared = await preparedWhile(async () => {
    await sql.execute("CREATE TABLE shape (a INTEGER)");
    await sql.execute("INSERT INTO shape VALUES (1)");
    await selectAll(sql);
    await sql.execute("ALTER TABLE shape ADD COLUMN b INTEGER DEFAULT 2");
    await selectAll(sql);
    await selectAll(sql);
    await assert.rejects(sql.transaction(async (tx) => {
      await tx.execute("ALTER TABLE shape ADD COLUMN c INTEGER DEFAULT 3");
      await selectAll(tx);
      throw new Error("undone");
    }), /undone/);
    await selectAll(sql);
  });

  return { prepared, columns };
}

const preparedAfterSchemaChanges = {
  prepared: [
    "CREATE TABLE shape (a INTEGER)", "INSERT INTO shape VALUES (1)", "SELECT * FROM shape",
    "ALTER TABLE shape ADD COLUMN b INTEGER DEFAULT 2", "SELECT * FROM shape",
    "ALTER TABLE shape ADD COLUMN c INTEGER DEFAULT 3", "SELECT * FROM shape", "SELECT * FROM shape",
  ],
  columns: [["a"], ["a", "b"], ["a", "b"], ["a", "b", "c"], ["a", "b"]],
};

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

  it("keeps no statement that bound a file's bytes: after four commits of 1 to 4 files of 1 MiB and a collection, the statements it holds keep no blob", async () => {
    assert.equal(await blobBytesKeptAfterCommits(memorySql()), 0);
  });

  it("prepares every statement again after one that changes the schema, and after a rollback, which can undo one: SELECT * sees the columns ALTER TABLE added and the rollback dropped", async () => {
    assert.deepEqual(await preparedAroundSchemaChanges(memorySql()), preparedAfterSchemaChanges);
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

  it("keeps no statement that bound a file's bytes: after four commits of 1 to 4 files of 1 MiB and a collection, the statements it holds keep no blob", async () => {
    const file = sqliteFile(":memory:");

    try {
      assert.equal(await blobBytesKeptAfterCommits(file.sql), 0);
    } finally {
      file.close();
    }
  });

  it("prepares every statement again after one that changes the schema, and after a rollback, which can undo one: SELECT * sees the columns ALTER TABLE added and the rollback dropped", async () => {
    const file = sqliteFile(":memory:");

    try {
      assert.deepEqual(await preparedAroundSchemaChanges(file.sql), preparedAfterSchemaChanges);
    } finally {
      file.close();
    }
  });
});
