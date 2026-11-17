// Repository on an in-memory SQLite, with real git making the packs pushed to it and checking
// the packs it sends.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { callBudget, fetchBudget, pushBudget } from "../src/budget.js";
import { checkCommit } from "../src/commit.js";
import { ConflictError, InputError, LimitError, ReadOnlyError } from "../src/errors.js";
import { ZERO } from "../src/format/objects.js";
import { Repository } from "../src/repository.js";
import { unlimited } from "../src/seams.js";
import { memorySql } from "./sqlite.js";
import { author, budgetOf, fetchInto, newRepo, push, source, text } from "./repos.js";

describe("Repository: files", () => {
  it("commits files and reads them back", async () => {
    const repo = await newRepo();
    const first = await repo.commit({ changes: { "README.md": "hi\n", "src/a.ts": "a", "src/b/c.ts": new Uint8Array([1, 2]) }, message: "first", author }, callBudget(repo.limits));

    assert.deepEqual(first.moved, { name: "refs/heads/main", from: null, to: first.commit });
    assert.equal(text(await repo.read("main", "README.md", callBudget(repo.limits))), "hi\n");
    assert.equal(text(await repo.read("HEAD", "src/a.ts", callBudget(repo.limits))), "a");
    assert.deepEqual(await repo.read(first.commit, "src/b/c.ts", callBudget(repo.limits)), Buffer.from([1, 2]));
    assert.equal(await repo.read("main", "missing", callBudget(repo.limits)), null);
    assert.equal(await repo.read("main", "src", callBudget(repo.limits)), null, "a directory is not a file");
    assert.deepEqual((await repo.list("main", "", callBudget(repo.limits))).map((e) => e.name), ["README.md", "src"]);
    assert.deepEqual((await repo.list("main", "src", callBudget(repo.limits))).map((e) => [e.name, e.mode]), [["a.ts", "100644"], ["b", "40000"]]);
    assert.deepEqual(await repo.stat("main", "src/a.ts", callBudget(repo.limits)), { mode: "100644", oid: (await repo.list("main", "src", callBudget(repo.limits)))[0]?.oid, size: 1 });
    assert.equal(await repo.stat("nope", "a", callBudget(repo.limits)), null);

    const second = await repo.commit({ expect: first.commit, changes: { "src/a.ts": null, "new.txt": "n" }, message: "second" }, callBudget(repo.limits));

    assert.deepEqual(await repo.diff(first.commit, second.commit, callBudget(repo.limits)), [
      { path: "new.txt", status: "added" },
      { path: "src/a.ts", status: "deleted" },
    ]);

    const log = await repo.log("main", {}, callBudget(repo.limits));

    assert.deepEqual(log.map((c) => c.message), ["second\n", "first\n"]);
    assert.deepEqual(log[0]?.parents, [first.commit]);
    assert.equal((await repo.log("main", { offset: 1 }, callBudget(repo.limits)))[0]?.oid, first.commit);
    assert.equal((await repo.readCommit(second.commit, callBudget(repo.limits)))?.author.startsWith("grove <grove@localhost>"), true);
    assert.equal(await repo.readBlob(second.commit, callBudget(repo.limits)), null, "a commit is not a blob");
  });

  it("refuses a commit onto a branch that moved, and leaves the branch alone", async () => {
    const repo = await newRepo();
    const first = await repo.commit({ changes: { a: "1" }, message: "1" }, callBudget(repo.limits));

    await repo.commit({ changes: { a: "2" }, message: "2" }, callBudget(repo.limits));
    await assert.rejects(repo.commit({ expect: first.commit, changes: { a: "3" }, message: "3" }, callBudget(repo.limits)), ConflictError);
    await assert.rejects(repo.commit({ expect: null, changes: { a: "3" }, message: "3" }, callBudget(repo.limits)), ConflictError);
    assert.equal(text(await repo.read("main", "a", callBudget(repo.limits))), "2");
  });

  it("refuses paths a commit can't write and files over the limit", async () => {
    const repo = await newRepo();

    for (const path of ["../x", "/abs", "a//b", ".git/config", "a/./b"]) {
      await assert.rejects(repo.commit({ changes: { [path]: "x" }, message: "x" }, callBudget(repo.limits)), InputError, path);
    }

    await assert.rejects(repo.commit({ changes: { big: new Uint8Array((32 << 20) + 1) }, message: "x" }, callBudget(repo.limits)), LimitError);
    await assert.rejects(repo.commit({ branch: "bad..name", changes: { a: "x" }, message: "x" }, callBudget(repo.limits)), InputError);
  });

  it("finds a path written as a file and a directory among 200,000 others without comparing every pair", () => {
    const changes = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`dir/file${i}`, "x"]));
    const started = performance.now();

    checkCommit({ changes, message: "m" }, "refs/heads/main", unlimited, budgetOf());
    // Pairwise, as before, this was 2 * 10^10 comparisons: minutes.
    assert.ok(performance.now() - started < 3000, `${Math.round(performance.now() - started)} ms`);

    for (const paths of [["a", "a.txt", "a/b"], ["a/b/c", "a.b", "a"], ["x/y", "x/y/z"]]) {
      assert.throws(() => checkCommit({ changes: Object.fromEntries(paths.map((p) => [p, "x"])), message: "m" }, "refs/heads/main", unlimited, budgetOf()), /can't be a file and a directory/, paths.join(" "));
    }

    checkCommit({ changes: { "a/b": null, a: "x", "a.txt": "x" }, message: "m" }, "refs/heads/main", unlimited, budgetOf());
  });

  it("refuses every write when read-only", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await repo.seal({ readOnly: true, defaultBranchOnly: false });
      await assert.rejects(repo.commit({ changes: { a: "1" }, message: "1" }, callBudget(repo.limits)), ReadOnlyError);
      await assert.rejects(push(git, repo, ["main"]), ReadOnlyError);
      await assert.rejects(repo.updateRefs([{ name: "refs/heads/x", expect: null, to: null }], callBudget(repo.limits)), ReadOnlyError);
      assert.deepEqual(await repo.settings(), { defaultBranch: "main", readOnly: true });
    } finally {
      git.remove();
    }
  });
});

