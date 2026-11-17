// Every step made of many transactions (gc, a push) finishes after a
// failure between any two of them: for each boundary, a fresh repository whose step fails there,
// then runs again from what the database holds.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { callBudget } from "../src/budget.js";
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

describe("multi-batch steps resume after a failure between any two batches", () => {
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
});
