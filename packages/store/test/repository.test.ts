// Repository on an in-memory SQLite, with real git making the packs pushed to it and checking
// the packs it sends.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { PAGE_BYTES } from "../src/copy.js";
import { decodePage, decodeRows } from "../src/copy-pages.js";
import { ConflictError, InputError, LimitError, ReadOnlyError } from "../src/errors.js";
import { ZERO } from "../src/format/objects.js";
import { Repository } from "../src/repository.js";
import type { Hooks } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { memorySql } from "./sqlite.js";

const text = (b: Uint8Array | null) => (b === null ? null : Buffer.from(b).toString("utf8"));
const author = { name: "agent", email: "agent@grove" };

async function newRepo(sql: Sql = memorySql(), hooks: Hooks = {}): Promise<Repository> {
  const repo = new Repository(sql, { hooks, limits: { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20 } });

  await repo.init({ defaultBranch: "main" });

  return repo;
}

/** A git repository with two commits on main, a branch and an annotated tag. */
function source(): Git {
  const git = new Git();

  git.write("README.md", "hello\n");
  git.write("a/b/deep.txt", "deep\n");
  git.commit("first");
  git.write("README.md", "hello again\n");
  git.commit("second");
  git.run("branch", "feature");
  git.run("tag", "-a", "v1", "-m", "tag");

  return git;
}

/** Pushes `git`'s revisions to `repo` as git would: a pack of all of them, then each ref (`ref` or `ref=rev`) created. */
async function push(git: Git, repo: Repository, refs: string[]) {
  const pairs = refs.map((r) => {
    const [name = r, rev = r] = r.split("=");

    return { name: name.startsWith("refs/") ? name : `refs/heads/${name}`, rev };
  });

  const pack = git.pack(pairs.map((p) => p.rev), "--delta-base-offset");

  return repo.receive(pack, pairs.map((p) => ({ name: p.name, expect: null, to: git.run("rev-parse", p.rev) })));
}

/** Reads a pack `repo` sends into a fresh git repository, which fsck checks; returns its object count. */
async function fetchInto(repo: Repository, want: string[], common: string[] = [], thin = false): Promise<{ objects: number; pack: Buffer }> {
  const stream = await repo.send(want, common, { ofs: true, thin });
  const parts: Buffer[] = [];

  for await (const c of stream.chunks) parts.push(c);

  return { objects: stream.objects, pack: Buffer.concat(parts) };
}

