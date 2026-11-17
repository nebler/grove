// What a reader can get: only what refs reach, and all of it; a gc waits for the reads under way.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { callBudget, fetchBudget, pushBudget } from "../src/budget.js";
import { InputError } from "../src/errors.js";
import { Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { gated, memorySql } from "./sqlite.js";

const text = (b: Uint8Array | null) => (b === null ? null : Buffer.from(b).toString("utf8"));

async function newRepo(): Promise<Repository> {
  const repo = new Repository(memorySql());

  await repo.init({ defaultBranch: "main" });

  return repo;
}

/** main with two commits, and a branch `other` with a commit of its own holding a secret. */
function source(): Git {
  const git = new Git();

  git.write("README.md", "hello\n");
  git.commit("first");
  git.run("checkout", "-q", "-b", "other");
  git.write("secret.txt", "s3cret\n");
  git.commit("other");
  git.run("checkout", "-q", "main");
  git.write("README.md", "hello again\n");
  git.commit("second");

  return git;
}

async function pushAll(git: Git, repo: Repository) {
  const refs = ["main", "other"];

  await repo.receive(git.pack(refs), refs.map((r) => ({ name: `refs/heads/${r}`, expect: null, to: git.run("rev-parse", r) })), pushBudget(repo.limits));
}

async function drain(chunks: AsyncGenerator<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];

  for await (const c of chunks) parts.push(c);

  return Buffer.concat(parts);
}

