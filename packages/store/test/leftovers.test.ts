import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import type { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { clonedAsGitHas, editedVersions, newRepo, push, readsAsGitDoes } from "./repos.js";
import { memorySql, spied } from "./sqlite.js";

const MAIN = "refs/heads/main";
const SIDE = "refs/heads/side";
const WRONG = "1".repeat(40);

const loose = (sql: Sql) => sql.execute<{ n: number }>("SELECT count(*) AS n FROM objects").then((r) => r[0]?.n);
const isClean = (sql: Sql) => sql.execute("SELECT 1 FROM meta WHERE k = 'clean'").then((r) => r.length === 1);
const holds = (sql: Sql, oid: string) => sql.execute("SELECT 1 FROM located WHERE oid = unhex(?) UNION ALL SELECT 1 FROM objects WHERE oid = ? UNION ALL SELECT 1 FROM quarantine WHERE oid = ?", oid, oid, oid).then((r) => r.length > 0);

function killable() {
  const inner = memorySql();
  let left = 0;
  const sql: Sql = { execute: (q, ...p) => inner.execute(q, ...p), transaction: (fn) => (left > 0 && --left === 0 ? Promise.reject(new Error("killed")) : inner.transaction(fn)) };

  return { sql, arm: (n: number) => (left = n) };
}

function chainOnARefusedTip(git: Git, versions: number) {
  editedVersions(git, "f.txt", versions);

  const main = git.run("rev-parse", "main");
  const text = git.bytes(Buffer.alloc(0), "show", "main:f.txt");

  git.run("checkout", "-q", "-b", "side");
  git.write("f.txt", Buffer.concat([text, Buffer.from("a last line only the side has\n")]));

  const side = git.commit("side");

  git.run("checkout", "-q", "main");

  const blobs = [side, ...Array.from({ length: versions }, (_, i) => `main~${i}`)].map((c) => git.run("rev-parse", `${c}:f.txt`));
  const others = git.run("rev-list", "--objects", main, side).split("\n").map((l) => l.slice(0, 40)).filter((id) => !blobs.includes(id));
  const pack = git.bytes(Buffer.from(`${[...others, ...blobs].join("\n")}\n`), "pack-objects", "--stdout", "-q", "--delta-base-offset");

  return { main, side, pack };
}

async function mainLandsSideRefused(repo: Repository, { main, side, pack }: { main: string; side: string; pack: Buffer }) {
  const landed = await repo.receive(pack, [{ name: MAIN, expect: null, to: main }, { name: SIDE, expect: WRONG, to: side }]);

  assert.deepEqual(landed.results.map((r) => r.ok), [true, false]);
}

describe("a gc of a clean repository collects what is in quarantine and walks nothing", () => {
  it("runs as many statements for 60 commits of history as for 5", async () => {
    const ran = [];

    for (const commits of [5, 60]) {
      const git = new Git();
      const inner = memorySql();
      let statements = 0;
      const repo = await newRepo(spied(inner, () => void statements++));

      try {
        for (let i = 0; i < commits; i++) {
          git.write(`d${i % 7}/f${i}.txt`, `${i}\n`);
          git.commit(`c${i}`);
        }

        await push(git, repo, ["main"]);
        git.run("checkout", "-q", "-b", "side");
        git.write("side.bin", randomBytes(5000));

        const side = git.commit("side");

        await repo.receive(git.pack([side, "^main"], "--delta-base-offset"), [{ name: SIDE, expect: WRONG, to: side }]);
        await repo.commit({ expect: "any", changes: { ".gitmodules": '[submodule "lib"]\n\tpath = lib\n\turl = -x\n' }, message: "refused" }).catch(() => {});
        assert.equal(await repo.needsGc(), true);
        statements = 0;

        const gc = await repo.gc();

        ran.push(statements);
        assert.ok("deleted" in gc && gc.deleted > 0);
        assert.deepEqual({ held: await holds(inner, side), needsGc: await repo.needsGc(), clean: await isClean(inner) }, { held: false, needsGc: false, clean: true });
        await clonedAsGitHas(repo, git);
      } finally {
        git.remove();
      }
    }

    assert.equal(ran[0], ran[1]);
  });

  it("stores whole the deltas that lean on what dies, and those further down their chains stay deltas", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      await mainLandsSideRefused(repo, chainOnARefusedTip(git, 12));

      const [onTheTip] = await sql.execute<{ n: number }>("SELECT count(*) AS n FROM located d JOIN located b ON b.pack = d.pack AND b.at = d.base_at WHERE b.oid = unhex(?)", git.run("rev-parse", "side:f.txt"));
      const direct = onTheTip?.n ?? 0;
      const deltas = () => sql.execute<{ n: number }>("SELECT count(*) AS n FROM located WHERE type = 'blob' AND (base_at IS NOT NULL OR base IS NOT NULL)").then((r) => r[0]?.n);

      assert.equal(await deltas(), 12);
      assert.ok(direct > 0 && direct < 4, `${direct} deltas lean on the tip that dies`);
      assert.ok("deleted" in (await repo.gc()));
      assert.deepEqual({ loose: await loose(sql), deltas: await deltas(), clean: await isClean(sql) }, { loose: direct, deltas: 12 - direct, clean: true });
      await readsAsGitDoes(await newRepo(sql), git, "f.txt", 12);
      await clonedAsGitHas(repo, git);
    } finally {
      git.remove();
    }
  });

  it("killed at each of its transactions, it leaves every clone and read as git has them, and says gc is needed until one ends", async () => {
    const git = new Git();

    try {
      const pushed = chainOnARefusedTip(git, 12);

      for (let n = 1; ; n++) {
        const { sql, arm } = killable();
        const repo = await newRepo(sql);

        await mainLandsSideRefused(repo, pushed);
        arm(n);

        const ended = await repo.gc().then(() => true, () => false);

        arm(0);

        const fresh = await newRepo(sql);

        await clonedAsGitHas(fresh, git);
        await readsAsGitDoes(fresh, git, "f.txt", 12);
        const left = await sql.execute("SELECT 1 FROM quarantine");

        const needed = await fresh.needsGc();

        assert.ok(needed || left.length === 0, `killed at ${n}`);
        assert.ok(!ended || (!needed && left.length === 0));

        if (ended) {
          assert.ok(n > 5, `${n - 1} boundaries`);
          break;
        }

        assert.ok("deleted" in (await fresh.gc()));
        assert.deepEqual({ held: await holds(sql, pushed.side), needsGc: await fresh.needsGc() }, { held: false, needsGc: false });
        await clonedAsGitHas(fresh, git);
        await readsAsGitDoes(fresh, git, "f.txt", 12);
      }
    } finally {
      git.remove();
    }
  });

  it("a push that resends a blob still in quarantine and leans a file on it keeps the file readable after gc", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      const { main, side, pack } = chainOnARefusedTip(git, 3);

      await mainLandsSideRefused(repo, { main, side, pack });

      const text = git.bytes(Buffer.alloc(0), "show", "side:f.txt");

      git.write("f.txt", text.subarray(0, text.length - 40));

      const tip = git.commit("next");
      const [base, file] = ["side:f.txt", "main:f.txt"].map((r) => git.run("rev-parse", r));
      const others = git.run("rev-list", "--objects", tip, `^${main}`).split("\n").map((l) => l.slice(0, 40)).filter((id) => id !== file);
      const again = git.bytes(Buffer.from(`${[...others, base, file].join("\n")}\n`), "pack-objects", "--stdout", "-q", "--delta-base-offset", "--window=1");

      assert.deepEqual((await repo.receive(again, [{ name: MAIN, expect: main, to: tip }])).results.map((r) => r.ok), [true]);
      assert.equal(await repo.needsGc(), true);
      assert.ok("deleted" in (await repo.gc()));
      assert.deepEqual({ held: await holds(sql, base ?? ""), needsGc: await repo.needsGc() }, { held: false, needsGc: false });

      const fresh = await newRepo(sql);

      await readsAsGitDoes(fresh, git, "f.txt", 4);
      await clonedAsGitHas(fresh, git);
    } finally {
      git.remove();
    }
  });
});
