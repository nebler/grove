// What a fork or copy keeps of its source: refs and what they reach, its
// dead objects only until gc, and no row that isn't the object it claims to be.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { callBudget } from "../src/budget.js";
import { PAGE_BYTES } from "../src/copy.js";
import { KIND_REFS, decodePage, decodeRows } from "../src/copy-pages.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { newRepo, push, source } from "./repos.js";
import { memorySql } from "./sqlite.js";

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

async function copy(from: Repository, to: Repository) {
  for (let c = await to.copyFrom("src", 1); c !== null;) c = await to.importPage(await from.exportPage(c), 1, callBudget(to.limits));
}

describe("forks and copies", () => {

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

  it("captures 40,001 refs in pages of at most PAGE_BYTES (it sent them in one)", async () => {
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

      cursor = await to.importPage(page, 1, callBudget(to.limits));
    }

    assert.ok(refsPages.every((p) => p.length <= PAGE_BYTES), `refs pages of ${refsPages.map((p) => p.length).join(", ")} bytes`);
    assert.ok(refsPages.length > 1);
    assert.deepEqual(await to.refs(callBudget(to.limits)), await from.refs(callBudget(from.limits)));
  });

});
