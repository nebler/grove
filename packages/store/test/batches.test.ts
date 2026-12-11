import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { clonedAsGitHas, dropSide, editedVersions, fetchInto, livePacks, newRepo, push, readsAsGitDoes, sideBy, smallPushes, storedPack } from "./repos.js";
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

      assert.ok(boundaries >= 5, `${boundaries} boundaries`);
    } finally {
      git.remove();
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
});
