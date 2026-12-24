import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Repository } from "../src/repository.js";
import type { Log } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { clonedAsGitHas, livePacks, newRepo } from "./repos.js";
import { memorySql } from "./sqlite.js";

const LINES = 3000;
const OLD = Array.from({ length: LINES }, (_, k) => `old line ${k}\n`).join("");
const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

interface Resent {
  git: Git;
  first: { pack: Buffer; tip: string };
  second: { pack: Buffer; tip: string };
  files: Map<string, string>;
}

function resent(): Resent {
  const git = new Git();

  git.write("f.txt", OLD);
  git.commit("old");
  git.write("f.txt", randomBytes(9000).toString("hex"));

  const from = git.commit("other");
  const first = git.pack([from], "--delta-base-offset");
  const versions = [OLD, OLD.slice(0, -100), OLD.slice(0, -200), OLD.slice(0, -300)];

  git.write("new.bin", randomBytes(60_000));

  for (const [i, body] of versions.entries()) {
    git.write("f.txt", body);
    git.commit(`back ${i}`);
  }

  const tip = git.run("rev-parse", "main");
  const blobs = versions.map((_, i) => git.run("rev-parse", `main~${versions.length - 1 - i}:f.txt`));
  const others = git.run("rev-list", "--objects", tip, `^${from}`).split("\n").map((l) => l.slice(0, 40)).filter((id) => !blobs.includes(id));
  const pack = git.bytes(Buffer.from(`${[...others, ...blobs].join("\n")}\n`), "pack-objects", "--stdout", "-q", "--delta-base-offset", "--window=1", "--depth=50");

  return { git, first: { pack: first, tip: from }, second: { pack, tip }, files: new Map(versions.map((body, i) => [git.run("rev-parse", `main~${versions.length - 1 - i}`), body])) };
}

const to = (tip: string, expect: string | null, name = "refs/heads/main") => [{ name, expect, to: tip }];

async function pushed(repo: Repository, r: Resent) {
  assert.equal((await repo.receive(r.first.pack, to(r.first.tip, null))).unpack, "ok");

  const landed = await repo.receive(r.second.pack, to(r.second.tip, r.first.tip));

  assert.deepEqual(landed.results.map((x) => x.ok), [true]);
}

async function readsEvery(repo: Repository, files: Map<string, string>) {
  for (const [commit, body] of files) assert.equal(Buffer.from((await repo.read(commit, "f.txt")) ?? "").toString(), body);
}

const twice = (sql: Sql) => sql.execute<{ n: number }>("SELECT count(*) AS n FROM (SELECT oid FROM (SELECT lower(hex(oid)) AS oid FROM located UNION ALL SELECT oid FROM objects) GROUP BY oid HAVING count(*) > 1)").then((r) => r[0]?.n);
const pointedById = (sql: Sql) => sql.execute<{ n: number }>("SELECT count(*) AS n FROM located WHERE base IS NOT NULL").then((r) => r[0]?.n);

function watching(sql: Sql) {
  const paths: string[] = [];
  const log: Log = { info: (m, f) => (m === "fetch planned" ? void paths.push(f?.stored === true ? "stored" : "walk") : undefined), warn: () => {} };

  return { repo: new Repository(sql, { log, hooks: {}, limits: LIMITS }), paths };
}

function killable() {
  const inner = memorySql();
  let left = 0;
  const sql: Sql = { execute: (q, ...p) => inner.execute(q, ...p), transaction: (fn) => (left > 0 && --left === 0 ? Promise.reject(new Error("killed")) : inner.transaction(fn)) };

  return { sql, arm: (n: number) => (left = n) };
}

