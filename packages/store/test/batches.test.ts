import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PushedObjects, publishPacks } from "../src/connected.js";
import { LimitError } from "../src/errors.js";
import { deletePack, putLocated } from "../src/packs.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { clonedAsGitHas, dbOf, dropSide, editedVersions, fetchInto, livePacks, newRepo, push, readsAsGitDoes, sideBy, smallPushes, stored, storedPack } from "./repos.js";
import { type MemoryOptions, memorySql } from "./sqlite.js";

const FILES = 4500;

function killable(opts: MemoryOptions = {}) {
  const inner = memorySql(opts);
  let left = 0;

  const sql: Sql = {
    execute: (q, ...p) => inner.execute(q, ...p),
    transaction: (fn) => (left > 0 && --left === 0 ? Promise.reject(new Error("killed")) : inner.transaction(fn)),
  };

  return { sql, arm: (n: number) => (left = n) };
}

function dying() {
  const disk = memorySql();
  let left = 0;
  let dead = false;

  const die = () => {
    dead = true;

    return Promise.reject(new Error("killed"));
  };

  const sql: Sql = {
    execute: (q, ...p) => (dead ? die() : disk.execute(q, ...p)),
    transaction: (fn) => (dead || (left > 0 && --left === 0) ? die() : disk.transaction(fn)),
  };

  return { sql, disk, arm: (n: number) => (left = n), dead: () => dead };
}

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

