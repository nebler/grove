import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deletePack, putLocated } from "../src/packs.js";
import type { Sql } from "../src/sql.js";
import { failAtEach, killable } from "./batch-failures.js";
import { Git } from "./oracle.js";
import { dbOf, editedVersions, fetchInto, growingVersions, newRepo, push, readsAsGitDoes } from "./repos.js";
import { memorySql } from "./sqlite.js";

const FILES = 4500;

async function withBig(sql: Sql = memorySql()) {
  const repo = await newRepo(sql);
  const { commit: main } = await repo.commit({ expect: "any", changes: { a: "a" }, message: "main" });
  const changes = Object.fromEntries(Array.from({ length: FILES }, (_, i) => [`f${i}`, `${i}`]));
  const { commit: big } = await repo.commit({ expect: "any", branch: "big", changes, message: "big" });

  return { repo, main, big };
}

describe("multi-batch steps resume after a failure between any two batches", () => {
  it("a failed pack deletion leaves an unchecked commit quarantined until gc retries", async () => {
    const git = new Git();

    try {
      const main = git.commit("empty");

      git.write("missing", "omitted from pack");

      const tip = git.commit("unchecked");
      const blob = git.run("rev-parse", "HEAD:missing");
      const ids = [main, git.run("rev-parse", "HEAD~1^{tree}"), tip, git.run("rev-parse", "HEAD^{tree}")];
      const pack = git.bytes(Buffer.from(ids.join("\n") + "\n"), "pack-objects", "--stdout");
      const sql = memorySql();
      const repo = await newRepo(sql);
      const name = "refs/heads/try";

      await repo.receive(pack, [{ name: "refs/heads/main", expect: null, to: main }]);
      await sql.execute("CREATE TRIGGER stop BEFORE DELETE ON located BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
      await assert.rejects(repo.gc(), /interrupted/);
      await sql.execute("DROP TRIGGER stop");
      assert.deepEqual(await repo.updateRefs([{ name, expect: null, to: tip }]), {
        results: [{ name, ok: false, reason: `missing blob ${blob}` }], moved: [],
      });
      await repo.gc();
      assert.deepEqual([await repo.refs(), await repo.needsGc()], [new Map([["refs/heads/main", main]]), false]);
      git.verifyPack((await fetchInto(repo, [main])).pack, main);
    } finally {
      git.remove();
    }
  });

  it("gc: deletes a dropped branch whichever of its transactions fails", async () => {
    const failed = await failAtEach(async () => {
      const { sql, arm } = killable();
      const { repo, main, big } = await withBig(sql);

      await repo.updateRefs([{ name: "refs/heads/big", expect: big, to: null }]);

      return {
        sql,
        arm,
        run: async (repo) => {
          const gc = await repo.gc();

          assert.ok("deleted" in gc);
        },
        whole: async (repo) => {
          assert.equal((await fetchInto(repo, [main])).objects, 3);
        },
        check: async (repo) => {
          assert.equal((await repo.metrics()).objects, 3);
          assert.equal(await repo.needsGc(), false);
          assert.equal((await fetchInto(repo, [main])).objects, 3);
        },
      };
    });

    assert.ok(failed >= 12, `${failed} boundaries`);
  });

  it("gc of an amended, force-pushed history, killed at each of its transactions and run again: every live delta stays readable, however far down its chain the dead base was, and the clone is whole", async () => {
    const git = new Git();

    try {
      editedVersions(git, "big.txt", 12);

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
          sql,
          arm,
          run: async (fresh) => {
            assert.ok("deleted" in await fresh.gc());
          },
          whole: (fresh) => readsAsGitDoes(fresh, git, "big.txt", 12),
          check: async (fresh) => {
            assert.equal(await fresh.needsGc(), false);
            await readsAsGitDoes(fresh, git, "big.txt", 12);
            git.verifyPack((await fetchInto(fresh, [tip])).pack, tip);
          },
        };
      });

      assert.ok(failed >= 4, `${failed} boundaries`);
    } finally {
      git.remove();
    }
  });

  it("gc of a branch moved back one commit, killed at each of its transactions and run again: every version stays readable, and no more than two are stored whole", async () => {
    const git = new Git();

    try {
      growingVersions(git, "f", 8);

      const old = git.run("rev-parse", "main");
      const tip = git.run("rev-parse", "main~1");

      const failed = await failAtEach(async () => {
        const { sql, arm } = killable();
        const repo = await newRepo(sql);

        await push(git, repo, [`main=${old}`]);
        await repo.moveBranch("main", { expect: old, to: tip });
        git.run("reset", "-q", "--hard", tip);

        return {
          sql,
          arm,
          run: async (fresh) => {
            assert.ok("deleted" in await fresh.gc());
          },
          whole: (fresh) => readsAsGitDoes(fresh, git, "f", 7),
          check: async (fresh) => {
            assert.equal(await fresh.needsGc(), false);
            await readsAsGitDoes(fresh, git, "f", 7);
            git.verifyPack((await fetchInto(fresh, [tip])).pack, tip);

            const [loose] = await sql.execute<{ n: number }>("SELECT count(*) AS n FROM objects WHERE type = 'blob'");

            assert.ok((loose?.n ?? 0) <= 2, `${loose?.n} versions stored whole`);
          },
        };
      });

      assert.ok(failed >= 8, `${failed} boundaries`);
    } finally {
      git.remove();
    }
  });

  it("a deletePack killed after its third transaction leaves its pack in quarantine with the rest of its rows, and the next gc deletes it whole while every live object still reads as git's", async () => {
    const git = new Git();

    try {
      editedVersions(git, "big.txt", 12);

      const { sql, arm } = killable();
      const repo = await newRepo(sql);
      const tip = git.run("rev-parse", "main");

      await repo.receive(git.pack(["main"], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: tip }]);

      const d = dbOf(sql);

      const pack = await d.transaction(async (tx) => {
        const [row] = await tx.sql.page("newPack");
        const id = row?.id ?? 0;

        await tx.sql.write("writeChunks", [[id, 0, Buffer.from("chunk")]]);
        await putLocated(tx, id, Array.from({ length: 25_000 }, (_, i) => ({ oid: i.toString(16).padStart(40, "0"), type: "blob" as const, size: 1, at: 12 + i, len: 1, baseAt: null, base: null })));
        await tx.sql.write("packDead", id);

        return id;
      });

      const left = async () => (await sql.execute<{ state: string; located: number; chunks: number }>(
        "SELECT p.state, (SELECT count(*) FROM located WHERE pack = p.id) AS located, (SELECT count(*) FROM pack_chunks WHERE pack = p.id) AS chunks FROM packs p WHERE p.id = ?", pack,
      )).map((row) => ({ ...row }));

      arm(4);
      await assert.rejects(deletePack(d, pack), /killed/);
      arm(0);

      const killed = { rows: await left(), needsGc: await repo.needsGc() };
      const fresh = await newRepo(sql);

      assert.ok("deleted" in await fresh.gc());
      await readsAsGitDoes(fresh, git, "big.txt", 12);
      git.verifyPack((await fetchInto(fresh, [tip])).pack, tip);
      assert.deepEqual({ killed, after: await left(), needsGc: await fresh.needsGc() }, {
        killed: { rows: [{ state: "quarantine", located: 5_000, chunks: 1 }], needsGc: true },
        after: [],
        needsGc: false,
      });
    } finally {
      git.remove();
    }
  });

  it("a pack of 25,000 index rows is deleted in six transactions: one that takes it out of every read, three of at most 10,000 index rows, one of its chunks and one of its row", async () => {
    const inner = memorySql();
    const left: [string | null, number, number][] = [];
    const count = async (q: string) => Number((await inner.execute<{ n: number }>(q))[0]?.n);

    const sql: Sql = {
      execute: (q, ...p) => inner.execute(q, ...p),
      transaction: async (fn) => {
        const done = await inner.transaction(fn);
        const [state] = await inner.execute<{ state: string }>("SELECT state FROM packs");

        left.push([state?.state ?? null, await count("SELECT count(*) AS n FROM located"), await count("SELECT count(*) AS n FROM pack_chunks")]);

        return done;
      },
    };

    await newRepo(sql);

    const d = dbOf(sql);

    const pack = await d.transaction(async (tx) => {
      const [row] = await tx.sql.page("newPack");
      const id = row?.id ?? 0;

      await tx.sql.write("writeChunks", [[id, 0, Buffer.from("chunk")]]);
      await putLocated(tx, id, Array.from({ length: 25_000 }, (_, i) => ({ oid: i.toString(16).padStart(40, "0"), type: "blob" as const, size: 1, at: 12 + i, len: 1, baseAt: null, base: null })));
      await tx.sql.write("packDead", id);

      return id;
    });

    left.length = 0;
    await deletePack(d, pack);

    assert.deepEqual(left, [["quarantine", 25_000, 1], ["quarantine", 15_000, 1], ["quarantine", 5_000, 1], ["quarantine", 0, 1], ["quarantine", 0, 0], [null, 0, 0]]);
  });
});
