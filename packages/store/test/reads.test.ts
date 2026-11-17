// What a reader can get: only what refs reach, and all of it, even while gc runs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { InputError } from "../src/errors.js";
import { Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { memorySql } from "./sqlite.js";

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

  await repo.receive(git.pack(refs), refs.map((r) => ({ name: `refs/heads/${r}`, expect: null, to: git.run("rev-parse", r) })));
}

async function drain(chunks: AsyncGenerator<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];

  for await (const c of chunks) parts.push(c);

  return Buffer.concat(parts);
}

describe("reads", () => {
  it("a fetch planned before its branch is deleted and gc runs still sends its whole pack", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await pushAll(git, repo);

      const other = git.run("rev-parse", "other");
      const stream = await repo.send([other], [], { ofs: true, thin: false });

      await repo.updateRefs([{ name: "refs/heads/other", expect: other, to: null }]);

      const kept = await repo.gc();

      assert.ok("deleted" in kept && kept.deleted === 0, `the fetch's pin keeps its objects: ${JSON.stringify(kept)}`);
      git.verifyPack(await drain(stream.chunks), other);

      // Sent: the pin is gone, and the next gc takes the branch's own objects.
      const after = await repo.gc();

      assert.ok("deleted" in after && after.deleted === 3, JSON.stringify(after));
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
      await repo.receive(git.pack(["other"]), [{ name: "refs/heads/x", expect: null, to: blob }]);
      assert.deepEqual(await repo.refs(), new Map());
      await assert.rejects(repo.send([other], [], { ofs: true, thin: false }), (e) => e instanceof InputError && /not our ref/.test(e.message));
      assert.equal(await repo.readBlob(blob), null);
      assert.equal(await repo.readCommit(other), null);
      assert.equal(await repo.read(other, "secret.txt"), null);
    } finally {
      git.remove();
    }
  });

  it("keepOnly: a fork's dropped branch can't be read by id or fetched; gc deletes it and frees the kept one", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await pushAll(git, repo);

      const main = git.run("rev-parse", "main");
      const other = git.run("rev-parse", "other");

      await repo.keepOnly("refs/heads/main");
      assert.deepEqual([...(await repo.refs()).keys()], ["refs/heads/main"]);
      assert.equal(await repo.readBlob(git.run("rev-parse", "other:secret.txt")), null);
      await assert.rejects(repo.send([other], [], { ofs: true, thin: false }), /not our ref/);
      assert.equal(await repo.needsGc(), true);

      const gc = await repo.gc();

      assert.ok("deleted" in gc && gc.deleted === 3, JSON.stringify(gc));
      assert.equal((await repo.readCommit(main))?.oid, main, "what main reaches is out of quarantine again");
      assert.equal(await repo.needsGc(), false);
      git.verifyPack(await drain((await repo.send([main], [], { ofs: true, thin: false })).chunks), main);
    } finally {
      git.remove();
    }
  });
});
