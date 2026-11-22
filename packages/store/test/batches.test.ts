import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { fetchInto, newRepo, push } from "./repos.js";
import { memorySql } from "./sqlite.js";

const FILES = 4500;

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

async function withBig(sql: Sql = memorySql()) {
  const repo = await newRepo(sql);
  const { commit: main } = await repo.commit({ changes: { a: "a" }, message: "main" });
  const changes = Object.fromEntries(Array.from({ length: FILES }, (_, i) => [`f${i}`, `${i}`]));
  const { commit: big } = await repo.commit({ branch: "big", changes, message: "big" });

  return { repo, main, big };
}

describe("multi-batch steps resume after a failure between any two batches", () => {
  it("gc: deletes a dropped branch whichever of its transactions fails", async () => {
    const failed = await failAtEach(async () => {
      const { sql, arm } = killable();
      const { repo, main, big } = await withBig(sql);

      await repo.updateRefs([{ name: "refs/heads/big", expect: big, to: null }]);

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

  it("gc removes both batches of dangling deltas whichever transaction fails", async () => {
    const atFailure: { marker: number; quarantined: number; deltas: number }[] = [];

    const failed = await failAtEach(async () => {
      const { sql, arm } = killable();
      const repo = await newRepo(sql);
      const changes = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`f${i}`, `live ${i}`]));
      const { commit: main } = await repo.commit({ changes, message: "main" });
      const base = "63d8dbd40c23542e740659a7168a0ce3138ea748";

      await sql.execute("INSERT INTO deltas (oid, base, size, z) SELECT oid, ?, 0, X'' FROM objects WHERE type = 'blob'", base);

      const { commit: branch } = await repo.commit({ branch: "gone", changes: { a: "b" }, message: "gone" });

      await repo.updateRefs([{ name: "refs/heads/gone", expect: branch, to: null }]);
      await sql.execute("INSERT INTO quarantine (oid) VALUES (?)", base);
      await sql.execute("DELETE FROM meta WHERE k = 'gcNeeded'");

      return {
        arm,
        run: async () => {
          try {
            assert.ok("deleted" in await repo.gc());
          } catch (e) {
            const [state] = await sql.execute<{ marker: number; quarantined: number; deltas: number }>(`SELECT
              (SELECT count(*) FROM meta WHERE k = 'gcNeeded') AS marker,
              (SELECT count(*) FROM quarantine) AS quarantined,
              (SELECT count(*) FROM deltas) AS deltas`);

            assert.ok(state);
            atFailure.push({ ...state });
            assert.equal(await repo.needsGc(), true);
            throw e;
          }
        },
        check: async () => {
          assert.deepEqual(await sql.execute("SELECT oid, base FROM deltas"), []);
          assert.deepEqual(await repo.refs(), new Map([["refs/heads/main", main]]));
          assert.equal(await repo.needsGc(), false);
        },
      };
    });

    assert.equal(failed, 6);
    assert.deepEqual(atFailure, [
      { marker: 0, quarantined: 1, deltas: 501 },
      { marker: 1, quarantined: 1, deltas: 501 },
      { marker: 1, quarantined: 3, deltas: 501 },
      { marker: 1, quarantined: 0, deltas: 501 },
      { marker: 1, quarantined: 0, deltas: 1 },
      { marker: 1, quarantined: 0, deltas: 0 },
    ]);
  });

  it("a push of several object batches: git's retry lands it whichever transaction failed, and gc then deletes the abandoned copy alone", async () => {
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
            if ((await repo.refs()).get("refs/heads/main") === tip) return;

            const r = await push(git, repo, ["main"]);

            if (r.unpack !== "ok") throw new Error(`killed: ${r.unpack}`);
          },
          check: async () => {
            const [abandoned] = await sql.execute<{ n: number }>("SELECT count(*) AS n FROM located l JOIN packs p ON p.id = l.pack WHERE p.state <> 'live'");
            const gc = await repo.gc();

            assert.ok("deleted" in gc && gc.deleted === abandoned?.n, JSON.stringify(gc));
            assert.deepEqual((await sql.execute<{ state: string }>("SELECT state FROM packs")).map((p) => p.state), ["live"]);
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

  it("gc of an amended, force-pushed history, killed at each of its transactions and run again: every live delta stays readable, however far down its chain the dead base was, and the clone is whole", async () => {
    const git = new Git();

    try {
      for (let i = 0; i < 12; i++) {
        const text = Array.from({ length: 3000 + 40 * i }, (_, k) => `line ${k} of a file whose lines are edited one at a time`);

        for (let j = 0; j <= i; j++) text[j * 250] = `edited in version ${j}`;

        git.write("big.txt", `${text.join("\n")}\n`);
        git.commit(`c${i}`);
      }

      const first = git.pack(["main"], "--delta-base-offset");
      const old = git.run("rev-parse", "main");

      git.write("big.txt", "amended\n");
      git.run("commit", "-q", "-a", "--amend", "-m", "amended");

      const tip = git.run("rev-parse", "main");
      const second = git.pack(["main", `^${old}~1`], "--delta-base-offset");

      const failed = await failAtEach(async () => {
        const { sql, arm } = killable();
        const repo = await newRepo(sql);

        await repo.receive(first, [{ name: "refs/heads/main", expect: null, to: old }]);
        await repo.receive(second, [{ name: "refs/heads/main", expect: old, to: tip }]);

        return {
          arm,
          run: async () => {
            assert.ok("deleted" in await repo.gc());
          },
          check: async () => {
            assert.equal(await repo.needsGc(), false);

            for (let k = 0; k < 12; k++) {
              const commit = git.run("rev-parse", `main~${k}`);

              assert.deepEqual(await repo.read(commit, "big.txt"), git.bytes(Buffer.alloc(0), "show", `${commit}:big.txt`), `main~${k}`);
            }

            git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
          },
        };
      });

      assert.ok(failed >= 4, `${failed} boundaries`);
    } finally {
      git.remove();
    }
  });
});