describe("Repository: files", () => {
  it("commits files and reads them back", async () => {
    const repo = await newRepo();
    const first = await repo.commit({ changes: { "README.md": "hi\n", "src/a.ts": "a", "src/b/c.ts": new Uint8Array([1, 2]) }, message: "first", author });

    assert.deepEqual(first.moved, { name: "refs/heads/main", from: null, to: first.commit });
    assert.equal(text(await repo.read("main", "README.md")), "hi\n");
    assert.equal(text(await repo.read("HEAD", "src/a.ts")), "a");
    assert.deepEqual(await repo.read(first.commit, "src/b/c.ts"), Buffer.from([1, 2]));
    assert.equal(await repo.read("main", "missing"), null);
    assert.equal(await repo.read("main", "src"), null, "a directory is not a file");
    assert.deepEqual((await repo.list("main")).map((e) => e.name), ["README.md", "src"]);
    assert.deepEqual((await repo.list("main", "src")).map((e) => [e.name, e.mode]), [["a.ts", "100644"], ["b", "40000"]]);
    assert.deepEqual(await repo.stat("main", "src/a.ts"), { mode: "100644", oid: (await repo.list("main", "src"))[0]?.oid, size: 1 });
    assert.equal(await repo.stat("nope", "a"), null);

    const second = await repo.commit({ expect: first.commit, changes: { "src/a.ts": null, "new.txt": "n" }, message: "second" });

    assert.deepEqual(await repo.diff(first.commit, second.commit), [
      { path: "new.txt", status: "added" },
      { path: "src/a.ts", status: "deleted" },
    ]);

    const log = await repo.log("main");

    assert.deepEqual(log.map((c) => c.message), ["second\n", "first\n"]);
    assert.deepEqual(log[0]?.parents, [first.commit]);
    assert.equal((await repo.log("main", { offset: 1 }))[0]?.oid, first.commit);
    assert.equal((await repo.readCommit(second.commit))?.author.startsWith("grove <grove@localhost>"), true);
    assert.equal(await repo.readBlob(second.commit), null, "a commit is not a blob");
  });

  it("refuses a commit onto a branch that moved, and leaves the branch alone", async () => {
    const repo = await newRepo();
    const first = await repo.commit({ changes: { a: "1" }, message: "1" });

    await repo.commit({ changes: { a: "2" }, message: "2" });
    await assert.rejects(repo.commit({ expect: first.commit, changes: { a: "3" }, message: "3" }), ConflictError);
    await assert.rejects(repo.commit({ expect: null, changes: { a: "3" }, message: "3" }), ConflictError);
    assert.equal(text(await repo.read("main", "a")), "2");
  });

  it("refuses paths a commit can't write and files over the limit", async () => {
    const repo = await newRepo();

    for (const path of ["../x", "/abs", "a//b", ".git/config", "a/./b"]) {
      await assert.rejects(repo.commit({ changes: { [path]: "x" }, message: "x" }), InputError, path);
    }

    await assert.rejects(repo.commit({ changes: { big: new Uint8Array((32 << 20) + 1) }, message: "x" }), LimitError);
    await assert.rejects(repo.commit({ branch: "bad..name", changes: { a: "x" }, message: "x" }), InputError);
  });

  it("refuses every write when read-only", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await repo.configure({ readOnly: true });
      await assert.rejects(repo.commit({ changes: { a: "1" }, message: "1" }), ReadOnlyError);
      await assert.rejects(push(git, repo, ["main"]), ReadOnlyError);
      await assert.rejects(repo.updateRefs([{ name: "refs/heads/x", expect: null, to: null }]), ReadOnlyError);
      assert.deepEqual(await repo.settings(), { defaultBranch: "main", readOnly: true });
    } finally {
      git.remove();
    }
  });
});

describe("Repository: clear", () => {
  it("empties the database for a host that can't destroy it", async () => {
    const repo = await newRepo();

    await repo.commit({ changes: { a: "1" }, message: "1" });
    await repo.clear();
    assert.deepEqual(await repo.refs(), new Map());
    assert.equal((await repo.metrics()).objects, 0);
  });
});

describe("Repository: refs", () => {
  it("creates, moves and deletes branches by compare-and-set, all or each", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ changes: { f: "1" }, message: "1" });
    const { commit: b } = await repo.commit({ changes: { f: "2" }, message: "2" });

    const created = await repo.updateRefs([{ name: "refs/heads/try", expect: null, to: a }]);

    assert.deepEqual(created.moved, [{ name: "refs/heads/try", from: null, to: a }]);

    const mixed = await repo.updateRefs([
      { name: "refs/heads/try", expect: a, to: b },
      { name: "refs/heads/main", expect: a, to: null },
      { name: "refs/heads/ghost", expect: null, to: "1".repeat(40) },
      { name: "refs/heads/bad..name", expect: null, to: a },
    ]);

    assert.deepEqual(mixed.results.map((r) => (r.ok ? "ok" : r.reason)), ["ok", "stale info (ref moved)", `missing commit ${"1".repeat(40)}`, "invalid ref name"]);
    assert.deepEqual(mixed.moved, [{ name: "refs/heads/try", from: a, to: b }]);

    const deleted = await repo.updateRefs([{ name: "refs/heads/try", expect: b, to: null }]);

    assert.deepEqual(deleted.moved, [{ name: "refs/heads/try", from: b, to: null }]);
    assert.deepEqual([...(await repo.refs()).keys()], ["refs/heads/main"]);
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
      assert.equal(text(await repo.read("main", "a/b/deep.txt")), "deep\n");
      assert.equal(await repo.peel(git.run("rev-parse", "v1")), git.run("rev-parse", "main"));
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

      const stale = await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: ZERO.replace(/0/g, "1"), to: git.run("rev-parse", "main") }]);

      assert.deepEqual(stale.results, [{ name: "refs/heads/main", ok: false, reason: "stale info (ref moved)" }]);
      assert.equal(await repo.needsGc(), true);

      const broken = git.pack(["main"]);

      broken.writeUInt32BE(broken.readUInt32BE(8) + 1, 8);

      const clean = await newRepo();
      const r = await clean.receive(broken, [{ name: "refs/heads/x", expect: null, to: git.run("rev-parse", "main") }]);

      assert.notEqual(r.unpack, "ok");
      assert.equal(await clean.needsGc(), false);
      assert.deepEqual(r.moved, []);
    } finally {
      git.remove();
    }
  });

  it("refuses a push over the limits before storing anything", async () => {
    const git = source();
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 64 << 20, maxObjects: 3, maxFileBytes: 32 << 20 } });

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

      const common = await repo.have([git.run("rev-parse", "main~1"), "f".repeat(40)]);

      assert.deepEqual(common, [git.run("rev-parse", "main~1")]);

      const fetch = await fetchInto(repo, [main], common);

      // The new commit, its root tree and the changed README.
      assert.equal(fetch.objects, 3);
    } finally {
      git.remove();
    }
  });
});