describe("reads", () => {
  it("a fetch planned before its branch is deleted still sends its whole pack; the gc waiting for it then collects the branch", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await pushAll(git, repo);

      const other = git.run("rev-parse", "other");
      const stream = await repo.send([other], [], { ofs: true, thin: false }, fetchBudget());

      await repo.updateRefs([{ name: "refs/heads/other", expect: other, to: null }], callBudget(repo.limits));

      const gc = repo.gc();

      git.verifyPack(await drain(stream.chunks), other);

      const after = await gc;

      assert.ok("deleted" in after && after.deleted === 3, JSON.stringify(after));
      assert.equal(await repo.needsGc(), false);
    } finally {
      git.remove();
    }
  });

  it("refuses wants and by-id reads of what no ref reaches: a refused push's objects", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      const other = git.run("rev-parse", "other");
      const blob = git.run("rev-parse", "other:secret.txt");

      // A branch at a blob is refused; the push's objects stay in quarantine.
      await repo.receive(git.pack(["other"]), [{ name: "refs/heads/x", expect: null, to: blob }], pushBudget(repo.limits));
      assert.deepEqual(await repo.refs(callBudget(repo.limits)), new Map());
      await assert.rejects(repo.send([other], [], { ofs: true, thin: false }, fetchBudget()), (e) => e instanceof InputError && /not our ref/.test(e.message));
      assert.equal(await repo.readBlob(blob, callBudget(repo.limits)), null);
      assert.equal(await repo.readCommit(other, callBudget(repo.limits)), null);
      assert.equal(await repo.read(other, "secret.txt", callBudget(repo.limits)), null);
    } finally {
      git.remove();
    }
  });

  it("a thin pack's delta base must be out of quarantine: a refused push's object can't be one", async () => {
    const git = new Git();
    const repo = await newRepo();

    try {
      git.write("big.txt", `${"a line of text that deltas well\n".repeat(2000)}`);
      git.commit("base");
      git.write("big.txt", `${"a line of text that deltas well\n".repeat(2000)}one more\n`);
      git.commit("edit");

      const base = git.run("rev-parse", "HEAD~1");
      const edit = git.run("rev-parse", "HEAD");

      // Refused (a branch at a tree): the base commit's objects stay in quarantine.
      await repo.receive(git.pack(["HEAD~1"]), [{ name: "refs/heads/x", expect: null, to: git.run("rev-parse", "HEAD~1^{tree}") }], pushBudget(repo.limits));

      const thin = await repo.receive(git.pack([edit, `^${base}`], "--thin"), [{ name: "refs/heads/main", expect: null, to: edit }], pushBudget(repo.limits));

      assert.match(thin.unpack, /base/, JSON.stringify(thin));
      assert.deepEqual(await repo.refs(callBudget(repo.limits)), new Map());
    } finally {
      git.remove();
    }
  });

  it("seal with defaultBranchOnly: the dropped branch's objects are deleted before the fork is ready, so no read or write can name them; the kept branch reads at once", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await pushAll(git, repo);

      const main = git.run("rev-parse", "main");
      const other = git.run("rev-parse", "other");
      const before = (await repo.metrics()).objects;

      await repo.seal({ defaultBranchOnly: true, readOnly: false }, 1);
      assert.deepEqual([...(await repo.refs(callBudget(repo.limits))).keys()], ["refs/heads/main"]);
      assert.equal((await repo.metrics()).objects, before - 3, "the dropped commit, tree and blob are gone");
      assert.equal(await repo.needsGc(), false);
      assert.equal(await repo.readCommit(other, callBudget(repo.limits)), null);
      await assert.rejects(repo.send([other], [], { ofs: true, thin: false }, fetchBudget()), /not our ref/);

      const { results } = await repo.updateRefs([{ name: "refs/heads/back", expect: null, to: other }], callBudget(repo.limits));

      assert.deepEqual(results, [{ name: "refs/heads/back", ok: false, reason: `missing commit ${other}` }], "a writer who knows the oid can't bring it back");
      assert.equal((await repo.readCommit(main, callBudget(repo.limits)))?.oid, main);
      assert.equal(text(await repo.readBlob(git.run("rev-parse", "main:README.md"), callBudget(repo.limits))), "hello again\n");
      assert.equal((await repo.log(main, {}, callBudget(repo.limits))).length, 2);
      git.verifyPack(await drain((await repo.send([main], [], { ofs: true, thin: false }, fetchBudget())).chunks), main);
    } finally {
      git.remove();
    }
  });

  it("a fetch planned with include-tag before its tag is deleted still sends the tag, and the gc waits for it", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      git.run("tag", "-a", "v1", "-m", "v1", "main");
      await pushAll(git, repo);

      const tag = git.run("rev-parse", "v1");

      await repo.receive(git.pack(["v1"]), [{ name: "refs/tags/v1", expect: null, to: tag }], pushBudget(repo.limits));

      const main = git.run("rev-parse", "main");
      const pack = await repo.send([main], [], { ofs: true, thin: false, includeTag: true }, fetchBudget());

      await repo.updateRefs([{ name: "refs/tags/v1", expect: tag, to: null }], callBudget(repo.limits));

      const gc = repo.gc();
      const bytes = await drain(pack.chunks);

      assert.ok("deleted" in (await gc));
      const got = new Git();

      try {
        got.bytes(bytes, "index-pack", "--stdin");
        assert.equal(got.run("cat-file", "-t", tag), "tag");
      } finally {
        got.remove();
      }
    } finally {
      git.remove();
    }
  });
  it("a read under way when its branch moves answers as of where it began; the gc waits for it, then collects what it read", async () => {
    type Read = string | number | string[] | null | undefined;

    // Each reader, and what it reads at the old commit.
    const readers: [string, (r: Repository) => Promise<Read>, Read][] = [
      ["read", async (r) => text(await r.read("main", "a", callBudget(r.limits))), "old"],
      ["stat", async (r) => (await r.stat("main", "a", callBudget(r.limits)))?.size, 3],
      ["list", async (r) => (await r.list("main", "", callBudget(r.limits))).map((e) => e.name), ["a"]],
      ["log", async (r) => (await r.log("main", {}, callBudget(r.limits))).map((c) => c.message), ["old\n"]],
    ];

    for (const [name, reader, want] of readers) {
      let held = "";
      const g = gated(memorySql(), (q, p) => q.includes("length(z) AS stored") && p.includes(held));
      const repo = new Repository(g.sql);

      await repo.init({ defaultBranch: "main" });

      const old = await repo.commit({ changes: { a: "old" }, message: "old" }, callBudget(repo.limits));
      const fresh = await repo.commit({ branch: "other", expect: null, changes: { a: "new" }, message: "new" }, callBudget(repo.limits));

      // The old commit for log, its tree for the others: held after the reader has resolved main.
      held = name === "log" ? old.commit : ((await repo.readCommit(old.commit, callBudget(repo.limits)))?.tree ?? "");

      const reading = reader(repo);

      await g.reached;
      await repo.updateRefs([{ name: "refs/heads/main", expect: old.commit, to: fresh.commit }], callBudget(repo.limits));

      const gc = repo.gc();

      g.release();
      assert.deepEqual(await reading, want, name);

      const done = await gc;

      assert.ok("deleted" in done && done.deleted === 3, `${name}: gc collected the old commit, its tree and its blob`);
    }
  });
});
