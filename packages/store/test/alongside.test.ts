import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Admission } from "../src/admission.js";
import type { CommitOptions, Committed } from "../src/commit.js";
import { ConflictError, InputError } from "../src/errors.js";
import { Repository } from "../src/repository.js";
import type { Sql, SqlValue } from "../src/sql.js";
import { newRepo } from "./repos.js";
import { gated, memorySql } from "./sqlite.js";

const PROD_LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

const shown = (v: SqlValue) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v);

async function everyRow(sql: Sql): Promise<Record<string, string[]>> {
  const tables = await sql.execute<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const out: Record<string, string[]> = {};

  for (const { name } of tables) {
    const rows = await sql.execute(`SELECT * FROM "${name}"`);

    out[name] = rows.map((r) => JSON.stringify(Object.entries(r).map(([k, v]) => [k, shown(v)]))).sort();
  }

  return out;
}

type Handle = Parameters<NonNullable<CommitOptions["alongside"]>>[0];

async function hosted(sql = memorySql(), through: Sql = sql): Promise<{ sql: Sql; repo: Repository; first: Committed }> {
  const repo = await newRepo(through);

  await sql.execute("CREATE TABLE host_notes (commit_id TEXT, note TEXT)");

  const first = await repo.commit({ expect: null, changes: { "a.txt": "a\n" }, message: "first" });

  return { sql, repo, first };
}

const notes = async (sql: Sql) => (await sql.execute<{ commit_id: string; note: string }>("SELECT commit_id, note FROM host_notes")).map((r) => [r.commit_id, r.note]);

const note = (text: string) => async (tx: Handle, { commit }: Committed) => void (await tx.execute("INSERT INTO host_notes VALUES (?, ?)", commit, text));