describe("Repository: crashes and gc", () => {
  it("a push killed between its objects and its refs: its mark is on disk; a restart turns it into a gc that clears it", async () => {
    const git = source();
    const sql = memorySql();

    let reached = () => {};

    const atHook = new Promise<void>((r) => {
      reached = r;
    });

    // The process dies here: the push never goes on, so nothing after this point runs.
    const dying = await newRepo(sql, { beforeRefUpdate: async () => {
      reached();
      await new Promise<never>(() => {});
    } });

    try {
      await push(git, await newRepo(sql), ["main=main~1"]);

      const before = await dying.refs();

      void push(git, dying, ["main"]);
      await atHook;
      assert.equal((await sql.execute("SELECT 1 FROM meta WHERE k = 'pushStarted'")).length, 1);

      const restarted = await newRepo(sql);

      assert.deepEqual(await restarted.refs(), before);
      assert.equal(await restarted.needsGc(), true);
      // Repeatable until a gc completes: a host that crashed before scheduling it asks again.
      assert.equal(await restarted.needsGc(), true);

      const gc = await restarted.gc();

      assert.ok("deleted" in gc && gc.deleted === 3, JSON.stringify(gc));
      assert.equal(await restarted.needsGc(), false);

      const main1 = git.run("rev-parse", "main~1");

      git.verifyPack((await fetchInto(restarted, [main1])).pack, main1);
    } finally {
      git.remove();
    }
  });

  it("a push that throws between its objects and its refs leaves the refs and marks the repository for gc", async () => {
    const git = source();
    const sql = memorySql();
    const failing = await newRepo(sql, { beforeRefUpdate: async () => Promise.reject(new Error("database gone")) });

    try {
      await push(git, await newRepo(sql), ["main=main~1"]);
      await assert.rejects(push(git, failing, ["main"]).then(() => undefined), /database gone/);
      assert.equal(await failing.needsGc(), true);
      assert.ok("deleted" in (await failing.gc()));
      assert.equal(await failing.needsGc(), false);
    } finally {
      git.remove();
    }
  });

  it("gc gives up when a ref moves while it marks, and deletes nothing the move needs", async () => {
    const inner = memorySql();
    let release = () => {};
    let marked = () => {};

    const marking = new Promise<void>((r) => {
      marked = r;
    });

    // Holds gc after its marking (its last read is of the deltas) until a commit has begun.
    const sql: Sql = {
      transaction: (fn) => inner.transaction(fn),
      execute: async (query, ...params) => {
        if (query === "SELECT oid, size FROM deltas") {
          marked();
          await new Promise<void>((r) => {
            release = r;
          });
        }

        return inner.execute(query, ...params);
      },
    };

    const repo = await newRepo(sql);
    const { commit: a } = await repo.commit({ changes: { a: "1" }, message: "1" });

    await repo.updateRefs([{ name: "refs/heads/main", expect: a, to: null }]);

    const racing = repo.gc();

    await marking;

    // The commit reuses the blob of `a`, which gc marked dead.
    const { commit: b } = await repo.commit({ changes: { b: "1" }, message: "2" });

    release();
    assert.deepEqual(await racing, { deferred: "a ref moved or a read began during gc" });
    assert.equal(text(await repo.read(b, "b")), "1");
  });
});