describe("a push that resends what is stored", () => {
  it("keeps one copy of each object, so the next clone is the stored one and no gc is needed", async () => {
    const r = resent();
    const sql = memorySql();
    const { repo, paths } = watching(sql);

    try {
      await repo.init({ defaultBranch: "main" });
      await pushed(repo, r);
      assert.deepEqual({ twice: await twice(sql), pointedById: (await pointedById(sql)) !== 0, needsGc: await repo.needsGc() }, { twice: 0, pointedById: true, needsGc: false });
      await readsEvery(repo, r.files);
      await clonedAsGitHas(repo, r.git);
      assert.deepEqual(paths, ["stored"]);
    } finally {
      r.git.remove();
    }
  });

  it("killed at each of its transactions, it lands whole or not at all, and git's retry lands", async () => {
    const r = resent();

    try {
      for (let n = 1; ; n++) {
        const { sql, arm } = killable();
        const repo = await newRepo(sql);

        await repo.receive(r.first.pack, to(r.first.tip, null));
        arm(n);

        const landed = await repo.receive(r.second.pack, to(r.second.tip, r.first.tip)).then((x) => x.results.every((y) => y.ok), () => false);

        arm(0);

        const fresh = await newRepo(sql);

        await clonedAsGitHas(fresh, r.git);

        if (landed) {
          assert.ok(n > 1);
          break;
        }

        assert.equal((await fresh.refs()).get("refs/heads/main"), r.first.tip);
        assert.deepEqual((await fresh.receive(r.second.pack, to(r.second.tip, r.first.tip))).results.map((x) => x.ok), [true]);
        assert.equal(await twice(sql), 0);
        await readsEvery(fresh, r.files);
        await clonedAsGitHas(fresh, r.git);
      }
    } finally {
      r.git.remove();
    }
  });

  it("a gc that joins its pack with others keeps each delta on the object it was pointed at", async () => {
    const r = resent();
    const sql = memorySql();
    const { repo, paths } = watching(sql);

    try {
      await repo.init({ defaultBranch: "main" });
      await pushed(repo, r);

      for (let i = 0, from = r.second.tip; i < 17; i++) {
        r.git.write(`g${i}.txt`, `${i}\n`);

        const tip = r.git.commit(`g${i}`);

        await repo.receive(r.git.pack([tip, `^${from}`], "--delta-base-offset"), to(tip, from));
        from = tip;
      }

      assert.ok("repacked" in (await repo.gc()));
      assert.equal((await livePacks(sql)).length, 1);
      await readsEvery(repo, r.files);
      await clonedAsGitHas(repo, r.git);
      assert.deepEqual(paths, ["stored"]);
    } finally {
      r.git.remove();
    }
  });

  it("a refused push made live by a later one drops what was stored since", async () => {
    const r = resent();
    const sql = memorySql();
    const { repo, paths } = watching(sql);

    try {
      await repo.init({ defaultBranch: "main" });
      await repo.receive(r.second.pack, to(r.second.tip, null));
      assert.deepEqual([...(await repo.refs())], []);
      await repo.receive(r.first.pack, to(r.first.tip, null));
      assert.deepEqual((await repo.updateRefs(to(r.second.tip, r.first.tip))).results.map((x) => x.ok), [true]);
      assert.equal(await twice(sql), 0);
      await readsEvery(repo, r.files);
      await clonedAsGitHas(repo, r.git);
      assert.deepEqual(paths, ["stored"]);
    } finally {
      r.git.remove();
    }
  });

  it("a file the file API stored loose is kept loose, and the pushed copy is dropped", async () => {
    const r = resent();
    const sql = memorySql();
    const { repo, paths } = watching(sql);

    try {
      await repo.init({ defaultBranch: "main" });
      await repo.commit({ expect: "any", branch: "api", changes: { "f.txt": OLD }, message: "by the file API" });
      await repo.receive(r.first.pack, to(r.first.tip, null));
      await repo.receive(r.second.pack, to(r.second.tip, r.first.tip));
      assert.equal(await twice(sql), 0);
      await readsEvery(repo, r.files);

      const refs = await repo.refs();
      const stream = await repo.send([...refs.values()], [], { ofs: true, thin: false });
      const parts: Buffer[] = [];

      for await (const c of stream.chunks) parts.push(c);

      r.git.bytes(Buffer.concat(parts), "index-pack", "--strict", "--stdin");
      assert.deepEqual(paths, ["stored"]);
    } finally {
      r.git.remove();
    }
  });

  it("asks for a gc when most of its pack is what was stored, and the gc rewrites it", async () => {
    const git = new Git();
    const sql = memorySql();
    const { repo, paths } = watching(sql);

    try {
      await repo.init({ defaultBranch: "main" });
      git.write("big.bin", randomBytes(100_000));

      const first = git.commit("big");

      await repo.receive(git.pack([first]), to(first, null));
      git.write("small.txt", "small\n");

      const tip = git.commit("small");

      await repo.receive(git.pack([tip]), to(tip, first));
      assert.equal(await repo.needsGc(), true);
      await clonedAsGitHas(repo, git);
      assert.ok("repacked" in (await repo.gc()));
      assert.equal(await repo.needsGc(), false);
      await clonedAsGitHas(repo, git);
      assert.deepEqual(paths, ["stored", "stored"]);
    } finally {
      git.remove();
    }
  });
});
