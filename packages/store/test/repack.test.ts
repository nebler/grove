import assert from "node:assert/strict";
import { gateOf } from "../src/sql.js";
import { describe, it } from "node:test";
import { collectGarbage } from "../src/gc.js";
import { LimitError } from "../src/errors.js";
import { silent } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { clonedAsGitHas, dropSide, editedVersions, growingVersions, livePacks, newRepo, push, sideBy, smallPushes, storedPack } from "./repos.js";
import { forkSql, memorySql, spied } from "./sqlite.js";

const judged = (git: Git, pack: Buffer) => git.bytes(pack, "index-pack", "--strict", "--fix-thin", "--stdin");

type Entry = { oid: string; type: string; size: number; base: string };

const entries = (sql: Sql) => sql.execute<Entry>(`SELECT lower(hex(l.oid)) AS oid, l.type, l.size, CASE WHEN l.base_at IS NULL THEN lower(hex(l.base)) ELSE lower(hex(b.oid)) END AS base
  FROM located l LEFT JOIN located b ON b.pack = l.pack AND b.at = l.base_at ORDER BY 1`);

describe("gc rewrites packs", () => {
  it("a pack half dead or more is rewritten, as a pack git index-pack --strict takes, and a pack a third dead is kept", async () => {
    const outcomes = [];

    for (const sideBytes of [5_000, 10_400, 20_000]) {
      const git = new Git();
      const sql = memorySql();
      const repo = await newRepo(sql);

      try {
        await dropSide(git, repo, await sideBy(git, repo, sideBytes));
        await repo.gc();

        const packs = await livePacks(sql);

        for (const p of packs) judged(git, await storedPack(sql, p));

        await clonedAsGitHas(await newRepo(sql), git);
        outcomes.push({ sideBytes, packs });
      } finally {
        git.remove();
      }
    }

    assert.deepEqual(outcomes, [{ sideBytes: 5_000, packs: [1] }, { sideBytes: 10_400, packs: [2] }, { sideBytes: 20_000, packs: [2] }]);
  });

  it("gc forgets the mark of a pack it deleted entries from when it deletes the pack", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      await dropSide(git, repo, await sideBy(git, repo, 20_000));
      await repo.gc();
      assert.deepEqual({ packs: await livePacks(sql), marked: await sql.execute("SELECT pack FROM thinned") }, { packs: [2], marked: [] });
    } finally {
      git.remove();
    }
  });

  it("a rewritten pack holds the live entries as they were stored, each delta against the same base, and one whose base died is stored whole", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      editedVersions(git, "f.txt", 12);
      await dropSide(git, repo, await sideBy(git, repo, 400_000));

      const reached = new Set(git.run("rev-list", "--objects", "main").split("\n").map((l) => l.slice(0, 40)));
      const before = (await entries(sql)).filter((e) => reached.has(e.oid));
      const baseKept = (e: Entry) => e.base === "" || reached.has(e.base);

      await repo.gc();
      assert.deepEqual(
        { packs: await livePacks(sql), packed: await entries(sql), loose: (await sql.execute("SELECT oid FROM objects")).map((r) => r.oid) },
        { packs: [2], packed: before.filter(baseKept), loose: before.filter((e) => !baseKept(e)).map((e) => e.oid) },
      );
      assert.ok(before.filter((e) => e.base !== "").length >= 10);
    } finally {
      git.remove();
    }
  });

  it("a branch moved back one commit: gc stores whole only the version beside the dead one, and each older one stays a delta, in the space git's own pack takes", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      growingVersions(git, "f", 12);
      await push(git, repo, ["main"]);

      const deltas = (await entries(sql)).filter((e) => e.type === "blob" && e.base !== "").length;

      await repo.moveBranch("main", { expect: git.run("rev-parse", "main"), to: git.run("rev-parse", "main~1") });
      git.run("reset", "-q", "--hard", "main~1");
      await repo.gc();
      await clonedAsGitHas(await newRepo(sql), git);

      const loose = await sql.execute("SELECT oid FROM objects WHERE type = 'blob'");
      const { storedBytes } = await repo.metrics();
      const packedByGit = git.pack(["main"], "--delta-base-offset").length;

      assert.deepEqual({ deltas, loose: loose.length, left: (await entries(sql)).filter((e) => e.type === "blob" && e.base !== "").length }, { deltas: 11, loose: 1, left: 10 });
      assert.ok(storedBytes < 1.1 * packedByGit, `${storedBytes} bytes stored of ${packedByGit} git packs`);
    } finally {
      git.remove();
    }
  });

  it("a fork keeps a pack it inherited two thirds dead, which its source rewrites, and rewrites one four fifths dead", async () => {
    const outcomes = [];

    for (const sideBytes of [20_000, 40_000]) {
      const git = new Git();
      const sql = memorySql();
      const repo = await newRepo(sql);

      try {
        const side = await sideBy(git, repo, sideBytes);
        const forkedSql = await forkSql(sql);
        const fork = await newRepo(forkedSql);

        await fork.seal({ readOnly: false, defaultBranchOnly: false });

        for (const r of [repo, fork]) {
          await r.updateRefs([{ name: "refs/heads/side", expect: side, to: null }]);
          await r.gc();
        }

        outcomes.push({ sideBytes, source: await livePacks(sql), fork: await livePacks(forkedSql) });
      } finally {
        git.remove();
      }
    }

    assert.deepEqual(outcomes, [{ sideBytes: 20_000, source: [2], fork: [1] }, { sideBytes: 40_000, source: [2], fork: [2] }]);
  });

  it("more than 16 live packs under 1 MiB are joined into one git index-pack --strict takes, each delta against the same base and found by its offset, but by its id where a push kept that base whole, and 16 are left as they are", async () => {
    const outcomes = [];

    for (const count of [16, 17]) {
      const git = new Git();
      const sql = memorySql();
      const repo = await newRepo(sql);

      try {
        await smallPushes(git, repo, count);

        const before = await entries(sql);
        const needed = await repo.needsGc();
        const gc = await repo.gc();
        const packs = await livePacks(sql);

        assert.deepEqual(await entries(sql), before);
        assert.ok(before.some((e) => e.base !== ""));

        for (const p of packs) judged(git, await storedPack(sql, p));

        await clonedAsGitHas(await newRepo(sql), git);
        const [refDeltas] = await sql.execute<{ n: number }>("SELECT count(*) AS n FROM located WHERE base IS NOT NULL");

        outcomes.push({ count, needed, repacked: "repacked" in gc ? gc.repacked : gc, packs: packs.length, refDeltas: refDeltas?.n, after: await repo.needsGc() });
      } finally {
        git.remove();
      }
    }

    assert.deepEqual(outcomes, [
      { count: 16, needed: false, repacked: 0, packs: 16, refDeltas: 13, after: false },
      { count: 17, needed: true, repacked: 17, packs: 1, refDeltas: 1, after: false },
    ]);
  });

  it("one gc joins at most 256 packs and leaves the rest to the next, which needsGc asks for", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);
    const runs = [];

    try {
      await smallPushes(git, repo, 300);

      for (let i = 0; i < 2; i++) {
        const gc = await repo.gc();

        runs.push({ repacked: "repacked" in gc ? gc.repacked : gc, packs: (await livePacks(sql)).length, needsGc: await repo.needsGc() });
      }

      await clonedAsGitHas(await newRepo(sql), git);
    } finally {
      git.remove();
    }

    assert.deepEqual(runs, [{ repacked: 256, packs: 45, needsGc: true }, { repacked: 45, packs: 1, needsGc: false }]);
  });

  it("gc reserves the repack pages and offset pairs before writing or scanning the survivors", async () => {
    const git = new Git();
    const sql = memorySql();
    const statements: string[] = [];

    const watched = spied(sql, (q) => {
      if (!q.startsWith("SELECT") || q.startsWith("SELECT id, bytes")) statements.push(q);
    });

    try {
      await smallPushes(git, await newRepo(sql), 17);

      for (const room of [128_000, 128_815]) {
        await assert.rejects(collectGarbage(gateOf(watched), silent, undefined, room), LimitError);
        assert.deepEqual(statements, []);
      }

      const { repacked } = await collectGarbage(gateOf(sql), silent, undefined, 128_816);

      assert.equal(repacked, 17);
      await clonedAsGitHas(await newRepo(sql), git);
    } finally {
      git.remove();
    }
  });
});