describe("Repository: copy", () => {
  it("copies a repository page by page into an empty one, and resumes after a stop", async () => {
    const git = source();
    const from = await newRepo();
    const sql = memorySql();
    const to = await newRepo(sql);

    try {
      await push(git, from, ["main", "feature", "refs/tags/v1"]);

      let cursor = await to.copyFrom("ns/src");
      let pages = 0;

      while (cursor !== null) {
        cursor = await to.importPage(await from.exportPage(cursor));
        pages++;

        // Stop half-way once, as a killed copy would, and resume from what was recorded; a gc
        // in between must keep the objects no ref reaches yet.
        if (pages === 2) {
          const restarted = await newRepo(sql);

          assert.deepEqual(await restarted.gc(), { deferred: "a copy is under way" });
          cursor = await restarted.copyFrom("ns/src");
        }
      }

      assert.deepEqual(await to.refs(), await from.refs());
      assert.deepEqual(await to.metrics(), await from.metrics());
      assert.equal(await to.copiedFrom(), "ns/src");
      assert.equal(await to.copyFrom("ns/src"), null, "done stays done");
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
      let cursor = await to.importPage(await from.exportPage((await to.copyFrom("ns/src")) ?? ""));

      // A force-push and deletes leave the captured commit unreachable from the source's refs.
      await from.updateRefs([
        { name: "refs/heads/main", expect: head, to: git.run("rev-parse", "main~1") },
        { name: "refs/heads/feature", expect: head, to: null },
        { name: "refs/tags/v1", expect: git.run("rev-parse", "v1"), to: null },
      ]);
      const gc = await from.gc();

      assert.ok("deleted" in gc && gc.deleted === 0, `the export session keeps the captured graph: ${JSON.stringify(gc)}`);
      await assert.rejects(to.copyFrom("ns/other"), /a copy of ns\/src, not of ns\/other/);

      while (cursor !== null) cursor = await to.importPage(await from.exportPage(cursor));

      assert.equal(await to.resolve("main"), head);
      assert.equal((await to.readCommit(head))?.oid, head);
      assert.deepEqual(await to.diff(git.run("rev-parse", "main~1"), head), [{ path: "README.md", status: "modified" }]);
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

    await from.commit({ changes: { a: big(), b: big(), c: big(), d: huge }, message: "three files of 3 MiB and one of 5" });

    const pages: Buffer[] = [];

    for (let cursor = await to.copyFrom("ns/src"); cursor !== null;) {
      const page = await from.exportPage(cursor);

      pages.push(page);
      cursor = await to.importPage(page);
    }

    const over = pages.filter((p) => p.length > PAGE_BYTES);

    assert.equal(over.length, 1, `pages of ${pages.map((p) => p.length).join(", ")} bytes`);
    assert.equal(decodeRows(decodePage(over[0] ?? Buffer.alloc(0)).body).length, 1, "the large page holds that row alone");
    assert.deepEqual(await to.refs(), await from.refs());
  });

  it("starts over when its session expires between pages, and still lands only whole graphs", async () => {
    const git = source();
    const sql = memorySql();
    const from = await newRepo(sql);
    const to = await newRepo();

    try {
      await push(git, from, ["main", "feature"]);

      let cursor = await to.importPage(await from.exportPage((await to.copyFrom("ns/src")) ?? ""));

      // The copy stalls past its session, the source moves on, and its gc runs.
      await sql.execute("UPDATE exports SET expires = 0");
      await from.updateRefs([{ name: "refs/heads/feature", expect: git.run("rev-parse", "feature"), to: null }]);
      assert.ok("deleted" in (await from.gc()));

      while (cursor !== null) cursor = await to.importPage(await from.exportPage(cursor));

      assert.deepEqual(await to.refs(), await from.refs());
      git.verifyPack((await fetchInto(to, [git.run("rev-parse", "main")])).pack, git.run("rev-parse", "main"));
    } finally {
      git.remove();
    }
  });
});