async function* inPieces(bytes: Buffer, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

interface Case {
  sql: Sql;
  arm(n: number): void;
  run(repo: Repository): Promise<void>;
  whole(repo: Repository): Promise<void>;
  check(repo: Repository): Promise<void>;
}

async function failAtEach(make: () => Promise<Case>): Promise<number> {
  for (let n = 1; ; n++) {
    const c = await make();
    const started = await newRepo(c.sql);
    let failed = false;

    c.arm(n);

    try {
      await c.run(started);
    } catch (e) {
      if (!(e instanceof Error && e.message.includes("killed"))) throw e;

      failed = true;
    }

    c.arm(0);

    if (failed) {
      await c.whole(await newRepo(c.sql));
      await c.run(await newRepo(c.sql));
    }

    await c.check(await newRepo(c.sql));

    if (!failed) return n - 1;
  }
}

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

  it("a push of several object batches: git's retry lands it whichever transaction failed, and gc then deletes the abandoned copy alone", async () => {
    const git = new Git();

    try {
      for (const f of ["a", "b", "c"]) git.write(f, randomBytes(5 << 20));

      const tip = git.commit("15 MiB that doesn't compress");

      const failed = await failAtEach(async () => {
        const { sql, arm } = killable();

        await newRepo(sql);

        return {
          sql,
          arm,
          run: async (repo) => {
            if ((await repo.refs()).get("refs/heads/main") === tip) return;

            const r = await push(git, repo, ["main"]);

            if (r.unpack !== "ok") throw new Error(`killed: ${r.unpack}`);
          },
          whole: async (repo) => {
            if ((await repo.refs()).get("refs/heads/main") === tip) git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
          },
          check: async (repo) => {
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

  it("a streamed push whose process dies at each of its transactions leaves no ref moved and a pack gc deletes whole, and git's retry lands", async () => {
    const git = new Git();

    try {
      for (const f of ["a", "b", "c"]) git.write(f, randomBytes(5 << 20));

      const tip = git.commit("15 MiB that doesn't compress");
      const sent = git.pack(["main"], "--delta-base-offset");
      const moves = [{ name: "refs/heads/main", expect: null, to: tip }];
      let boundaries = 0;

      for (let n = 1; ; n++) {
        const { sql, disk, arm, dead } = dying();
        const repo = await newRepo(sql);

        arm(n);

        const landed = await repo.receive(inPieces(sent, 64 << 10), moves).then((r) => r.unpack === "ok", () => false);

        if (!dead()) {
          assert.ok(landed);
          break;
        }

        boundaries++;

        const after = await newRepo(disk);
        const states = (await disk.execute<{ state: string }>("SELECT state FROM packs")).map((p) => p.state);

        assert.deepEqual([(await after.refs()).size, states.every((s) => s === "quarantine"), await after.needsGc()], [0, true, states.length > 0], `died at ${n}`);
        await after.gc();

        const [rows] = await disk.execute<{ n: number }>("SELECT (SELECT count(*) FROM packs) + (SELECT count(*) FROM pack_chunks) + (SELECT count(*) FROM located) AS n");

        assert.equal(rows?.n, 0, `died at ${n}`);
        assert.equal((await (await newRepo(disk)).receive(inPieces(sent, 64 << 10), moves)).unpack, "ok", `died at ${n}`);
        git.verifyPack((await fetchInto(await newRepo(disk), [tip])).pack, tip);
      }

      assert.ok(boundaries >= 4, `${boundaries} boundaries`);
    } finally {
      git.remove();
    }
  });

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

  it("gc joining 18 packs, one mostly dead, killed at each of its transactions and run again: a fresh repository says gc is needed and clones what git has, and the run that ends leaves one pack git index-pack --strict takes and none needed", async () => {
    const git = new Git();
    const dir = mkdtempSync(join(tmpdir(), "grove-repack-"));

    try {
      const built = memorySql();
      const repo = await newRepo(built);

      await smallPushes(git, repo, 17);
      await dropSide(git, repo, await sideBy(git, repo, 20_000));
      await built.execute("VACUUM INTO ?", join(dir, "db"));

      const failed = await failAtEach(async () => {
        const { sql, arm } = killable({ from: join(dir, "db") });

        return {
          sql,
          arm,
          run: async (fresh) => {
            assert.ok("repacked" in await fresh.gc());
          },
          whole: async (fresh) => {
            assert.equal(await fresh.needsGc(), true);
            await clonedAsGitHas(fresh, git);
          },
          check: async (fresh) => {
            const packs = await livePacks(sql);

            for (const p of packs) git.bytes(await storedPack(sql, p), "index-pack", "--strict", "--fix-thin", "--stdin");

            assert.deepEqual({ packs: packs.length, needsGc: await fresh.needsGc() }, { packs: 1, needsGc: false });
            await clonedAsGitHas(fresh, git);
          },
        };
      });

      assert.ok(failed >= 60, `${failed} boundaries`);
    } finally {
      git.remove();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gc of a push that resent a large blob, killed at each of its transactions: a fresh repository says gc is needed until the run that rewrites the mostly duplicate pack ends", async () => {
    const git = new Git();
    const dir = mkdtempSync(join(tmpdir(), "grove-resent-"));

    try {
      const built = memorySql();
      const repo = await newRepo(built);

      git.write("big.bin", randomBytes(100_000));

      const first = git.commit("big");

      await repo.receive(git.pack([first], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: first }]);
      git.write("small.txt", "small\n");

      const tip = git.commit("small");

      assert.deepEqual((await repo.receive(git.pack([tip], "--delta-base-offset"), [{ name: "refs/heads/main", expect: first, to: tip }])).results.map((r) => r.ok), [true]);
      assert.equal(await repo.needsGc(), true);
      await built.execute("VACUUM INTO ?", join(dir, "db"));

      const failed = await failAtEach(async () => {
        const { sql, arm } = killable({ from: join(dir, "db") });

        return {
          sql,
          arm,
          run: async (fresh) => {
            assert.ok("repacked" in await fresh.gc());
          },
          whole: async (fresh) => {
            assert.equal(await fresh.needsGc(), true);
            await clonedAsGitHas(fresh, git);
          },
          check: async (fresh) => {
            assert.deepEqual({ packs: (await livePacks(sql)).length, needsGc: await fresh.needsGc() }, { packs: 2, needsGc: false });
            await clonedAsGitHas(fresh, git);
          },
        };
      });

      assert.ok(failed >= 8, `${failed} boundaries`);
    } finally {
      git.remove();
      rmSync(dir, { recursive: true, force: true });
    }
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
