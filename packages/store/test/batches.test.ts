import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PushedObjects, publishPacks } from "../src/connected.js";
import { LimitError } from "../src/errors.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { dbOf, fetchInto, livePacks, newRepo, readsAsGitDoes, stored } from "./repos.js";
import { memorySql } from "./sqlite.js";

function listed() {
  const inner = memorySql();
  const transactions: string[][] = [];

  const sql: Sql = {
    execute: (q, ...p) => inner.execute(q, ...p),
    transaction: (fn) => {
      const statements: string[] = [];

      transactions.push(statements);

      return inner.transaction((tx) => fn({
        execute: (q, ...p) => {
          statements.push(q.trim().split(/\s+/).slice(0, 3).join(" "));

          return tx.execute(q, ...p);
        },
        transaction: (nested) => tx.transaction(nested),
      }));
    },
  };

  return { sql, transactions };
}

const SMALL_PUSH_STATEMENTS = [
  "INSERT INTO packs", "INSERT INTO pack_chunks", "UPDATE packs SET", "INSERT INTO located", "SELECT oid FROM", "SELECT name FROM", "INSERT OR IGNORE",
  "DELETE FROM quarantine", "INSERT INTO refs", "UPDATE packs SET", "WITH copies AS",
];

describe("multi-batch steps resume after a failure between any two batches", () => {
  it("a push whose pack is under 8 MiB and 2,000 objects runs one transaction, which stores the pack's row, chunks, length and index rows, checks what the push reaches and moves its refs", async () => {
    const git = new Git();

    try {
      git.write("a", "one small file\n");

      const tip = git.commit("one small commit");
      const { sql, transactions } = listed();
      const repo = await newRepo(sql);

      transactions.length = 0;

      const received = await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: null, to: tip }]);

      assert.deepEqual(
        [received.unpack, transactions, (await repo.refs()).get("refs/heads/main")],
        ["ok", [SMALL_PUSH_STATEMENTS], tip],
      );
      git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
    } finally {
      git.remove();
    }
  });

  it("a push of 4,002 objects stores its first 2,000 index rows in a transaction of their own and the other 2,002 with the pack's end, then checks once for an empty quarantine", async () => {
    const git = new Git();

    try {
      for (let i = 0; i < 4000; i++) writeFileSync(join(git.dir, `f${i}`), `${i}\n`);

      const tip = git.commit("4,000 files");
      const { sql, transactions } = listed();
      const repo = await newRepo(sql);

      transactions.length = 0;

      const received = await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: null, to: tip }]);

      assert.deepEqual(
        [received.unpack, transactions, (await repo.refs()).get("refs/heads/main")],
        [
          "ok",
          [
            ["INSERT INTO packs"],
            ["INSERT INTO located"],
            ["INSERT INTO pack_chunks", "UPDATE packs SET", "INSERT INTO located", "INSERT INTO located"],
            ["SELECT oid FROM", "SELECT name FROM", "INSERT OR IGNORE", "SELECT EXISTS (SELECT", "INSERT INTO refs", "UPDATE packs SET", "WITH copies AS"],
          ],
          tip,
        ],
      );
      git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
    } finally {
      git.remove();
    }
  });

  it("publishing the same pack after rollback still finds every pushed id", async () => {
    const git = new Git();

    try {
      const tip = git.commit("one");
      const tree = git.run("rev-parse", "HEAD^{tree}");
      const sql = memorySql();
      const repo = await newRepo(sql);
      const move = { name: "refs/heads/main", expect: null, to: tip };

      await repo.receive(git.pack(["main"]), [move, { ...move }]);

      const [pack] = await sql.execute<{ id: number }>("SELECT id FROM packs");
      const pushed = new PushedObjects(2, 0);

      assert.ok(pack);
      pushed.pack = pack.id;
      pushed.add(tip, "commit", undefined);
      pushed.add(tree, "tree", undefined);

      const publish = (rollback: boolean) => dbOf(sql).transaction(async (tx) => {
        await publishPacks(tx, new Set([tip, tree]), pushed, new Map());

        if (rollback) throw new Error("rollback");
      });

      await assert.rejects(publish(true), /rollback/);
      await publish(false);
      assert.deepEqual([pushed.has(tip), pushed.has(tree), await livePacks(sql)], [true, true, [pack.id]]);
    } finally {
      git.remove();
    }
  });

  it("a large push clears previously quarantined ids and keeps an extra packed blob hidden even with two refs at the same tip", async () => {
    const git = new Git();

    try {
      for (let i = 0; i < 420; i++) writeFileSync(join(git.dir, `f${i}`), `${i}\n`);

      const tip = git.commit("420 files");
      const extra = git.bytes(Buffer.from("extra"), "hash-object", "-w", "--stdin").toString().trim();
      const sql = memorySql();
      const repo = await newRepo(sql);
      const moves = ["main", "same"].map((branch) => ({ name: `refs/heads/${branch}`, expect: null, to: tip }));

      await stored(sql, "blob", Buffer.from("0\n"));
      const result = await repo.receive(git.pack(["main", extra]), moves);

      const hidden = await sql.execute("SELECT oid FROM quarantine");

      assert.deepEqual([result.unpack, await repo.refs(), hidden.map((r) => r.oid)],
        ["ok", new Map([["refs/heads/main", tip], ["refs/heads/same", tip]]), [extra]]);
      git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
    } finally {
      git.remove();
    }
  });

  it("a small push on a host that stops pushes between their pack and their refs runs two transactions, one that stores the pack's row, chunks, length and index rows and one that moves its refs", async () => {
    const git = new Git();

    try {
      git.write("a", "one small file\n");

      const tip = git.commit("one small commit");
      const { sql, transactions } = listed();
      const repo = await newRepo(sql, { beforeRefUpdate: async () => {} });

      transactions.length = 0;

      const received = await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: null, to: tip }]);

      assert.deepEqual(
        [received.unpack, transactions.length, transactions[0], (await repo.refs()).get("refs/heads/main")],
        ["ok", 2, ["INSERT INTO packs", "INSERT INTO pack_chunks", "UPDATE packs SET", "INSERT INTO located"], tip],
      );
      git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
    } finally {
      git.remove();
    }
  });

  it("a small push whose one transaction fails at any of its statements leaves no pack, chunk, index row or ref and nothing for gc, and another push then lands as git has it under the pack id the failed one had", async () => {
    const failed = new Git();
    const git = new Git();

    try {
      failed.write(".gitattributes", "*.a text\n");
      git.write(".gitattributes", "*.b text\n");

      const lost = failed.commit("the push that fails");
      const tip = git.commit("the push that lands");
      let failures = 0;

      for (let n = 1; ; n++) {
        const inner = memorySql();
        let left = 0;

        const sql: Sql = {
          execute: (q, ...p) => inner.execute(q, ...p),
          transaction: (fn) => inner.transaction((tx) => fn({
            execute: (q, ...p) => (left > 0 && --left === 0 ? Promise.reject(new Error("killed")) : tx.execute(q, ...p)),
            transaction: (nested) => tx.transaction(nested),
          })),
        };

        const repo = await newRepo(sql);
        const before = await repo.needsGc();

        left = n;

        const landed = await repo.receive(failed.pack(["main"]), [{ name: "refs/heads/main", expect: null, to: lost }]).then((r) => r.unpack === "ok", () => false);

        if (left > 0) {
          assert.ok(landed);
          break;
        }

        failures++;

        const [rows] = await inner.execute<{ n: number }>("SELECT (SELECT count(*) FROM packs) + (SELECT count(*) FROM pack_chunks) + (SELECT count(*) FROM located) + (SELECT count(*) FROM quarantine) + (SELECT count(*) FROM refs) AS n");

        assert.deepEqual([landed, rows?.n, await repo.needsGc()], [false, 0, before], `failed at ${n}`);
        assert.equal((await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: null, to: tip }])).unpack, "ok", `failed at ${n}`);
        assert.deepEqual((await inner.execute("SELECT id, state FROM packs")).map((p) => [p.id, p.state]), [[1, "live"]], `failed at ${n}`);
        git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
        await readsAsGitDoes(repo, git, ".gitattributes", 1);
      }

      assert.ok(failures >= SMALL_PUSH_STATEMENTS.length, `${failures} statements`);
    } finally {
      failed.remove();
      git.remove();
    }
  });

  it("a small push whose one transaction meets a limit after it wrote the pack is refused with that limit, as one that meets it before is, and leaves no pack or ref", async () => {
    const git = new Git();

    try {
      git.write("a", "one small file\n");

      const tip = git.commit("one small commit");
      const inner = memorySql();
      const limit = "the host's transaction is over its pages";

      const sql: Sql = {
        execute: (q, ...p) => inner.execute(q, ...p),
        transaction: (fn) => inner.transaction((tx) => fn({
          execute: (q, ...p) => (q.startsWith("INSERT INTO refs") ? Promise.reject(new LimitError(limit)) : tx.execute(q, ...p)),
          transaction: (nested) => tx.transaction(nested),
        })),
      };

      const repo = await newRepo(sql);
      const received = await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: null, to: tip }]);

      assert.deepEqual(
        [received, await inner.execute("SELECT id FROM packs"), [...await repo.refs()]],
        [{ unpack: limit, results: [{ name: "refs/heads/main", ok: false, reason: limit }], moved: [] }, [], []],
      );
    } finally {
      git.remove();
    }
  });

  it("a push naming a destination twice leaves its pack dead and publishes no ref", async () => {
    const git = new Git();

    try {
      const move = { name: "refs/heads/main", expect: null, to: git.commit("one") };
      const sql = memorySql();
      const repo = await newRepo(sql);
      const received = await repo.receive(git.pack(["main"]), [move, { ...move }]);
      const rejected = { name: "refs/heads/main", ok: false, reason: "failed to update refs" };
      const packs = await sql.execute<{ state: string }>("SELECT state FROM packs");

      assert.deepEqual(
        [received, packs.map((p) => p.state), [...await repo.refs()]],
        [{ unpack: "ok", results: [rejected, rejected], moved: [] }, ["dead"], []],
      );
      await assert.rejects(fetchInto(repo, [move.to]));
    } finally {
      git.remove();
    }
  });

  it("a small push whose ref move is refused on a host with no push hook runs one transaction that leaves its pack dead, no ref, and its commit one a fetch refuses", async () => {
    const git = new Git();

    try {
      git.write("a", "one small file\n");

      const tip = git.commit("one small commit");
      const { sql, transactions } = listed();
      const repo = await newRepo(sql);

      transactions.length = 0;

      const received = await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: "1".repeat(40), to: tip }]);
      const packs = await sql.execute<{ id: number; state: string }>("SELECT id, state FROM packs");

      assert.deepEqual(
        [received.unpack, received.results.map((r) => r.ok), received.moved, transactions.length, packs.map((p) => [p.id, p.state]), [...await repo.refs()]],
        ["ok", [false], [], 1, [[1, "dead"]], []],
      );
      await assert.rejects(fetchInto(repo, [tip]));
      assert.equal(await repo.readBlob(git.run("rev-parse", "main:a")), null);
    } finally {
      git.remove();
    }
  });

  it("a small push whose transaction fails leaves what the repository remembers of its other packs, so a read of a file an earlier push stored asks SQLite for no chunk after it, and logs no push stored", async () => {
    const git = new Git();
    const failing = new Git();

    try {
      git.write("a", "one small file\n");
      failing.write("b", "another\n");

      const tip = git.commit("the push that lands");
      const lost = failing.commit("the push that fails");
      const inner = memorySql();
      const logged: string[] = [];
      let chunkReads = 0;
      let failAt = "";

      const counted = (q: string) => {
        if (/FROM pack_chunks/.test(q) && /^\s*SELECT/.test(q)) chunkReads++;
      };

      const sql: Sql = {
        execute: (q, ...p) => {
          counted(q);

          return inner.execute(q, ...p);
        },
        transaction: (fn) => inner.transaction((tx) => fn({
          execute: (q, ...p) => {
            counted(q);

            return failAt !== "" && q.trim().startsWith(failAt) ? Promise.reject(new Error("killed")) : tx.execute(q, ...p);
          },
          transaction: (nested) => tx.transaction(nested),
        })),
      };

      const repo = new Repository(sql, { log: { info: (msg) => logged.push(msg), warn: () => {} }, limits: { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 } });

      await repo.init({ defaultBranch: "main" });
      await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: null, to: tip }]);
      await readsAsGitDoes(repo, git, "a", 1);

      const readsToFill = chunkReads;

      logged.length = 0;
      failAt = "UPDATE packs SET state";

      const failed = await repo.receive(failing.pack(["main"]), [{ name: "refs/heads/other", expect: null, to: lost }]).then((r) => r.unpack, () => "failed");

      failAt = "";
      chunkReads = 0;
      await readsAsGitDoes(repo, git, "a", 1);

      assert.deepEqual(
        [failed, readsToFill > 0, chunkReads, logged.includes("push stored"), (await inner.execute("SELECT id, state FROM packs")).map((p) => [p.id, p.state])],
        ["failed", true, 0, false, [[1, "live"]]],
      );
    } finally {
      git.remove();
      failing.remove();
    }
  });
});
