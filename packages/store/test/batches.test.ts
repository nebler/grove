// Every step made of many transactions (a copy's last step, seal, gc, a push) finishes after a
// failure between any two of them: for each boundary, a fresh repository whose step fails there,
// then runs again from what the database holds.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { callBudget } from "../src/budget.js";
import { MOVE_ROWS } from "../src/connected.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { fetchInto, newRepo, push } from "./repos.js";
import { memorySql } from "./sqlite.js";

const FILES = 4500;

/** An Sql whose n-th transaction after `arm(n)` fails: it throws, and nothing of it lands. */
function killable(committed?: (rows: number) => void) {
  const inner = memorySql(committed ? { committed } : {});
  let left = 0;

  const sql: Sql = {
    execute: (q, ...p) => inner.execute(q, ...p),
    transaction: (fn) => (left > 0 && --left === 0 ? Promise.reject(new Error("killed")) : inner.transaction(fn)),
  };

  return { sql, arm: (n: number) => (left = n) };
}

interface Case {
  arm(n: number): void;
  run(): Promise<void>;
  check(): Promise<void>;
}

/**
 * For n = 1, 2, …: a fresh case whose run fails at its n-th transaction, is run again whole, and
 * checked; until a run has fewer than n transactions. Returns how many failed: each boundary.
 */
async function failAtEach(make: () => Promise<Case>): Promise<number> {
  for (let n = 1; ; n++) {
    const c = await make();
    let failed = false;

    c.arm(n);

    try {
      await c.run();
    } catch (e) {
      if (!(e instanceof Error && e.message.includes("killed"))) throw e;

      failed = true;
    }

    c.arm(0);

    if (failed) await c.run();

    await c.check();

    if (!failed) return n - 1;
  }
}

/** A repository with main (one file) and `big` (FILES more), on `sql`. */
async function withBig(sql: Sql = memorySql()) {
  const repo = await newRepo(sql);
  const { commit: main } = await repo.commit({ changes: { a: "a" }, message: "main" }, callBudget(repo.limits));
  const changes = Object.fromEntries(Array.from({ length: FILES }, (_, i) => [`f${i}`, `${i}`]));
  const { commit: big } = await repo.commit({ branch: "big", changes, message: "big" }, callBudget(repo.limits));

  return { repo, main, big };
}

/** 4,100 tags at `oid`, written directly: updateRefs would check each one's graph, slowly, for a fixture. */
async function tags(sql: Sql, oid: string) {
  await sql.execute("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4100) INSERT INTO refs SELECT 'refs/tags/t' || i, ? FROM n", oid);
}

const quarantined = async (sql: Sql) => (await sql.execute<{ n: number }>("SELECT count(*) AS n FROM quarantine"))[0]?.n;

describe("multi-batch steps resume after a failure between any two batches", () => {
  it("a copy's last step: every ref lands, and every object they reach reads by id", async () => {
    const sourceSql = memorySql();
    const source = await withBig(sourceSql);

    await tags(sourceSql, source.main);

    const failed = await failAtEach(async () => {
      const { sql, arm } = killable();
      const copy = new Repository(sql);

      await copy.init({ defaultBranch: "main" });

      return {
        arm,
        run: async () => {
          for (let c = await copy.copyFrom("src", 1); c !== null;) c = await copy.importPage(await source.repo.exportPage(c), 1, callBudget(copy.limits));
        },
        check: async () => {
          const blobs = (await copy.readTree((await copy.readCommit(source.big, callBudget(copy.limits)))?.tree ?? "", callBudget(copy.limits))) ?? [];
          const unreadable = (await Promise.all(blobs.map((e) => copy.readBlob(e.oid, callBudget(copy.limits))))).filter((b) => b === null);

          assert.equal(blobs.length, FILES);
          assert.equal((await copy.refs(callBudget(copy.limits))).size, 4102);
          assert.equal(unreadable.length, 0, "released by the first try or by its retry");
          assert.equal(await quarantined(sql), 0);
        },
      };
    });

    assert.ok(failed >= 7, `${failed} boundaries`);
  });

  it("seal: drops 4,100 refs and deletes what only they reached, whichever of its transactions fails", async () => {
    const failed = await failAtEach(async () => {
      // The most rows one of seal's transactions changed.
      const most = { on: false, rows: 0 };
      const { sql, arm } = killable((n) => (most.rows = most.on ? Math.max(most.rows, n) : most.rows));
      const { repo, main, big } = await withBig(sql);
      let fence = 1;

      await tags(sql, main);

      return {
        arm,
        run: async () => {
          most.on = true;
          await repo.seal({ readOnly: false, defaultBranchOnly: true }, fence++).finally(() => (most.on = false));
        },
        check: async () => {
          assert.ok(most.rows <= MOVE_ROWS + 10, `a transaction changed ${most.rows} rows`);
          assert.deepEqual([...(await repo.refs(callBudget(repo.limits))).keys()], ["refs/heads/main"]);
          assert.equal(await repo.readCommit(big, callBudget(repo.limits)), null);
          assert.equal((await repo.metrics()).objects, 3);
          assert.equal(await repo.needsGc(), false);
        },
      };
    });

    assert.ok(failed >= 15, `${failed} boundaries`);
  });

  it("gc: deletes a dropped branch whichever of its transactions fails", async () => {
    const failed = await failAtEach(async () => {
      const { sql, arm } = killable();
      const { repo, main, big } = await withBig(sql);

      await repo.updateRefs([{ name: "refs/heads/big", expect: big, to: null }], callBudget(repo.limits));

      return {
        arm,
        run: async () => {
          const gc = await repo.gc();

          assert.ok("deleted" in gc);
        },
        check: async () => {
          assert.equal((await repo.metrics()).objects, 3);
          assert.equal(await repo.needsGc(), false);
          assert.equal((await fetchInto(repo, [main])).objects, 3);
        },
      };
    });

    assert.ok(failed >= 12, `${failed} boundaries`);
  });

  it("a push of several object batches: git's retry lands it whichever transaction failed, and gc then deletes nothing", async () => {
    const git = new Git();

    try {
      for (const f of ["a", "b", "c"]) git.write(f, randomBytes(5 << 20));

      const tip = git.commit("15 MiB that doesn't compress");

      const failed = await failAtEach(async () => {
        const { sql, arm } = killable();
        const repo = await newRepo(sql);

        return {
          arm,
          run: async () => {
            // A retry after the ref moved (a failure after the move) finds it there, as git would.
            if ((await repo.refs(callBudget(repo.limits))).get("refs/heads/main") === tip) return;

            const r = await push(git, repo, ["main"]);

            if (r.unpack !== "ok") throw new Error(r.unpack);
          },
          check: async () => {
            const gc = await repo.gc();

            assert.ok("deleted" in gc && gc.deleted === 0, JSON.stringify(gc));
            assert.equal((await repo.metrics()).objects, 5);
            git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
          },
        };
      });

      assert.ok(failed >= 3, `${failed} boundaries`);
    } finally {
      git.remove();
    }
  });

  it("refuses a fence that isn't a positive integer: NaN would pass every comparison", async () => {
    const repo = await newRepo();

    for (const fence of [Number.NaN, 0, 1.5]) await assert.rejects(repo.copyFrom("src", fence), /not a fence/);
  });
});