describe("Repository: bundle and unbundle (a clone)", () => {
  it("a bundle over the clone cap (one push's limit) is refused before anything is stored, and frees its source", async () => {
    const from = await newRepo();
    const to = new Repository(memorySql(), { limits: { ...unlimited, maxPushBytes: 64 << 10 } });

    await from.commit({ changes: { big: randomBytes(100_000) }, message: "100 KB that doesn't compress" }, callBudget(from.limits));
    await to.init({ defaultBranch: "main" });
    await assert.rejects(to.unbundle(await from.bundle(fetchBudget()), pushBudget(to.limits)), (e) => e instanceof LimitError && /over the limit of 0.0625 MiB/.test(e.message));
    assert.equal((await to.metrics()).objects, 0);
    assert.deepEqual(await to.refs(callBudget(to.limits)), new Map());
    // The source's share went with its stream: a gc takes the lock alone at once.
    assert.ok("deleted" in (await from.gc()));
  });
});

describe("Repository: clear", () => {
  it("empties the database for a host that can't destroy it once a push under way has landed, and refuses every write after", async () => {
    const git = source();
    const sql = memorySql();
    const atRefs = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();

    const repo = await newRepo(sql, { beforeRefUpdate: async () => {
      atRefs.resolve();
      await go.promise;
    } });

    try {
      await repo.commit({ changes: { a: "1" }, message: "1" }, callBudget(repo.limits));

      const pushing = push(git, repo, ["side=main"]);

      await atRefs.promise;

      const clearing = repo.clear();

      go.resolve();
      assert.ok((await pushing).results.every((r) => r.ok));
      await clearing;
      assert.deepEqual(await repo.refs(callBudget(repo.limits)), new Map());
      assert.equal((await repo.metrics()).objects, 0);

      // Every way a write begins, a late runner's included, is refused: nothing lands again.
      const other = await newRepo();

      await other.commit({ changes: { b: "2" }, message: "2" }, callBudget(other.limits));

      const writes: [string, () => Promise<object | void>][] = [
        ["commit", () => repo.commit({ changes: { a: "1" }, message: "1" }, callBudget(repo.limits))],
        ["push", () => push(git, repo, ["main"])],
        ["updateRefs", () => repo.updateRefs([{ name: "refs/heads/x", expect: null, to: null }], callBudget(repo.limits))],
        ["init", () => repo.init({ defaultBranch: "main" })],
        ["seal", () => repo.seal({ readOnly: false, defaultBranchOnly: false })],
        ["unbundle", async () => repo.unbundle(await other.bundle(fetchBudget()), pushBudget(repo.limits))],
      ];

      for (const [what, write] of writes) await assert.rejects(write, ReadOnlyError, what);

      assert.equal((await repo.metrics()).objects, 0);
      assert.deepEqual(await repo.refs(callBudget(repo.limits)), new Map());
    } finally {
      git.remove();
    }
  });
});

