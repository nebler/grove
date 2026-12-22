import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { failAtEach, killable } from "./batch-failures.js";
import { Git } from "./oracle.js";
import { clonedAsGitHas, dropSide, livePacks, newRepo, sideBy, smallPushes, storedPack } from "./repos.js";
import { memorySql } from "./sqlite.js";

describe("multi-batch steps resume after a failure between any two batches", () => {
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
});
