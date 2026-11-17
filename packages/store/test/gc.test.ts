// A push or a gc stopped or overlapping at each of their steps: what is left, and what recovers it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { callBudget } from "../src/budget.js";
import type { Sql } from "../src/sql.js";
import { fetchInto, newRepo, push, source, text } from "./repos.js";
import { memorySql } from "./sqlite.js";

describe("Repository: crashes and gc", () => {
  it("a push killed between its objects and its refs: its mark is on disk; a restart turns it into a gc that clears it", async () => {
    const git = source();
    const sql = memorySql();

    let reached = () => {};

    const atHook = new Promise<void>((r) => {
      reached = r;
    });

    // The process dies here: the push never goes on, so nothing after this point runs.
    const dying = await newRepo(sql, { beforeRefUpdate: async () => {
      reached();
      await new Promise<never>(() => {});
    } });

    try {
      await push(git, await newRepo(sql), ["main=main~1"]);

      const before = await dying.refs(callBudget(dying.limits));

      void push(git, dying, ["main"]);
      await atHook;
      assert.equal((await sql.execute("SELECT 1 FROM meta WHERE k = 'pushStarted'")).length, 1);

      const restarted = await newRepo(sql);

      assert.deepEqual(await restarted.refs(callBudget(restarted.limits)), before);
      assert.equal(await restarted.needsGc(), true);
      // Repeatable until a gc completes: a host that crashed before scheduling it asks again.
      assert.equal(await restarted.needsGc(), true);

      const gc = await restarted.gc();

      assert.ok("deleted" in gc && gc.deleted === 3, JSON.stringify(gc));
      assert.equal(await restarted.needsGc(), false);

      const main1 = git.run("rev-parse", "main~1");

      git.verifyPack((await fetchInto(restarted, [main1])).pack, main1);
    } finally {
      git.remove();
    }
  });

  it("a push that throws between its objects and its refs leaves the refs and marks the repository for gc", async () => {
    const git = source();
    const sql = memorySql();
    const failing = await newRepo(sql, { beforeRefUpdate: async () => Promise.reject(new Error("database gone")) });

    try {
      await push(git, await newRepo(sql), ["main=main~1"]);
      await assert.rejects(push(git, failing, ["main"]).then(() => undefined), /database gone/);
      assert.equal(await failing.needsGc(), true);
      assert.ok("deleted" in (await failing.gc()));
      assert.equal(await failing.needsGc(), false);
    } finally {
      git.remove();
    }
  });

  it("gc gives up when a ref moves while it marks, and deletes nothing the move needs", async () => {
    const inner = memorySql();
    let release = () => {};
    let marked = () => {};

    const marking = new Promise<void>((r) => {
      marked = r;
    });

    // Holds gc after its marking (its last read is of the deltas) until a commit has begun.
    const sql: Sql = {
      transaction: (fn) => inner.transaction(fn),
      execute: async (query, ...params) => {
        if (query.startsWith("SELECT oid, size AS size FROM deltas")) {
          marked();
          await new Promise<void>((r) => {
            release = r;
          });
        }

        return inner.execute(query, ...params);
      },
    };

    const repo = await newRepo(sql);
    const { commit: a } = await repo.commit({ changes: { a: "1" }, message: "1" }, callBudget(repo.limits));

    await repo.updateRefs([{ name: "refs/heads/main", expect: a, to: null }], callBudget(repo.limits));

    const racing = repo.gc();

    await marking;

    // The commit reuses the blob of `a`, which gc marked dead.
    const { commit: b } = await repo.commit({ changes: { b: "1" }, message: "2" }, callBudget(repo.limits));

    release();
    assert.deepEqual(await racing, { deferred: "a ref moved or a read began during gc" });
    assert.equal(text(await repo.read(b, "b", callBudget(repo.limits))), "1");
  });

  it("a push that begins while gc marks lands whole: gc deletes nothing while it is under way", async () => {
    const git = source();
    const inner = memorySql();
    let release = () => {};
    let marked = () => {};
    let stored = () => {};
    let gcDone = () => {};

    const marking = new Promise<void>((r) => {
      marked = r;
    });

    const storedAll = new Promise<void>((r) => {
      stored = r;
    });

    const gcOver = new Promise<void>((r) => {
      gcDone = r;
    });

    // Holds gc after it walked what the refs reach and before it lists every object.
    const sql: Sql = {
      transaction: (fn) => inner.transaction(fn),
      execute: async (query, ...params) => {
        if (query.startsWith("SELECT oid, size AS size FROM objects")) {
          marked();
          await new Promise<void>((r) => {
            release = r;
          });
        }

        return inner.execute(query, ...params);
      },
    };

    // The push stores its objects while gc is held, then waits for gc to end before its refs move.
    const repo = await newRepo(sql, { beforeRefUpdate: async () => {
      stored();
      await gcOver;
    } });

    try {
      await push(git, await newRepo(sql), ["main=main~1"]);

      const racing = repo.gc();

      await marking;

      const pushing = push(git, repo, ["next=main"]);

      await storedAll;
      release();
      assert.deepEqual(await racing, { deferred: "a push is under way" });
      gcDone();

      const result = await pushing;

      assert.ok(result.results.every((r) => r.ok), JSON.stringify(result.results));
      git.verifyPack((await fetchInto(repo, [git.run("rev-parse", "main")])).pack, git.run("rev-parse", "main"));
    } finally {
      git.remove();
    }
  });
});