describe("Repository: refs", () => {
  it("creates, moves and deletes branches by compare-and-set, all or each", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ changes: { f: "1" }, message: "1" }, callBudget(repo.limits));
    const { commit: b } = await repo.commit({ changes: { f: "2" }, message: "2" }, callBudget(repo.limits));

    const created = await repo.updateRefs([{ name: "refs/heads/try", expect: null, to: a }], callBudget(repo.limits));

    assert.deepEqual(created.moved, [{ name: "refs/heads/try", from: null, to: a }]);

    const mixed = await repo.updateRefs([
      { name: "refs/heads/try", expect: a, to: b },
      { name: "refs/heads/main", expect: a, to: null },
      { name: "refs/heads/ghost", expect: null, to: "1".repeat(40) },
      { name: "refs/heads/bad..name", expect: null, to: a },
    ], callBudget(repo.limits));

    assert.deepEqual(mixed.results.map((r) => (r.ok ? "ok" : r.reason)), ["ok", "stale info (ref moved)", `missing commit ${"1".repeat(40)}`, "invalid ref name"]);
    assert.deepEqual(mixed.moved, [{ name: "refs/heads/try", from: a, to: b }]);

    const deleted = await repo.updateRefs([{ name: "refs/heads/try", expect: b, to: null }], callBudget(repo.limits));

    assert.deepEqual(deleted.moved, [{ name: "refs/heads/try", from: b, to: null }]);
    assert.deepEqual([...(await repo.refs(callBudget(repo.limits))).keys()], ["refs/heads/main"]);
  });
});

describe("Repository: packs", () => {
  it("receives a pack git made; every ref change comes back", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      const r = await push(git, repo, ["main", "feature", "refs/tags/v1"]);

      assert.equal(r.unpack, "ok");
      assert.equal(await repo.needsGc(), false);
      assert.deepEqual(r.moved.map((m) => m.name), ["refs/heads/main", "refs/heads/feature", "refs/tags/v1"]);
      assert.equal(text(await repo.read("main", "a/b/deep.txt", callBudget(repo.limits))), "deep\n");
      assert.equal(await repo.peel(git.run("rev-parse", "v1"), callBudget(repo.limits)), git.run("rev-parse", "main"));
      assert.equal((await repo.metrics()).objects, git.objects().size);
    } finally {
      git.remove();
    }
  });

  it("refuses a stale push and a broken one; only the stale one leaves garbage", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await push(git, repo, ["main=main~1"]);

      const stale = await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: ZERO.replace(/0/g, "1"), to: git.run("rev-parse", "main") }], pushBudget(repo.limits));

      assert.deepEqual(stale.results, [{ name: "refs/heads/main", ok: false, reason: "stale info (ref moved)" }]);
      assert.equal(await repo.needsGc(), true);

      const broken = git.pack(["main"]);

      broken.writeUInt32BE(broken.readUInt32BE(8) + 1, 8);

      const clean = await newRepo();
      const r = await clean.receive(broken, [{ name: "refs/heads/x", expect: null, to: git.run("rev-parse", "main") }], pushBudget(clean.limits));

      assert.notEqual(r.unpack, "ok");
      assert.equal(await clean.needsGc(), false);
      assert.deepEqual(r.moved, []);
    } finally {
      git.remove();
    }
  });

  it("refuses a push over the limits before storing anything", async () => {
    const git = source();
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 64 << 20, maxObjects: 3, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 } });

    await repo.init({ defaultBranch: "main" });

    try {
      const r = await push(git, repo, ["main"]);

      assert.match(r.unpack, /over the limit of 3/);
      assert.equal(await repo.needsGc(), false);
      assert.equal((await repo.metrics()).objects, 0);
    } finally {
      git.remove();
    }
  });

  it("sends packs git accepts: a clone, and a fetch of only what's new", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await push(git, repo, ["main"]);

      const main = git.run("rev-parse", "main");
      const clone = await fetchInto(repo, [main]);

      git.verifyPack(clone.pack, main);

      const common = await repo.have([git.run("rev-parse", "main~1"), "f".repeat(40)], fetchBudget());

      assert.deepEqual(common, [git.run("rev-parse", "main~1")]);

      const fetch = await fetchInto(repo, [main], common);

      // The new commit, its root tree and the changed README.
      assert.equal(fetch.objects, 3);
    } finally {
      git.remove();
    }
  });
});
