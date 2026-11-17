// What a fork or copy keeps of its source: refs and what they reach, not the source's readers, its
// dead objects only until gc, and no row that isn't the object it claims to be.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { callBudget, fetchBudget } from "../src/budget.js";
import { PAGE_BYTES } from "../src/copy.js";
import { KIND_REFS, decodePage, decodeRows } from "../src/copy-pages.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { fetchInto, newRepo, push, source } from "./repos.js";
import { forkSql, memorySql } from "./sqlite.js";

/** main, and a branch `other` with a commit of its own. */
function twoBranches(): Git {
  const git = new Git();

  git.write("README.md", "hello\n");
  git.commit("first");
  git.run("checkout", "-q", "-b", "other");
  git.write("secret.txt", "s3cret\n");
  git.commit("other");
  git.run("checkout", "-q", "main");

  return git;
}

async function drain(chunks: AsyncGenerator<Buffer>) {
  for await (const c of chunks) void c;
}

async function copy(from: Repository, to: Repository) {
  for (let c = await to.copyFrom("src", 1); c !== null;) c = await to.importPage(await from.exportPage(c), 1, callBudget(to.limits));
}

describe("forks and copies", () => {
  it("a fork taken while a fetch of the source pins a branch: its seal drops the source's pin, so no gc brings the dropped branch back", async () => {
    const git = twoBranches();
    const sql = memorySql();
    const source = await newRepo(sql);

    try {
      await push(git, source, ["main", "other"]);

      const other = git.run("rev-parse", "other");
      const fetching = await source.send([other], [], { ofs: true, thin: false }, fetchBudget());
      // As a host forks a database: all of it, the source's pin (its exports row) included.
      const fork = new Repository(await forkSql(sql));

      await fork.migrate();
      await drain(fetching.chunks);
      await fork.seal({ readOnly: false, defaultBranchOnly: true }, 1);
      assert.equal(await fork.readCommit(other, callBudget(fork.limits)), null);
      assert.ok("deleted" in (await fork.gc()));
      assert.equal(await fork.readCommit(other, callBudget(fork.limits)), null, "gc kept it for no reader, and published it");
      assert.equal((await fork.metrics()).objects, 3);
      assert.equal(await fork.needsGc(), false);
    } finally {
      git.remove();
    }
  });

  it("a seal stopped after it dropped the other refs: its retry still deletes what they reached", async () => {
    const git = twoBranches();
    const inner = memorySql();
    let failAt = -1;
    let transactions = 0;

    // The process dies at transaction `failAt`: it throws, and nothing of it lands.
    const sql: Sql = {
      execute: (q, ...p) => inner.execute(q, ...p),
      transaction: (fn) => (transactions++ === failAt ? Promise.reject(new Error("killed")) : inner.transaction(fn)),
    };

    const repo = await newRepo(sql);

    try {
      await push(git, repo, ["main", "other"]);
      failAt = transactions + 1;
      await assert.rejects(repo.seal({ readOnly: false, defaultBranchOnly: true }, 1), /killed/);
      assert.deepEqual([...(await repo.refs(callBudget(repo.limits))).keys()], ["refs/heads/main"], "the first step landed");
      assert.equal((await repo.metrics()).objects, 6, "its gc didn't");
      await repo.seal({ readOnly: false, defaultBranchOnly: true }, 2);
      assert.equal((await repo.metrics()).objects, 3);
    } finally {
      git.remove();
    }
  });

  it("a copy holds the source's dead objects unreadable and marked for gc, which deletes them", async () => {
    const git = twoBranches();
    const source = await newRepo();
    const target = await newRepo();

    try {
      await push(git, source, ["main", "other"]);

      const other = git.run("rev-parse", "other");

      // Deleted, not yet collected: still in the source's tables, and so in its pages.
      await source.updateRefs([{ name: "refs/heads/other", expect: other, to: null }], callBudget(source.limits));
      await copy(source, target);
      assert.equal((await target.metrics()).objects, 6);
      assert.equal(await target.readCommit(other, callBudget(target.limits)), null);
      assert.equal(await target.needsGc(), true);

      const gc = await target.gc();

      assert.ok("deleted" in gc && gc.deleted === 3, JSON.stringify(gc));
      assert.equal(await target.needsGc(), false);
    } finally {
      git.remove();
    }
  });

  it("a copy page whose row isn't the object it claims lands nothing", async () => {
    const git = twoBranches();
    const source = await newRepo();
    const target = await newRepo();

    try {
      await push(git, source, ["main"]);

      const refs = await target.importPage(await source.exportPage(await target.copyFrom("src", 1) ?? ""), 1, callBudget(target.limits));
      const page = await source.exportPage(refs ?? "");

      // The first row's oid (after the page's 17-byte head), one bit off.
      page.writeUInt8(page.readUInt8(17) ^ 1, 17);
      await assert.rejects(target.importPage(page, 1, callBudget(target.limits)), /claims to be/);
      assert.equal((await target.metrics()).objects, 0);
    } finally {
      git.remove();
    }
  });
});

