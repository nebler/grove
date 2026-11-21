// The file API's writes against what can land beside them (an emptying), and what
// they keep of what they touch.
import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LimitError, ReadOnlyError } from "../src/errors.js";
import { addon } from "../src/format/addon.js";
import { parseCommit } from "../src/format/objects.js";
import { decompress } from "../src/format/zlib.js";
import { UNSTORED } from "../src/receive.js";
import { Repository } from "../src/repository.js";
import { unlimited } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { newRepo, push, source, stored, text } from "./repos.js";
import { failing, memorySql, spied } from "./sqlite.js";

// What a push of one large commit may allocate on the JavaScript heap. Reading such a commit's
// header there costs 80 MiB and more; the push itself is measured at well under 2 MiB.
const JS_BYTES = 16 << 20;

/**
 * Runs `work` and says how many bytes it allocated on the JavaScript heap, by V8's sampling
 * profiler. It counts objects a collection has freed since too, so garbage made between two
 * looks at the heap is not missed, as it is by comparing `heapUsed`. A Buffer's bytes are
 * outside the heap and not counted.
 */
async function allocating<T>(work: () => Promise<T>): Promise<{ result: T; bytes: number }> {
  const session = new Session();

  session.connect();

  try {
    await session.post("HeapProfiler.startSampling", { samplingInterval: 4096, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    const result = await work();
    const { profile } = await session.post("HeapProfiler.stopSampling");
    let bytes = 0;

    for (const todo = [profile.head]; todo.length; ) {
      const node = todo.pop();

      if (!node) break;

      bytes += node.selfSize;
      todo.push(...node.children);
    }

    return { result, bytes };
  } finally {
    session.disconnect();
  }
}

/**
 * Stores `body` as a commit in `git`, unchecked unless `literally` is false, and returns its id.
 * The body goes by a file: 32 MiB on a child's stdin has stalled a whole run of the suite.
 */
function hashed(git: Git, body: Buffer, literally = true): string {
  git.write(".git/commit-body", body);

  return git.run("hash-object", "-w", ...(literally ? ["--literally"] : []), "-t", "commit", ".git/commit-body");
}

describe("writes", () => {
  // A pushed commit's parents are read in Rust, inside the check's limit. These pushes are the
  // ones that would cost hundreds of MiB if a commit were read in JavaScript again, so each also
  // bounds what the push allocates there.
  const FULL = 32 << 20;
  const ID = "1".repeat(40);

  for (const example of [
    { name: "a 32 MiB commit of malformed parent lines", parents: () => "parent invalid\n".repeat(Math.floor(FULL / 15) - 8), refused: /bad parent/ },
    { name: "a 32 MiB commit of one parent id repeated", parents: () => `parent ${ID}\n`.repeat(Math.floor(FULL / 48) - 4), refused: /the walk would hold over/ },
    {
      name: "a 32 MiB commit of distinct parent ids",
      parents: () => Array.from({ length: Math.floor(FULL / 48) - 4 }, (_, i) => `parent ${i.toString(16).padStart(40, "0")}\n`).join(""),
      refused: /the walk would hold over/,
    },
  ]) {
    it(`${example.name} is refused, indexes nothing and allocates little in JavaScript`, async () => {
      const git = new Git();

      try {
        git.commit("root");
        const tree = git.run("rev-parse", "HEAD^{tree}");
        const body = Buffer.from(`tree ${tree}\n${example.parents()}author t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nm\n`);
        const oid = hashed(git, body);
        const pack = git.bytes(Buffer.from(`${oid}\n`), "pack-objects", "--stdout", "-q");
        let inserts = 0;
        const sql = spied(memorySql(), (q) => { if (q.startsWith("INSERT OR IGNORE INTO parents")) inserts++; });
        const repo = await newRepo(sql);
        const { result: r, bytes } = await allocating(() => repo.receive(pack, [{ name: "refs/heads/main", expect: null, to: oid }]));

        assert.ok(body.length > FULL - 1024 && body.length <= FULL, `the commit is ${body.length} bytes`);
        assert.equal(r.unpack, "ok");
        assert.match(JSON.stringify(r.results), example.refused);
        assert.deepEqual([await sql.execute("SELECT oid, parent FROM parents"), inserts], [[], 0]);
        assert.ok(bytes < JS_BYTES, `the push allocated ${bytes} bytes in JavaScript`);
      } finally {
        git.remove();
      }
    });
  }

  it("100,000 copies of one parent are accepted as one row, allocating little in JavaScript", async () => {
    const git = new Git();

    try {
      git.commit("root");
      const root = git.run("rev-parse", "HEAD");
      const tree = git.run("rev-parse", "HEAD^{tree}");
      const body = Buffer.from(`tree ${tree}\n${`parent ${root}\n`.repeat(100_000)}author t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nm\n`);
      const oid = hashed(git, body);
      const pack = git.pack([oid]);
      const sql = memorySql();
      const repo = await newRepo(sql);
      const { result: r, bytes } = await allocating(() => repo.receive(pack, [{ name: "refs/heads/main", expect: null, to: oid }]));

      assert.equal(r.results[0]?.ok, true);
      assert.deepEqual((await sql.execute("SELECT oid, parent FROM parents WHERE oid = ?", oid)).map((row) => ({ ...row })), [{ oid, parent: root }]);
      assert.ok(bytes < JS_BYTES, `the push allocated ${bytes} bytes in JavaScript`);
    } finally {
      git.remove();
    }
  });

  it("indexes a large signed commit, allocating little in JavaScript", async () => {
    const git = new Git();

    try {
      git.commit("root");
      const tree = git.run("rev-parse", "HEAD^{tree}");
      const body = Buffer.from(`tree ${tree}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\ngpgsig signature\n${" signature line\n".repeat(500_000)}\nmessage\n`);
      const oid = hashed(git, body, false);
      const pack = git.pack([oid]);
      const sql = memorySql();
      const repo = await newRepo(sql);
      const { result: r, bytes } = await allocating(() => repo.receive(pack, [{ name: "refs/heads/main", expect: null, to: oid }]));

      assert.equal(r.results[0]?.ok, true);
      assert.deepEqual((await sql.execute("SELECT oid, parent FROM parents")).map((row) => ({ ...row })), [{ oid, parent: "" }]);
      assert.ok(bytes < JS_BYTES, `the push allocated ${bytes} bytes in JavaScript`);
    } finally {
      git.remove();
    }
  });

  it("a clear asked for during a write waits for it, empties what it wrote, and every write after it is refused", async () => {
    const inner = memorySql();
    let before: (() => void) | null = null;

    // Runs `before` (the clear) right before the next transaction a write opens.
    const sql: Sql = {
      execute: (q, ...p) => inner.execute(q, ...p),
      transaction: async (fn) => {
        const f = before;

        before = null;
        f?.();

        return inner.transaction(fn);
      },
    };

    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ changes: { a: "1" }, message: "1" });
    let clearing: Promise<void> = Promise.resolve();

    before = () => void (clearing = repo.clear());
    await repo.commit({ changes: { b: "during the clear" }, message: "2" });
    await clearing;
    assert.deepEqual(await repo.refs(), new Map());
    assert.equal((await repo.metrics()).objects, 0);
    await assert.rejects(repo.commit({ changes: { c: "after" }, message: "3" }), ReadOnlyError);
    await assert.rejects(repo.updateRefs([{ name: "refs/heads/x", expect: null, to: commit }]), ReadOnlyError);
  });

  it("a commit keeps an executable file executable, and reads, logs and diffs at an annotated tag's name", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      git.write("run.sh", "#!/bin/sh\n");
      chmodSync(join(git.dir, "run.sh"), 0o755);
      git.commit("executable");
      git.run("tag", "-a", "v2", "-m", "v2");
      await push(git, repo, ["main", "refs/tags/v1=v1", "refs/tags/v2=v2"]);
      await repo.commit({ changes: { "run.sh": "#!/bin/sh\necho hi\n", "README.md": "new" }, message: "edit" });

      assert.equal((await repo.stat("main", "run.sh"))?.mode, "100755");
      assert.equal((await repo.stat("main", "README.md"))?.mode, "100644");
      assert.equal(text(await repo.read("v1", "README.md")), "hello again\n");
      assert.equal(text(await repo.read("refs/tags/v2", "run.sh")), "#!/bin/sh\n");
      assert.deepEqual((await repo.log("v2", {})).map((c) => c.message), ["executable\n", "second\n", "first\n"]);
      assert.deepEqual(await repo.diff("v1", "v2"), [{ path: "run.sh", status: "added" }]);
    } finally {
      git.remove();
    }
  });

  it("a refused commit keeps what checking it learned: a blob is parsed as .gitmodules once, however often it is refused", async () => {
    let parsed = 0;
    const sql = spied(memorySql(), (q) => void (parsed += q.startsWith("INSERT OR REPLACE INTO special") ? 1 : 0));
    const repo = await newRepo(sql);
    const bad = `[submodule "../../hooks"]\npath = x\nurl = https://x/y\n`;

    await repo.commit({ changes: { plain: bad }, message: "plain" });

    for (let i = 0; i < 3; i++) await assert.rejects(repo.commit({ changes: { ".gitmodules": bad }, message: "bad" }), /commit refused/);

    assert.equal(parsed, 1);
    assert.equal((await repo.log("main", {})).length, 1);
    assert.equal(await repo.needsGc(), true, "the refused commit's objects wait for gc");
  });

  it("a push whose refs moved stays a success when settling its mark fails", async () => {
    const repo = await newRepo(failing(memorySql(), "SELECT 1 FROM quarantine"));
    const git = source();
    const r = await push(git, repo, ["main"]);

    assert.equal(r.unpack, "ok");
    assert.ok(r.results.every((x) => x.ok));
    assert.equal(await repo.resolve("main"), git.run("rev-parse", "main"));
    git.remove();
  });

  it("no object is ever stored outside quarantine: a push refused, a commit refused, and either one whose quarantine insert fails", async () => {
    const outside = (sql: Sql) => sql.execute("SELECT oid FROM objects WHERE oid NOT IN (SELECT oid FROM quarantine)");
    const git = source();

    try {
      // A refused push (the branch names a tree) leaves every object it stored in quarantine.
      const sql = memorySql();
      const repo = await newRepo(sql);
      const tree = git.run("rev-parse", "main^{tree}");
      const r = await repo.receive(git.pack(["main"], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: tree }]);

      assert.equal(r.results[0]?.ok, false);
      assert.ok((await sql.execute("SELECT 1 FROM objects")).length > 5);
      assert.deepEqual(await outside(sql), []);
      assert.deepEqual(await sql.execute("SELECT oid FROM parents"), []);

      // Another push can publish the commits and their parents without sending their bodies again.
      const tip = git.run("rev-parse", "main");
      const emptyPack = git.bytes(Buffer.alloc(0), "pack-objects", "--stdout");
      const later = await repo.receive(emptyPack, [{ name: "refs/heads/main", expect: null, to: tip }]);

      assert.equal(later.results[0]?.ok, true);
      assert.ok((await sql.execute("SELECT parent FROM parents WHERE oid = ?", tip)).length > 0);

      // The same pack again, after publication: what was published stays out.
      await repo.receive(git.pack(["main"], "--delta-base-offset"), [{ name: "refs/heads/x", expect: null, to: tree }]);
      assert.deepEqual(await sql.execute("SELECT oid FROM quarantine"), []);

      // A refused commit (a .gitmodules git would refuse).
      const sql2 = memorySql();
      const repo2 = await newRepo(sql2);

      await assert.rejects(repo2.commit({ changes: { ".gitmodules": `[submodule "../../x"]\npath = x\nurl = https://x/y\n` }, message: "bad" }), /commit refused/);
      assert.ok((await sql2.execute("SELECT 1 FROM objects")).length > 0);
      assert.deepEqual(await outside(sql2), []);

      // Quarantine's insert fails: the object's insert, in the same transaction, never lands.
      for (const write of [(x: Repository) => push(git, x, ["main"]), (x: Repository) => x.commit({ changes: { a: "a" }, message: "a" })]) {
        const inner = memorySql();
        const broken = await newRepo(failing(inner, "INSERT OR IGNORE INTO quarantine"));

        await write(broken).catch(() => undefined);
        assert.deepEqual(await inner.execute("SELECT oid FROM objects"), []);
      }

      // The pusher is told the pack wasn't stored, in the store's words: the storage's own stay in the log.
      const told = await push(git, await newRepo(failing(memorySql(), "INSERT OR IGNORE INTO quarantine")), ["main"]);

      assert.equal(told.unpack, UNSTORED);
      assert.ok(!JSON.stringify(told).includes("disk I/O"), JSON.stringify(told));
    } finally {
      git.remove();
    }
  });

  it("the parents index never disagrees with the commits: after a push, a file-API commit, a clone by bundle, a gc, and migrate's filling", async () => {
    // Every commit's parents as its body names them ('' for none), against the index's rows.
    const agrees = async (sql: Sql) => {
      const commits = await sql.execute<{ oid: string; size: number; z: Uint8Array }>("SELECT oid, size, z FROM objects WHERE type = 'commit'");

      const want = commits.flatMap((c) => {
        const ps = parseCommit(decompress(Buffer.from(c.z), c.size)).parents;

        return (ps.length ? ps : [""]).map((p) => `${c.oid} ${p}`);
      });

      const index = (await sql.execute<{ oid: string; parent: string }>("SELECT oid, parent FROM parents")).map((r) => `${r.oid} ${r.parent}`);

      assert.ok(commits.length > 0);
      assert.deepEqual(index.toSorted(), want.toSorted());
    };

    const git = source();

    try {
      const sql = memorySql();
      const repo = await newRepo(sql);

      await push(git, repo, ["main", "feature"]);
      await agrees(sql);
      await repo.commit({ branch: "feature", changes: { x: "x" }, message: "x" });
      await agrees(sql);

      const cloned = memorySql();

      await (await newRepo(cloned)).unbundle(await repo.bundle());
      await agrees(cloned);

      await repo.updateRefs([{ name: "refs/heads/feature", expect: await repo.resolve("feature"), to: null }]);
      await repo.gc();
      await agrees(sql);

      // A repository stored before the index (it has the old trigger), and one whose filling a crash stopped: migrate fills them.
      const TRIGGER = "CREATE TRIGGER quarantine_new AFTER INSERT ON objects BEGIN INSERT OR IGNORE INTO quarantine (oid) VALUES (NEW.oid); END";

      for (const kept of ["", "WHERE oid > (SELECT oid FROM parents ORDER BY oid LIMIT 1 OFFSET 2)"]) {
        await sql.execute(`DELETE FROM parents ${kept}`);
        await sql.execute(TRIGGER);
        await new Repository(sql).migrate();
        await agrees(sql);
        assert.deepEqual(await sql.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'"), []);
      }

      // A migrate, as on every start, scans none of the repository's tables.
      const asked: string[] = [];

      await new Repository(spied(sql, (q) => void (q.startsWith("SELECT") && asked.push(q)))).migrate();

      for (const q of asked) {
        const plan = await sql.execute<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, ...q.split("?").slice(1).map(() => ""));

        assert.ok(!plan.some((r) => r.detail.startsWith("SCAN") && !r.detail.includes("sqlite_master")), `${q}: ${plan.map((r) => r.detail).join(", ")}`);
      }
    } finally {
      git.remove();
    }
  });

  it("a commit that deletes a path and writes under it is refused in either key order", async () => {
    const repo = await newRepo();

    await repo.commit({ changes: { "a/b": "x" }, message: "a/b" });

    for (const changes of [{ a: null, "a/c": "y" }, { "a/c": "y", a: null }, { 1: null, "1/c": "y" }]) {
      await assert.rejects(repo.commit({ changes, message: "both" }), /deleted and .* written under it/);
    }
  });

  it("opens an older store and indexes its valid commits even if one published commit has an invalid parent", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "valid" });
    const tree = (await repo.readCommit(commit))?.tree;

    assert.ok(tree);
    const invalid = await stored(sql, "commit", Buffer.from(`tree ${tree}\nparent invalid\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nold\n`));

    await sql.execute("DELETE FROM quarantine WHERE oid = ?", invalid);
    await sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/heads/legacy', ?)", invalid);
    await sql.execute("DELETE FROM parents");
    await sql.execute("CREATE TRIGGER quarantine_new AFTER INSERT ON objects BEGIN INSERT OR IGNORE INTO quarantine (oid) VALUES (NEW.oid); END");

    const reopened = new Repository(sql);

    await reopened.migrate();
    await reopened.migrate();
    assert.equal(await reopened.resolve("legacy"), invalid);
    assert.deepEqual((await sql.execute("SELECT oid, parent FROM parents")).map((row) => ({ ...row })), [{ oid: commit, parent: "" }]);
    assert.deepEqual(await sql.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'"), []);
  });

  it("a published commit the strict reader refuses, a parent line that is no id, is still read by log, read and stat", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "valid" });
    const tree = (await repo.readCommit(commit))?.tree;

    assert.ok(tree);
    const body = Buffer.from(`tree ${tree}\nparent invalid\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nold\n`);
    const legacy = await stored(sql, "commit", body);

    await sql.execute("DELETE FROM quarantine WHERE oid = ?", legacy);
    await sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/heads/legacy', ?)", legacy);

    assert.throws(() => addon.commitParents(body), (e) => e instanceof Error && "code" in e && e.code === "object.bad_commit");
    assert.deepEqual(
      { log: await repo.log("legacy", { limit: 1 }), read: text(await repo.read("legacy", "a")), stat: await repo.stat("legacy", "a") },
      {
        log: [{ oid: legacy, tree, parents: ["invalid"], author: "t <t@t> 0 +0000", committer: "t <t@t> 0 +0000", message: "old\n" }],
        read: "a",
        stat: { mode: "100644", oid: "2e65efe2a145dda7ee51d1741299f848e5bf752e", size: 1 },
      },
    );
  });

  it("migrate drops the tables older code kept (read pins), and the repository still fetches", async () => {
    const sql = memorySql();

    await sql.execute("CREATE TABLE exports (id TEXT PRIMARY KEY, roots TEXT NOT NULL, expires INTEGER NOT NULL)");
    await sql.execute("CREATE TABLE pinned (id TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY (id, oid))");

    const repo = new Repository(sql, { limits: unlimited });

    await repo.init({ defaultBranch: "main" });

    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" });

    assert.equal((await repo.send([commit], [], { ofs: true, thin: false })).objects, 3);
    assert.deepEqual(await sql.execute("SELECT name FROM sqlite_master WHERE name IN ('exports', 'pinned')"), []);
  });

  it("every object the file API makes fits the per-file limit, as a push's and a clone's must: a 40 MiB message is refused, and nothing lands", async () => {
    const repo = await newRepo();

    await assert.rejects(repo.commit({ changes: { a: "a" }, message: "m".repeat(40 << 20) }), (e) => e instanceof LimitError && /commit is over the limit of 32 MiB per object/.test(e.message));
    assert.deepEqual(await repo.refs(), new Map());
    assert.equal((await repo.metrics()).objects, 0);
  });

  it("a directory the file API grows to the per-file limit refuses the commit that would pass it, and the repository still clones whole", async () => {
    const limits = { ...unlimited, maxFileBytes: 64 << 10 };
    const repo = new Repository(memorySql(), { limits });
    let refused: unknown;

    await repo.init({ defaultBranch: "main" });

    for (let i = 0; refused === undefined && i < 20; i++) {
      const changes = Object.fromEntries(Array.from({ length: 500 }, (_, j) => [`d/f${i}-${j}`, "x"]));

      try {
        await repo.commit({ changes, message: String(i) });
      } catch (e) {
        refused = e;
      }
    }

    assert.ok(refused instanceof LimitError && /a directory's tree of \d+ entries is over the limit/.test(refused.message), String(refused));

    const clone = new Repository(memorySql(), { limits });

    await clone.init({ defaultBranch: "main" });
    await clone.unbundle(await repo.bundle());
    assert.deepEqual(await clone.refs(), await repo.refs());
  });
});