describe("a commit inside the host's transaction", () => {
  it("lands with the host's rows, which see the new commit's id", async () => {
    const { sql, repo, first } = await hosted();
    const second = await repo.commit({ expect: first.commit, changes: { "b.txt": "b\n" }, message: "second" }, { alongside: note("written with b") });

    assert.deepEqual({ rows: await notes(sql), main: await repo.resolve("main"), b: Buffer.from((await repo.read("main", "b.txt")) ?? []).toString() }, {
      rows: [[second.commit, "written with b"]],
      main: second.commit,
      b: "b\n",
    });
  });

  it("whose host's part throws leaves every table as it was: no object, no quarantine row, no ref change and none of the host's rows", async () => {
    const { sql, repo, first } = await hosted();
    const before = await everyRow(sql);

    const failing = async (tx: Handle, done: Committed) => {
      await note("half")(tx, done);
      throw new Error("the host changed its mind");
    };

    await assert.rejects(repo.commit({ expect: first.commit, changes: { "b.txt": "b\n" }, message: "second" }, { alongside: failing }), /the host changed its mind/);
    assert.deepEqual(await everyRow(sql), before);
  });

  it("whose expected tip moved runs no part of the host's", async () => {
    const { sql, repo, first } = await hosted();
    const ran: string[] = [];

    await repo.commit({ expect: first.commit, changes: { "b.txt": "b\n" }, message: "moved it" });
    await assert.rejects(repo.commit({ expect: first.commit, changes: { "c.txt": "c\n" }, message: "stale" }, { alongside: async () => void ran.push("ran") }), ConflictError);
    assert.deepEqual({ ran, rows: await notes(sql) }, { ran: [], rows: [] });
  });

  it("whose ref move the check refuses runs no part of the host's: a .gitmodules git fsck --strict refuses", async () => {
    const { sql, repo, first } = await hosted();
    const ran: string[] = [];
    const gitmodules = '[submodule "x"]\n\tpath = x\n\turl = --upload-pack=evil\n';

    await assert.rejects(repo.commit({ expect: first.commit, changes: { ".gitmodules": gitmodules }, message: "bad" }, { alongside: async () => void ran.push("ran") }), InputError);
    assert.deepEqual({ ran, rows: await notes(sql), main: await repo.resolve("main") }, { ran: [], rows: [], main: first.commit });
  });

  it("lends a handle that has no transaction and refuses a statement once the host's part has settled: a row inserted through it after the commit returned is not stored", async () => {
    const { sql, repo, first } = await hosted();
    const kept: Handle[] = [];

    await repo.commit({ expect: first.commit, changes: { "b.txt": "b\n" }, message: "second" }, { alongside: async (tx) => void kept.push(tx) });

    const late = await Promise.all(kept.map((tx) => tx.execute("INSERT INTO host_notes VALUES ('late', 'late')").then(() => "stored", (e: Error) => e.message)));

    assert.deepEqual({ keys: kept.map((tx) => Object.keys(tx)), late, rows: await notes(sql) }, {
      keys: [["execute"]],
      late: ["the handle a commit lent its alongside is closed: the host's part has settled"],
      rows: [],
    });
  });

  it("waits, before its transaction ends, for a statement the host's part started and did not await: the row lands with the commit, before the commit returns", async () => {
    const sql = memorySql();
    const paused = gated(sql, (q) => q.startsWith("INSERT INTO host_notes"));
    const { repo, first } = await hosted(sql, paused.sql);
    const events: string[] = [];
    const started: Promise<void>[] = [];

    const unawaited = async (tx: Handle, { commit }: Committed) => void started.push(tx.execute("INSERT INTO host_notes VALUES (?, ?)", commit, "unawaited").then(() => void events.push("statement")));

    const committing = repo.commit({ expect: first.commit, changes: { "b.txt": "b\n" }, message: "second" }, { alongside: unawaited }).then((c) => (events.push("committed"), c));

    await paused.reached;
    await new Promise((r) => setImmediate(r));
    events.push("released");
    paused.release();

    const second = await committing;

    await Promise.all(started);
    assert.deepEqual({ events, rows: await notes(sql) }, { events: ["released", "statement", "committed"], rows: [[second.commit, "unawaited"]] });
  });

  it("whose host's part started a statement that failed leaves every table as it was, whether the part awaited it, awaited it and caught its error, or did neither", async () => {
    const { sql, repo, first } = await hosted();
    const before = await everyRow(sql);
    const failing = (tx: Handle) => tx.execute("INSERT INTO host_notes (missing) VALUES (1)");

    const parts = {
      awaited: async (tx: Handle) => void (await failing(tx)),
      caught: async (tx: Handle, done: Committed) => {
        await failing(tx).catch(() => undefined);
        await note("after the failure")(tx, done);
      },
      unawaited: async (tx: Handle, done: Committed) => {
        void failing(tx);
        await note("beside the failure")(tx, done);
      },
    };

    for (const [name, alongside] of Object.entries(parts)) {
      await assert.rejects(repo.commit({ expect: first.commit, changes: { "b.txt": "b\n" }, message: "second" }, { alongside }), /no column named missing/, name);
      assert.deepEqual(await everyRow(sql), before, name);
    }
  });

  it("refuses at once a call the host's part makes on the repository, where the call would wait for the commit and the commit for the call, and takes calls again after", { timeout: 60_000 }, async () => {
    const { sql, repo, first } = await hosted();
    const before = await everyRow(sql);

    const calls = {
      read: async () => void (await repo.read("main", "a.txt")),
      commit: async () => void (await repo.commit({ expect: first.commit, changes: { "c.txt": "c\n" }, message: "nested" })),
      exportFiles: async () => void (await repo.exportFiles("main")),
    };

    for (const [name, call] of Object.entries(calls)) {
      await assert.rejects(repo.commit({ expect: first.commit, changes: { "b.txt": "b\n" }, message: "second" }, { alongside: call }), /from inside a commit's alongside/, name);
      assert.deepEqual(await everyRow(sql), before, name);
    }

    const later: Promise<string | null>[] = [];
    const outside = Promise.withResolvers<void>();
    const inside = Promise.withResolvers<void>();

    const committing = repo.commit({ expect: first.commit, changes: { "b.txt": "b\n" }, message: "second" }, { alongside: async () => {
      later.push(outside.promise.then(() => repo.resolve("main")));
      inside.resolve();
      await new Promise((r) => setImmediate(r));
    } });

    await inside.promise;

    const beside = repo.resolve("main");
    const second = await committing;

    outside.resolve();
    assert.deepEqual([await beside, ...(await Promise.all(later))], [second.commit, second.commit]);
  });

  it("refuses a clear and a seal the host's part asks for, and a gc still runs after", { timeout: 60_000 }, async () => {
    const { repo, first } = await hosted();
    const calls = [() => repo.clear(), async () => void (await repo.seal({ readOnly: true, defaultBranchOnly: false }))];

    for (const call of calls) {
      await assert.rejects(repo.commit({ expect: first.commit, changes: { "b.txt": "b\n" }, message: "second" }, { alongside: call }), /from inside a commit's alongside/);
      assert.ok("deleted" in await repo.gc(1_000));
    }

    assert.equal(await repo.resolve("main"), first.commit);
  });

  it("holds the repository's lock while the host's part runs: a gc then defers, and runs once the commit is done", async () => {
    const { repo, first } = await hosted();
    const inside = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();

    const slow = async () => {
      inside.resolve();
      await finish.promise;
    };

    const committing = repo.commit({ expect: first.commit, changes: { "b.txt": "b\n" }, message: "second" }, { alongside: slow });

    await inside.promise;

    const during = await repo.gc(10);

    finish.resolve();
    await committing;

    assert.deepEqual({ during, after: "deferred" in (await repo.gc(10)) }, { during: { deferred: "requests under way" }, after: false });
  });

  it("holds the commit's admission while the host's part runs, all it was granted, and gives it back after", async () => {
    const admission = new Admission(1 << 30);
    const repo = new Repository(memorySql(), { limits: PROD_LIMITS, admission });
    const granted: number[] = [];
    const tryEnter = admission.tryEnter.bind(admission);
    let during = 0;

    admission.tryEnter = (bytes) => (granted.push(bytes), tryEnter(bytes));

    await repo.init({ defaultBranch: "main" });
    await repo.commit({ expect: "any", changes: { "a.txt": "a\n" }, message: "hosted" }, { alongside: async () => void (during = admission.used) });

    assert.deepEqual({ during, after: admission.used }, { during: granted.reduce((a, b) => a + b, 0), after: 0 });
    assert.equal(granted.length, 1);
  });
});
