import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHAIN_PACKS, FREE_WHOLE_BASE_BYTES } from "../src/limits.js";
import { Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { clonedAsGitHas, newRepo, readsAsGitDoes, smallPushes } from "./repos.js";
import { memorySql, spied } from "./sqlite.js";

const wholeBases = (sql: ReturnType<typeof memorySql>) => sql.execute<{ oid: string; stored: number }>("SELECT oid, length(z) AS stored FROM whole_bases ORDER BY rowid");

async function pushEach(git: Git, repo: Repository) {
  let had: string | null = null;

  for (const tip of git.run("rev-list", "--reverse", "main").split("\n")) {
    const { results } = await repo.receive(git.pack(had === null ? [tip] : [tip, `^${had}`], "--delta-base-offset", "--thin"), [{ name: "refs/heads/main", expect: had, to: tip }]);

    assert.deepEqual(results.map((r) => r.ok), [true]);
    had = tip;
  }
}

async function withGit(work: (git: Git) => Promise<void>) {
  const git = new Git();

  try {
    await work(git);
  } finally {
    git.remove();
  }
}

function commitVersions(git: Git, versions: string[]) {
  const commits = versions.map((v, i) => `commit refs/heads/main\ncommitter t <t@t> ${i} +0000\ndata 2\nc\nM 644 inline big\ndata ${v.length}\n${v}\n`);

  git.bytes(Buffer.from(commits.join("")), "fast-import", "--quiet");
}

const bigVersions = (count: number, seed: string) => {
  const lines = Array.from({ length: 80_000 }, (_, i) => `${seed} ${i} ${(i * 2_654_435_761) % 4_294_967_291} ${(i * 1_597_334_677) % 4_294_967_279}`);

  return Array.from({ length: count }, (_, v) => {
    lines[v * 31] = `edited in ${v}`;

    return `${lines.join("\n")}\n`;
  });
};

describe("bases a push keeps whole", () => {
  it("a cold read after 300 small pushes asks SQLite no more than after 100, and gives what git gives", () => withGit(async (git) => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    await smallPushes(git, repo, 300);

    const asked = async (ref: string) => {
      let n = 0;

      assert.equal(Buffer.from(await new Repository(spied(sql, () => void n++)).read(ref, "f0") ?? []).toString(), `${git.run("show", `${ref}:f0`)}\n`);

      return n;
    };

    const [early, late] = [await asked(git.run("rev-parse", "main~200")), await asked(git.run("rev-parse", "main"))];

    assert.ok(late <= early + 3 * CHAIN_PACKS, `${late} statements, ${early} after 100 pushes`);
    await clonedAsGitHas(repo, git);
  }));

  it("a file of 2 MiB edited in each of 40 pushes reads at every version", () => withGit(async (git) => {
    const repo = await newRepo();

    commitVersions(git, bigVersions(40, "line"));
    await pushEach(git, repo);
    await readsAsGitDoes(repo, git, "big", 40);
  }));

  it("a file of 2 MiB edited in each of 40 pushes still reads at every version once gc has joined their packs, and again after the joined pack is joined", () => withGit(async (git) => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    commitVersions(git, bigVersions(40, "line"));
    await pushEach(git, repo);

    for (let joined = 0; joined < 2; joined++) {
      const gc = await repo.gc();

      assert.ok("repacked" in gc && gc.repacked > 0, JSON.stringify(gc));
      await readsAsGitDoes(new Repository(sql), git, "big", 40 + 17 * joined);
      await clonedAsGitHas(new Repository(sql), git);

      git.run("symbolic-ref", "HEAD", "refs/heads/main");
      git.run("reset", "-q", "--hard");

      for (let i = 0; i < 17; i++) {
        const had = git.run("rev-parse", "main");

        git.write("small", `${joined} ${i}\n`);

        const to = git.commit("small");

        await repo.receive(git.pack([to, `^${had}`], "--delta-base-offset", "--thin"), [{ name: "refs/heads/main", expect: had, to }]);
      }
    }
  }));

  it("gc keeps the newest whole bases within the larger of 8 MiB and a quarter of the packs, and a clone sends each object once", () => withGit(async (git) => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    commitVersions(git, bigVersions(160, "line"));
    await pushEach(git, repo);

    const before = await wholeBases(sql);
    const total = (rows: { stored: number }[]) => rows.reduce((n, r) => n + r.stored, 0);

    assert.ok(total(before) > FREE_WHOLE_BASE_BYTES, `${total(before)} bytes`);
    await repo.gc();

    const after = await wholeBases(sql);

    assert.deepEqual(after, before.slice(-after.length));
    assert.ok(after.length > 0 && total(after) <= FREE_WHOLE_BASE_BYTES, `${total(after)} bytes`);
    await clonedAsGitHas(repo, git);
  }));

  it("gc forgets the whole bases of objects no ref reaches", () => withGit(async (git) => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    await smallPushes(git, repo, 60);
    assert.ok((await wholeBases(sql)).length > 0);
    await repo.updateRefs([{ name: "refs/heads/main", expect: git.run("rev-parse", "main"), to: null }]);
    await repo.gc();
    assert.deepEqual(await wholeBases(sql), []);
  }));

  it("a store written before whole bases takes a push after it starts, and keeps one", () => withGit(async (git) => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    await smallPushes(git, repo, 60);
    await sql.execute("DROP TABLE whole_bases");

    const upgraded = new Repository(sql);

    await upgraded.migrate();

    const tip = git.run("rev-parse", "main");

    git.run("symbolic-ref", "HEAD", "refs/heads/main");
    git.run("reset", "--hard");
    git.write("f0", "after\n");
    git.commit("after");

    const { results } = await upgraded.receive(git.pack([git.run("rev-parse", "main"), `^${tip}`], "--delta-base-offset", "--thin"), [{ name: "refs/heads/main", expect: tip, to: git.run("rev-parse", "main") }]);

    assert.deepEqual(results.map((r) => r.ok), [true]);
    assert.ok((await wholeBases(sql)).length > 0);
    await clonedAsGitHas(upgraded, git);
  }));
});
