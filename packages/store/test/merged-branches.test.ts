import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import type { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { clonedAsGitHas, newRepo } from "./repos.js";
import { memorySql } from "./sqlite.js";

const MAIN = "refs/heads/main";
const TOPIC = "refs/heads/topic";

const isClean = (sql: Sql) => sql.execute("SELECT 1 FROM meta WHERE k = 'clean'").then((r) => r.length === 1);

interface Made {
  git: Git;
  sql: Sql;
  repo: Repository;
  base: string;
  topic: string;
}

async function topicPushed(): Promise<Made> {
  const git = new Git();
  const sql = memorySql();
  const repo = await newRepo(sql);

  git.write("a.txt", "a\n");

  const base = git.commit("base");

  git.run("checkout", "-q", "-b", "topic");
  git.write("t.bin", randomBytes(3000));
  git.commit("topic 1");
  git.write("t.txt", "t\n");

  const topic = git.commit("topic 2");

  git.run("checkout", "-q", "main");
  await repo.receive(git.pack([base, topic], "--delta-base-offset"), [{ name: MAIN, expect: null, to: base }, { name: TOPIC, expect: null, to: topic }]);

  return { git, sql, repo, base, topic };
}

const landed = async (repo: Repository, moves: { name: string; expect: string | null; to: string | null }[]) => assert.deepEqual((await repo.updateRefs(moves)).results.map((r) => r.ok), moves.map(() => true));

describe("a ref that leaves only history the default branch still reaches", () => {
  const kept: { what: string; run(m: Made): Promise<void> }[] = [
    {
      what: "a merged branch deleted",
      run: async ({ git, repo, base, topic }) => {
        git.write("m.txt", "m\n");
        git.commit("main goes on");
        git.run("merge", "-q", "--no-ff", "-m", "merge", "topic");

        const merged = git.run("rev-parse", "main");

        await repo.receive(git.pack([merged, `^${topic}`, `^${base}`], "--delta-base-offset"), [{ name: MAIN, expect: base, to: merged }]);
        await landed(repo, [{ name: TOPIC, expect: topic, to: null }]);
        git.run("branch", "-q", "-D", "topic");
      },
    },
    {
      what: "a branch deleted in the move that fast-forwards the default branch to it",
      run: async ({ git, repo, base, topic }) => {
        await landed(repo, [{ name: MAIN, expect: base, to: topic }, { name: TOPIC, expect: topic, to: null }]);
        git.run("merge", "-q", "--ff-only", "topic");
        git.run("branch", "-q", "-D", "topic");
      },
    },
    {
      what: "the default branch fast-forwarded to a branch pushed before",
      run: async ({ git, repo, base, topic }) => {
        await landed(repo, [{ name: MAIN, expect: base, to: topic }]);
        git.run("merge", "-q", "--ff-only", "topic");
      },
    },
    {
      what: "a branch forced back to a commit the default branch is at, its old tip kept by another branch",
      run: async ({ git, repo, base, topic }) => {
        await landed(repo, [{ name: "refs/heads/kept", expect: null, to: topic }]);
        await landed(repo, [{ name: TOPIC, expect: topic, to: base }]);
        git.run("branch", "kept", topic);
        git.run("branch", "-q", "-f", "topic", base);
      },
    },
  ];

  for (const { what, run } of kept) {
    it(`${what}: the repository stays clean and needs no gc`, async () => {
      const m = await topicPushed();

      try {
        await run(m);
        assert.deepEqual({ clean: await isClean(m.sql), needsGc: await m.repo.needsGc() }, { clean: true, needsGc: false });
        await clonedAsGitHas(m.repo, m.git);
      } finally {
        m.git.remove();
      }
    });
  }

  it("an unmerged branch deleted, or a default branch forced back, asks for a gc, which deletes what only it held", async () => {
    for (const back of [false, true]) {
      const m = await topicPushed();

      try {
        await landed(m.repo, [{ name: MAIN, expect: m.base, to: m.topic }]);

        if (back) await landed(m.repo, [{ name: MAIN, expect: m.topic, to: m.base }]);
        else await landed(m.repo, [{ name: MAIN, expect: m.topic, to: null }]);

        assert.equal(await isClean(m.sql), true, "the topic branch still holds it");
        await landed(m.repo, [{ name: TOPIC, expect: m.topic, to: null }]);
        assert.deepEqual({ clean: await isClean(m.sql), needsGc: await m.repo.needsGc() }, { clean: false, needsGc: true });
        await m.repo.gc();
        assert.deepEqual(await m.sql.execute("SELECT 1 FROM located WHERE oid = unhex(?)", m.topic), []);
        assert.deepEqual({ clean: await isClean(m.sql), needsGc: await m.repo.needsGc() }, { clean: true, needsGc: false });
      } finally {
        m.git.remove();
      }
    }
  });
});