describe("copies, page by page", () => {
  it("copies a repository page by page into an empty one, and resumes after a stop", async () => {
    const git = source();
    const from = await newRepo();
    const sql = memorySql();
    const to = await newRepo(sql);

    try {
      await push(git, from, ["main", "feature", "refs/tags/v1"]);

      let cursor = await to.copyFrom("ns/src", 1);
      let pages = 0;

      while (cursor !== null) {
        cursor = await to.importPage(await from.exportPage(cursor), 1, callBudget(to.limits));
        pages++;

        // Stop half-way once, as a killed copy would, and resume from what was recorded; a gc
        // in between must keep the objects no ref reaches yet.
        if (pages === 2) {
          const restarted = await newRepo(sql);

          assert.deepEqual(await restarted.gc(), { deferred: "a copy is under way" });
          cursor = await restarted.copyFrom("ns/src", 1);
        }
      }

      assert.deepEqual(await to.refs(callBudget(to.limits)), await from.refs(callBudget(from.limits)));
      assert.deepEqual(await to.metrics(), await from.metrics());
      assert.equal(await to.copiedFrom(), "ns/src");
      assert.equal(await to.copyFrom("ns/src", 1), null, "done stays done");
    } finally {
      git.remove();
    }
  });

  it("keeps what the captured refs reach when the source's gc runs mid-copy, and resumes only from its own source", async () => {
    const git = source();
    const from = await newRepo();
    const to = await newRepo();

    try {
      await push(git, from, ["main", "feature", "refs/tags/v1"]);

      const head = git.run("rev-parse", "main");
      let cursor = await to.importPage(await from.exportPage((await to.copyFrom("ns/src", 1)) ?? ""), 1, callBudget(to.limits));

      // A force-push and deletes leave the captured commit unreachable from the source's refs.
      await from.updateRefs([
        { name: "refs/heads/main", expect: head, to: git.run("rev-parse", "main~1") },
        { name: "refs/heads/feature", expect: head, to: null },
        { name: "refs/tags/v1", expect: git.run("rev-parse", "v1"), to: null },
      ], callBudget(from.limits));
      const gc = await from.gc();

      assert.ok("deleted" in gc && gc.deleted === 0, `the export session keeps the captured graph: ${JSON.stringify(gc)}`);
      await assert.rejects(to.copyFrom("ns/other", 1), /a copy of ns\/src, not of ns\/other/);

      while (cursor !== null) cursor = await to.importPage(await from.exportPage(cursor), 1, callBudget(to.limits));

      assert.equal(await to.resolve("main", callBudget(to.limits)), head);
      assert.equal((await to.readCommit(head, callBudget(to.limits)))?.oid, head);
      assert.deepEqual(await to.diff(git.run("rev-parse", "main~1"), head, callBudget(to.limits)), [{ path: "README.md", status: "modified" }]);
    } finally {
      git.remove();
    }
  });

  it("holds a page to PAGE_BYTES, or one row larger than that, framing included", async () => {
    const from = await newRepo();
    const to = await newRepo();
    const big = () => randomBytes(3 << 20).toString("base64").slice(0, 3 << 20);
    // Random bytes don't compress: this row alone is over a page.
    const huge = randomBytes(5 << 20);

    await from.commit({ changes: { a: big(), b: big(), c: big(), d: huge }, message: "three files of 3 MiB and one of 5" }, callBudget(from.limits));

    const pages: Buffer[] = [];

    for (let cursor = await to.copyFrom("ns/src", 1); cursor !== null;) {
      const page = await from.exportPage(cursor);

      pages.push(page);
      cursor = await to.importPage(page, 1, callBudget(to.limits));
    }

    const over = pages.filter((p) => p.length > PAGE_BYTES);

    assert.equal(over.length, 1, `pages of ${pages.map((p) => p.length).join(", ")} bytes`);
    assert.equal(decodeRows(decodePage(over[0] ?? Buffer.alloc(0)).body).length, 1, "the large page holds that row alone");
    assert.deepEqual(await to.refs(callBudget(to.limits)), await from.refs(callBudget(from.limits)));
  });

  it("captures 40,001 refs in pages of at most PAGE_BYTES (it sent them in one), at one moment: a ref moved meanwhile starts it over", async () => {
    const sql = memorySql();
    const from = await newRepo(sql);
    const to = await newRepo();
    const { commit } = await from.commit({ changes: { a: "a" }, message: "a" }, callBudget(from.limits));

    // As successive pushes, each under its limit, leave them; inserted directly to keep the test light.
    await sql.execute("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40000) INSERT INTO refs SELECT printf('refs/tags/v%0100d', i), ? FROM n", commit);

    const refsPages: Buffer[] = [];
    let cursor = await to.copyFrom("ns/src", 1);

    while (cursor !== null) {
      const page = await from.exportPage(cursor);

      if (decodePage(page).kind === KIND_REFS) refsPages.push(page);

      // After the first refs page, a push moves a ref: the capture so far is of another moment.
      if (refsPages.length === 1 && cursor === "refs") await from.updateRefs([{ name: "refs/heads/late", expect: null, to: commit }], callBudget(from.limits));

      cursor = await to.importPage(page, 1, callBudget(to.limits));
    }

    const sessions = new Set(refsPages.map((p) => decodePage(p).session));

    assert.ok(refsPages.every((p) => p.length <= PAGE_BYTES), `refs pages of ${refsPages.map((p) => p.length).join(", ")} bytes`);
    assert.equal(sessions.size, 2, "the moved ref began a new session");
    assert.ok(refsPages.length > 2);
    assert.deepEqual(await to.refs(callBudget(to.limits)), await from.refs(callBudget(from.limits)));
  });

  it("starts over when its session expires between pages, and still lands only whole graphs", async () => {
    const git = source();
    const sql = memorySql();
    const from = await newRepo(sql);
    const to = await newRepo();

    try {
      await push(git, from, ["main", "feature"]);

      let cursor = await to.importPage(await from.exportPage((await to.copyFrom("ns/src", 1)) ?? ""), 1, callBudget(to.limits));

      // The copy stalls past its session, the source moves on, and its gc runs.
      await sql.execute("UPDATE exports SET expires = 0");
      await from.updateRefs([{ name: "refs/heads/feature", expect: git.run("rev-parse", "feature"), to: null }], callBudget(from.limits));
      assert.ok("deleted" in (await from.gc()));

      while (cursor !== null) cursor = await to.importPage(await from.exportPage(cursor), 1, callBudget(to.limits));

      assert.deepEqual(await to.refs(callBudget(to.limits)), await from.refs(callBudget(from.limits)));
      git.verifyPack((await fetchInto(to, [git.run("rev-parse", "main")])).pack, git.run("rev-parse", "main"));
    } finally {
      git.remove();
    }
  });
});
