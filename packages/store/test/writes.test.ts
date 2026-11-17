// The file API's writes against what can land beside them (an emptying), and what
// they keep of what they touch.
import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LimitError, ReadOnlyError } from "../src/errors.js";
import { Repository } from "../src/repository.js";
import { unlimited } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { newRepo, push, source, text } from "./repos.js";
import { failing, memorySql, spied } from "./sqlite.js";

describe("writes", () => {
  it("a clear asked for during a write waits for it, empties what it wrote, and every write after it is refused", async () => {
    const inner = memorySql();
    let before: (() => void) | null = null;

    // Runs `before` (the clear) right before the next transaction a write opens.
    const sql: Sql = {
      execute: (q, ...p) => inner.execute(q, ...p),
      transaction: async (fn) => {
        const f = before;

        before = null;
        f?.();

        return inner.transaction(fn);
      },
    };

    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ changes: { a: "1" }, message: "1" });
    let clearing: Promise<void> = Promise.resolve();

    before = () => void (clearing = repo.clear());
    await repo.commit({ changes: { b: "during the clear" }, message: "2" });
    await clearing;
    assert.deepEqual(await repo.refs(), new Map());
    assert.equal((await repo.metrics()).objects, 0);
    await assert.rejects(repo.commit({ changes: { c: "after" }, message: "3" }), ReadOnlyError);
    await assert.rejects(repo.updateRefs([{ name: "refs/heads/x", expect: null, to: commit }]), ReadOnlyError);
  });

  it("a commit keeps an executable file executable, and reads, logs and diffs at an annotated tag's name", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      git.write("run.sh", "#!/bin/sh\n");
      chmodSync(join(git.dir, "run.sh"), 0o755);
      git.commit("executable");
      git.run("tag", "-a", "v2", "-m", "v2");
      await push(git, repo, ["main", "refs/tags/v1=v1", "refs/tags/v2=v2"]);
      await repo.commit({ changes: { "run.sh": "#!/bin/sh\necho hi\n", "README.md": "new" }, message: "edit" });

      assert.equal((await repo.stat("main", "run.sh"))?.mode, "100755");
      assert.equal((await repo.stat("main", "README.md"))?.mode, "100644");
      assert.equal(text(await repo.read("v1", "README.md")), "hello again\n");
      assert.equal(text(await repo.read("refs/tags/v2", "run.sh")), "#!/bin/sh\n");
      assert.deepEqual((await repo.log("v2", {})).map((c) => c.message), ["executable\n", "second\n", "first\n"]);
      assert.deepEqual(await repo.diff("v1", "v2"), [{ path: "run.sh", status: "added" }]);
    } finally {
      git.remove();
    }
  });

  it("a refused commit keeps what checking it learned: a blob is parsed as .gitmodules once, however often it is refused", async () => {
    let parsed = 0;
    const sql = spied(memorySql(), (q) => void (parsed += q.startsWith("INSERT OR REPLACE INTO special") ? 1 : 0));
    const repo = await newRepo(sql);
    const bad = `[submodule "../../hooks"]\npath = x\nurl = https://x/y\n`;

    await repo.commit({ changes: { plain: bad }, message: "plain" });

    for (let i = 0; i < 3; i++) await assert.rejects(repo.commit({ changes: { ".gitmodules": bad }, message: "bad" }), /commit refused/);

    assert.equal(parsed, 1);
    assert.equal((await repo.log("main", {})).length, 1);
    assert.equal(await repo.needsGc(), true, "the refused commit's objects wait for gc");
  });

  it("a push whose refs moved stays a success when settling its mark fails", async () => {
    const repo = await newRepo(failing(memorySql(), "SELECT 1 FROM quarantine"));
    const git = source();
    const r = await push(git, repo, ["main"]);

    assert.equal(r.unpack, "ok");
    assert.ok(r.results.every((x) => x.ok));
    assert.equal(await repo.resolve("main"), git.run("rev-parse", "main"));
    git.remove();
  });

  it("a commit that deletes a path and writes under it is refused in either key order", async () => {
    const repo = await newRepo();

    await repo.commit({ changes: { "a/b": "x" }, message: "a/b" });

    for (const changes of [{ a: null, "a/c": "y" }, { "a/c": "y", a: null }, { 1: null, "1/c": "y" }]) {
      await assert.rejects(repo.commit({ changes, message: "both" }), /deleted and .* written under it/);
    }
  });

  it("a repository made when fetches pinned loses the pins' tables on migrate, and still fetches", async () => {
    const sql = memorySql();

    await sql.execute("CREATE TABLE exports (id TEXT PRIMARY KEY, roots TEXT NOT NULL, expires INTEGER NOT NULL)");
    await sql.execute("CREATE TABLE pinned (id TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY (id, oid))");

    const repo = new Repository(sql, { limits: unlimited });

    await repo.init({ defaultBranch: "main" });

    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" });

    assert.equal((await repo.send([commit], [], { ofs: true, thin: false })).objects, 3);
    assert.deepEqual(await sql.execute("SELECT name FROM sqlite_master WHERE name IN ('exports', 'pinned')"), []);
  });

  it("every object the file API makes fits the per-file limit, as a push's and a clone's must: a 40 MiB message is refused, and nothing lands", async () => {
    const repo = await newRepo();

    await assert.rejects(repo.commit({ changes: { a: "a" }, message: "m".repeat(40 << 20) }), (e) => e instanceof LimitError && /commit is over the limit of 32 MiB per object/.test(e.message));
    assert.deepEqual(await repo.refs(), new Map());
    assert.equal((await repo.metrics()).objects, 0);
  });

  it("a directory the file API grows to the per-file limit refuses the commit that would pass it, and the repository still clones whole", async () => {
    const limits = { ...unlimited, maxFileBytes: 64 << 10 };
    const repo = new Repository(memorySql(), { limits });
    let refused: unknown;

    await repo.init({ defaultBranch: "main" });

    for (let i = 0; refused === undefined && i < 20; i++) {
      const changes = Object.fromEntries(Array.from({ length: 500 }, (_, j) => [`d/f${i}-${j}`, "x"]));

      try {
        await repo.commit({ changes, message: String(i) });
      } catch (e) {
        refused = e;
      }
    }

    assert.ok(refused instanceof LimitError && /a directory's tree of \d+ entries is over the limit/.test(refused.message), String(refused));

    const clone = new Repository(memorySql(), { limits });

    await clone.init({ defaultBranch: "main" });
    await clone.unbundle(await repo.bundle());
    assert.deepEqual(await clone.refs(), await repo.refs());
  });
});
