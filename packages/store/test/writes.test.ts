import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { describe, it } from "node:test";
import type { CommitInput } from "../src/commit.js";
import { listed } from "../src/staged.js";
import { Admission, listedReservation } from "../src/admission.js";
import { BusyError, LimitError, ReadOnlyError } from "../src/errors.js";
import { addon, hashObject } from "../src/format/addon.js";
import { TREE_MODE, encodeCommit, encodeTree, parseCommit } from "../src/format/objects.js";
import { ObjectBatch } from "../src/storage.js";
import { type Dir, editTree } from "../src/trees.js";
import { Repository } from "../src/repository.js";
import { unlimited } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { entryHead, pack } from "./packs.js";
import { dbOf, meterOf, newRepo, push, source, stored, text } from "./repos.js";
import { failing, memorySql, spied } from "./sqlite.js";

const JS_BYTES = 16 << 20;

interface Listed {
  dir?: Dir;
  name?: string;
}

const tablesNamed = async (sql: Sql, names: string[]) =>
  (await sql.execute<{ name: string }>("SELECT name FROM sqlite_master WHERE name IN (SELECT value FROM json_each(?)) ORDER BY name", JSON.stringify(names))).map((r) => r.name);

function adler32(data: Buffer): Buffer {
  let [a, b] = [1, 0];

  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }

  const out = Buffer.alloc(4);

  out.writeUInt32BE(b * 65536 + a);

  return out;
}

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

function hashed(git: Git, body: Buffer, literally = true): string {
  git.write(".git/commit-body", body);

  return git.run("hash-object", "-w", ...(literally ? ["--literally"] : []), "-t", "commit", ".git/commit-body");
}

describe("writes", () => {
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
    const { commit } = await repo.commit({ expect: "any", changes: { a: "1" }, message: "1" });
    let clearing: Promise<void> = Promise.resolve();

    before = () => void (clearing = repo.clear());
    await repo.commit({ expect: "any", changes: { b: "during the clear" }, message: "2" });
    await clearing;
    assert.deepEqual(await repo.refs(), new Map());
    assert.equal((await repo.metrics()).objects, 0);
    await assert.rejects(repo.commit({ expect: "any", changes: { c: "after" }, message: "3" }), ReadOnlyError);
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
      await repo.commit({ expect: "any", changes: { "run.sh": "#!/bin/sh\necho hi\n", "README.md": "new" }, message: "edit" });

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

    await repo.commit({ expect: "any", changes: { plain: bad }, message: "plain" });

    for (let i = 0; i < 3; i++) await assert.rejects(repo.commit({ expect: "any", changes: { ".gitmodules": bad }, message: "bad" }), /commit refused/);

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
    const outside = (sql: Sql) => sql.execute(`SELECT oid FROM objects WHERE oid NOT IN (SELECT oid FROM quarantine)
      UNION SELECT lower(hex(l.oid)) FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live' WHERE lower(hex(l.oid)) NOT IN (SELECT oid FROM quarantine)`);

    const git = source();

    try {
      const sql = memorySql();
      const repo = await newRepo(sql);
      const tree = git.run("rev-parse", "main^{tree}");
      const r = await repo.receive(git.pack(["main"], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: tree }]);

      assert.equal(r.results[0]?.ok, false);
      assert.ok((await sql.execute("SELECT 1 FROM located")).length > 5);
      assert.deepEqual(await outside(sql), []);
      assert.deepEqual(await sql.execute("SELECT oid FROM parents"), []);

      const tip = git.run("rev-parse", "main");
      const emptyPack = git.bytes(Buffer.alloc(0), "pack-objects", "--stdout");
      const later = await repo.receive(emptyPack, [{ name: "refs/heads/main", expect: null, to: tip }]);

      assert.equal(later.results[0]?.ok, true);
      assert.ok((await sql.execute("SELECT parent FROM parents WHERE oid = ?", tip)).length > 0);

      await repo.receive(git.pack(["main"], "--delta-base-offset"), [{ name: "refs/heads/x", expect: null, to: tree }]);
      assert.deepEqual(await sql.execute("SELECT oid FROM quarantine"), []);

      const sql2 = memorySql();
      const repo2 = await newRepo(sql2);

      await assert.rejects(repo2.commit({ expect: "any", changes: { ".gitmodules": `[submodule "../../x"]\npath = x\nurl = https://x/y\n` }, message: "bad" }), /commit refused/);
      assert.ok((await sql2.execute("SELECT 1 FROM objects")).length > 0);
      assert.deepEqual(await outside(sql2), []);

      for (const [write, quarantining] of [[(x: Repository) => push(git, x, ["main"]), "INSERT INTO packs"], [(x: Repository) => x.commit({ expect: "any", changes: { a: "a" }, message: "a" }), "INSERT OR IGNORE INTO quarantine"]] as const) {
        const inner = memorySql();
        const broken = await newRepo(failing(inner, quarantining));

        await write(broken).catch(() => undefined);
        assert.deepEqual(await outside(inner), []);
        assert.deepEqual(await inner.execute("SELECT oid FROM objects UNION ALL SELECT oid FROM located"), []);
      }

      await assert.rejects(push(git, await newRepo(failing(memorySql(), "INSERT INTO packs")), ["main"]), new Error("disk I/O error"));
    } finally {
      git.remove();
    }
  });

  it("the parents index never disagrees with the commits: after a push, a file-API commit, a clone by bundle, a gc, and migrate's filling", async () => {
    const agrees = async (sql: Sql) => {
      const commits = await sql.execute<{ oid: string }>(`SELECT oid FROM objects WHERE type = 'commit'
        UNION SELECT lower(hex(l.oid)) FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live' WHERE l.type = 'commit'`);

      const want: string[] = [];

      for (const c of commits) {
        const ps = parseCommit((await dbOf(sql).object(c.oid))?.data ?? Buffer.alloc(0)).parents;

        want.push(...(ps.length ? ps : [""]).map((p) => `${c.oid} ${p}`));
      }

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
      await repo.commit({ expect: "any", branch: "feature", changes: { x: "x" }, message: "x" });
      await agrees(sql);

      const cloned = memorySql();

      await (await newRepo(cloned)).unbundle(await repo.bundle());
      await agrees(cloned);

      await repo.updateRefs([{ name: "refs/heads/feature", expect: await repo.resolve("feature"), to: null }]);
      await repo.gc();
      await agrees(sql);

      const TRIGGER = "CREATE TRIGGER quarantine_new AFTER INSERT ON objects BEGIN INSERT OR IGNORE INTO quarantine (oid) VALUES (NEW.oid); END";

      for (const kept of ["", "WHERE oid > (SELECT oid FROM parents ORDER BY oid LIMIT 1 OFFSET 2)"]) {
        await sql.execute(`DELETE FROM parents ${kept}`);
        await sql.execute(TRIGGER);
        await new Repository(sql).migrate();
        await agrees(sql);
        assert.deepEqual((await sql.execute<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger'")).map((r) => r.name), ["located_thinned"]);
      }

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

  it("a commit writes its objects in batches of at most 200 and 8 MiB: 1,012 objects in 6 inserts, three files of 5 MiB that do not compress and their tree and commit in 3", async () => {
    let inserts = 0;
    const repo = await newRepo(spied(memorySql(), (q) => void (q.startsWith("INSERT OR IGNORE INTO objects") && inserts++)));
    const many = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`d${i % 10}/f${i}`, String(i)]));
    const large = { a: randomBytes(5 << 20), b: randomBytes(5 << 20), c: randomBytes(5 << 20) };
    const counted: number[] = [];

    for (const changes of [many, large]) {
      inserts = 0;
      await repo.commit({ expect: "any", changes, message: "batched" });
      counted.push(inserts);
    }

    assert.deepEqual(counted, [6, 3]);
    assert.ok(large.c.equals((await repo.read("main", "c")) ?? Buffer.alloc(0)));
    assert.equal(text(await repo.read("main", "d7/f997")), "997");
  });

  it("a commit reads its caller's input once, when it is called: a value replaced, a key added or removed, a string replaced by bytes, a getter's second answer and a later author change none of what lands", async () => {
    const repo = await newRepo();
    let asked = 0;
    const author = { name: "first", email: "first@grove" };
    const changes: CommitInput["changes"] = { f: "x", h: "kept" };

    Object.defineProperty(changes, "g", { enumerable: true, get: () => (asked++ ? "second" : "first") });

    const c = { expect: "any", changes, message: "as called", author };
    const pending = repo.commit(c);

    changes.f = Buffer.alloc(33 << 20);
    changes.late = "added";
    delete changes.h;
    author.name = "changed";
    c.message = "changed";

    const { commit } = await pending;
    const files = await Promise.all(["f", "g", "h", "late"].map(async (p) => text(await repo.read("main", p))));
    const info = await repo.readCommit(commit);

    assert.deepEqual([files, asked, info?.message, info?.author.split(" <")[0]], [["x", "first", "kept", null], 1, "as called\n", "first"]);
  });

  it("bytes over a resizable buffer are taken at their length when the commit is called: grown after, the 8 bytes taken land; shrunk after, the commit is refused where they are hashed", async () => {
    const outcomes = [];

    for (const size of [33 << 20, 4]) {
      const repo = await newRepo();
      const buffer = new ArrayBuffer(8, { maxByteLength: 34 << 20 });

      new Uint8Array(buffer).fill(0x61);

      const pending = repo.commit({ expect: "any", changes: { f: new Uint8Array(buffer), "d/x": "y" }, message: "resized" });

      buffer.resize(size);
      outcomes.push(await pending.then(async () => text(await repo.read("main", "f")), (e: Error) => /changed while it was committed/.test(e.message)));
    }

    assert.deepEqual(outcomes, ["aaaaaaaa", true]);
  });

  it("a commit reads the trees on its paths a level at a time: three files two directories deep in three places take one statement for the root and one a level", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ expect: "any", changes: { "a/b/x": "1", "c/d/x": "2", "e/f/x": "3", g: "4" }, message: "base" });
    const root = (await repo.readCommit(commit))?.tree ?? "";
    const statements: string[] = [];
    const d = dbOf(spied(sql, (q) => void statements.push(q.slice(0, 28))));
    const edited = await editTree(d, root, [["a/b/y", { text: "1" }, undefined], ["c/d/y", { text: "2" }, undefined], ["e/f/y", { text: "3" }, undefined]], meterOf());

    assert.deepEqual([statements, [...edited.entries.keys()]], [Array(3).fill("SELECT j.value AS oid, o.typ"), ["a", "c", "e", "g"]]);
  });

  it("a commit's edited trees are charged before they are held: with no room the root's tree is not read, and nothing is", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ expect: "any", changes: { "d/x": "old" }, message: "base" });
    const root = (await repo.readCommit(commit))?.tree ?? "";
    const statements: string[] = [];
    const d = dbOf(spied(sql, (q) => void statements.push(q)));

    await assert.rejects(editTree(d, root, [["d/y", { text: "new" }, undefined]], meterOf({ bytes: 0 })), LimitError);
    assert.deepEqual(statements, []);
  });

  it("a commit's folders are walked, not named again from the root at each: 200 files in a folder 2,000 deep take under six times the processor time one does", { timeout: 120_000 }, async () => {
    const repo = await newRepo();
    const deep = "a/".repeat(2000);
    let expect = (await repo.commit({ expect: null, changes: { [`${deep}first`]: "x" }, message: "first" })).commit;
    const took: number[] = [];

    for (const files of [1, 200]) {
      const changes = Object.fromEntries(Array.from({ length: files }, (_, i) => [`${deep}${files}-${i}`, "x"]));
      const before = process.cpuUsage();

      expect = (await repo.commit({ expect, changes, message: `${files}` })).commit;

      const { user, system } = process.cpuUsage(before);

      took.push(user + system);
    }

    assert.ok((took[1] ?? Infinity) < 6 * (took[0] ?? 0), `${took.map((t) => Math.round(t / 1000)).join(" and ")} ms`);
  });

  it("a commit of 50 paths 2,000 directories deep, which main accepts, lands in tier two within a 512 MiB budget; under a 256 MiB one it is busy before a row is written", async () => {
    const writes: string[] = [];
    const sql = spied(memorySql(), (q) => void (/^(INSERT|UPDATE|DELETE)/.test(q) && writes.push(q)));
    const deep = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`p${i}/${"a/".repeat(1999)}f`, "x"]));
    const limits = { maxPushBytes: 64 << 20, maxObjects: 200_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
    const budgeted = new Repository(sql, { limits, admission: new Admission(256 << 20, { requestWaitMs: 25 }) });

    await budgeted.init({ defaultBranch: "main" });
    writes.length = 0;
    await assert.rejects(budgeted.commit({ expect: "any", changes: deep, message: "deep" }), (e: Error) => e instanceof BusyError && /trees and contents need \d+ bytes of the memory budget/.test(e.message));
    assert.deepEqual(writes, []);

    const repo = new Repository(sql, { limits, admission: new Admission(512 << 20, { requestWaitMs: 25 }) });
    const { commit } = await repo.commit({ expect: "any", changes: deep, message: "deep" });

    assert.deepEqual([await repo.resolve("main"), text(await repo.read("main", `p49/${"a/".repeat(1999)}f`))], [commit, "x"]);
  });

  it("an object of 8 MiB or more is inserted as soon as it is put, so nothing is held beside it while the next is compressed", async () => {
    let inserts = 0;
    const sql = spied(memorySql(), (q) => void (q.startsWith("INSERT OR IGNORE INTO objects") && inserts++));

    await newRepo(sql);

    const counted = await dbOf(sql).transaction(async (tx) => {
      const batch = new ObjectBatch(tx);
      const seen: number[] = [];

      await batch.put("blob", Buffer.from("small"));
      seen.push(inserts);
      await batch.put("blob", randomBytes(8 << 20));
      seen.push(inserts);
      await batch.put("blob", Buffer.from("after"));
      seen.push(inserts);
      await batch.flush();
      seen.push(inserts);

      return seen;
    });

    assert.deepEqual(counted, [0, 2, 2, 3]);
  });

  it("a tree of 20,000 entries is encoded in git's order, as git mktree makes it, allocating under 600 bytes an entry", async () => {
    const git = new Git();

    try {
      const names = ["a", "a.b", "a-b", "a0", "ab", "b"].flatMap((n) => Array.from({ length: 3334 }, (_, i) => `${n}${i % 2 ? "" : "/x"}${i}`.replaceAll("/", "")));
      const entries = names.slice(0, 20_000).map((name, i) => ({ mode: i % 3 ? "100644" : TREE_MODE, name: Buffer.from(name), oid: (i + 1).toString(16).padStart(40, "0") }));
      const listing = entries.map((e) => `${e.mode === TREE_MODE ? "040000 tree" : "100644 blob"} ${e.oid}\t${e.name.toString()}`).join("\n");
      const { result: tree, bytes } = await allocating(async () => encodeTree(entries));

      assert.equal(hashObject("tree", tree), git.bytes(Buffer.from(`${listing}\n`), "mktree", "--missing").toString().trim());
      assert.ok(bytes < 600 * entries.length, `${bytes} bytes allocated for ${entries.length} entries`);
    } finally {
      git.remove();
    }
  });

  it("a commit on a tip as large as the store takes reads its tree's line alone: 3 files on a 32 MiB tip reserve 75,505,581 bytes and land, no statement returning 64 KiB, and a byte less is busy before a statement runs", async () => {
    const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
    const statements: number[] = [];
    const sql = spied(memorySql(), (_q, rows) => void statements.push(rows.reduce((n, r) => n + Object.values(r).reduce((m: number, v) => m + String(v).length, 0), 0)));
    const small = { expect: "any", changes: { a: "1", b: "2", c: "3" }, message: "m" };
    const reserved = listedReservation(listed(small), LIMITS);

    await newRepo(sql);
    await new Repository(sql, { limits: LIMITS }).commit({ expect: "any", changes: { big: "tip" }, message: randomBytes(24 << 20).toString("base64").slice(0, (32 << 20) - 300) });

    const outcomes = [];

    for (const budget of [reserved, reserved - 1]) {
      statements.length = 0;
      outcomes.push(await new Repository(sql, { limits: LIMITS, admission: new Admission(budget, { requestWaitMs: 25 }) }).commit(small).then(() => "landed", (e: Error) => (e instanceof BusyError ? "busy" : e.message)));
      outcomes.push(statements.length === 0 ? "nothing ran" : Math.max(...statements) < 64 << 10);
    }

    assert.deepEqual([reserved, outcomes], [75_505_581, ["landed", true, "busy", "nothing ran"]]);
  });

  it("a pushed tip whose zlib stream pads its first line past the prefix read is read whole: a small one in tier one, one of 2 MiB, past tier one's 1 MiB, in tier two", async () => {
    const tree = encodeTree([]);
    const person = "t <t@t> 1 +0000";

    const padded = (message: string) => {
      const body = encodeCommit({ tree: hashObject("tree", tree), parents: [], author: person, committer: person, message });
      const empty = Buffer.from([0, 0, 0, 0xff, 0xff]);
      const z = Buffer.concat([Buffer.from([0x78, 0x01]), ...Array.from({ length: 400 }, () => empty), deflateRawSync(body), adler32(body)]);

      return { oid: hashObject("commit", body), entries: [[entryHead(2, tree.length), deflateSync(tree)], [entryHead(1, body.length), z]] };
    };

    const outcomes = [];

    for (const message of ["small\n", `${"m".repeat(2 << 20)}\n`]) {
      const writes: string[] = [];
      const repo = await newRepo(spied(memorySql(), (q) => void (/^(INSERT|UPDATE|DELETE)/.test(q) && writes.push(q))));
      const tip = padded(message);

      assert.ok((await repo.receive(pack(tip.entries), [{ name: "refs/heads/main", expect: null, to: tip.oid }])).results.every((r) => r.ok));
      writes.length = 0;
      const { commit } = await repo.commit({ expect: "any", changes: { a: "1" }, message: "on it" });

      outcomes.push((await repo.readCommit(commit))?.parents);
    }

    assert.deepEqual(outcomes.map((p) => p?.length), [1, 1]);
  });

  it("a commit that deletes a path and writes under it is refused in either key order", async () => {
    const repo = await newRepo();

    await repo.commit({ expect: "any", changes: { "a/b": "x" }, message: "a/b" });

    for (const changes of [{ a: null, "a/c": "y" }, { "a/c": "y", a: null }, { 1: null, "1/c": "y" }]) {
      await assert.rejects(repo.commit({ expect: "any", changes, message: "both" }), /deleted and .* written under it/);
    }
  });

  it("a file written over a directory before a change below it replaces the directory unread: with the old directory missing, the commit lands with git's tree", async () => {
    const git = new Git();

    try {
      const sql = memorySql();
      const repo = await newRepo(sql);
      const base = await repo.commit({ expect: "any", changes: { "a/b": "old" }, message: "base" });

      await sql.execute("DELETE FROM objects WHERE oid = ?", (await repo.list("main", "")).find((e) => e.name === "a")?.oid ?? "");

      const blob = git.bytes(Buffer.from("new"), "hash-object", "-w", "--stdin").toString().trim();
      const expected = git.bytes(Buffer.from(`100644 blob ${blob}\ta\n`), "mktree").toString().trim();
      const { commit } = await repo.commit({ expect: "any", changes: { a: "new", "a/b": null }, message: "replace" });

      const landed = await repo.readCommit(commit);

      assert.deepEqual([landed?.tree, landed?.parents], [expected, [base.commit]]);
    } finally {
      git.remove();
    }
  });

  it("a file written over a directory of 42,000 entries before a deletion below it lands within a 100 MiB budget, with git's tree", { timeout: 120_000 }, async () => {
    const git = new Git();

    try {
      const made = (input: string, ...args: string[]) => git.bytes(Buffer.from(input), ...args).toString().trim();
      const old = made("old", "hash-object", "-w", "--stdin");
      const sub = made(Array.from({ length: 42_000 }, (_, i) => `100644 blob ${old}\tfile${String(i).padStart(5, "0")}\n`).join(""), "mktree");
      const tip = git.run("commit-tree", made(`040000 tree ${sub}\ta\n`, "mktree"), "-m", "seed");
      const expected = made(`100644 blob ${made("new", "hash-object", "-w", "--stdin")}\ta\n`, "mktree");
      const limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
      const repo = new Repository(memorySql(), { limits, admission: new Admission(100 << 20, { requestWaitMs: 1 }) });

      await repo.init({ defaultBranch: "main" });
      assert.deepEqual((await repo.receive(git.pack([tip]), [{ name: "refs/heads/main", expect: null, to: tip }])).results.map((r) => r.ok), [true]);

      const { commit } = await repo.commit({ expect: "any", changes: { a: "new", "a/file00000": null }, message: "replace" });

      assert.equal((await repo.readCommit(commit))?.tree, expected);
    } finally {
      git.remove();
    }
  });

  it("a commit over 128 directories sharing one tree id places each without comparing it with the others, and lands with git's tree", async () => {
    const git = new Git();

    try {
      const made = (input: string, ...args: string[]) => git.bytes(Buffer.from(input), ...args).toString().trim();
      const names = Array.from({ length: 128 }, (_, i) => `d${String(i).padStart(3, "0")}`);
      const subOf = (content: string) => made(`100644 blob ${made(content, "hash-object", "-w", "--stdin")}\tf\n`, "mktree");
      const rootOf = (sub: string) => made(names.map((name) => `040000 tree ${sub}\t${name}\n`).join(""), "mktree");
      const tip = git.run("commit-tree", rootOf(subOf("before")), "-m", "before");
      const repo = await newRepo();

      assert.deepEqual((await repo.receive(git.pack([tip]), [{ name: "refs/heads/main", expect: null, to: tip }])).results.map((r) => r.ok), [true]);

      let compared = 0;
      const some = Array.prototype.some;

      Array.prototype.some = function counted(this: Listed[], test: (value: Listed, index: number, array: Listed[]) => boolean) {
        const places = this.length > 0 && Object.hasOwn(Object(this[0]), "dir") && Object.hasOwn(Object(this[0]), "name");

        return some.call(this, (value: Listed, index: number, array: Listed[]) => {
          compared += Number(places);

          return test(value, index, array);
        });
      };

      const committed = repo.commit({ expect: "any", changes: Object.fromEntries(names.map((name) => [`${name}/f`, "after"])), message: "after" });
      const { commit } = await committed.finally(() => void (Array.prototype.some = some));

      assert.deepEqual([compared, (await repo.readCommit(commit))?.tree], [0, rootOf(subOf("after"))]);
    } finally {
      git.remove();
    }
  });

  it("a start of a store that holds the migration's two marks asks SQLite one question, and a first start runs all 22 steps with a mark's last, so a step added must move a mark", async () => {
    const sql = memorySql();
    const run: string[] = [];
    const start = () => new Repository(spied(sql, (q) => void run.push(q))).migrate();

    await start();
    assert.deepEqual({ statements: run.length, first: run[0], last: run.at(-1) }, {
      statements: 22,
      first: "SELECT name FROM sqlite_master WHERE name IN ('located_thinned', 'whole_bases', 'exports', 'pinned', 'captured', 'quarantine_new') ORDER BY name LIMIT 7",
      last: "CREATE TRIGGER IF NOT EXISTS located_thinned AFTER DELETE ON located WHEN (SELECT state FROM packs WHERE id = old.pack) = 'live' BEGIN INSERT OR IGNORE INTO thinned (pack) VALUES (old.pack); END",
    });
    run.length = 0;
    await start();
    assert.deepEqual(run, ["SELECT name FROM sqlite_master WHERE name IN ('located_thinned', 'whole_bases', 'exports', 'pinned', 'captured', 'quarantine_new') ORDER BY name LIMIT 7"]);
  });

  it("a start of a store that holds a table an older version left runs every step of the migration though the newest table is there", async () => {
    const sql = memorySql();

    await newRepo(sql);
    await sql.execute("CREATE TABLE exports (path TEXT)");

    const run: string[] = [];

    await new Repository(spied(sql, (q) => void run.push(q))).migrate();
    assert.deepEqual({ statements: run.length, tables: await tablesNamed(sql, ["exports", "thinned"]) }, { statements: 22, tables: ["thinned"] });
  });

  it("opens an older store and indexes its valid commits even if one published commit has an invalid parent", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ expect: "any", changes: { a: "a" }, message: "valid" });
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
    assert.deepEqual((await sql.execute<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger'")).map((r) => r.name), ["located_thinned"]);
  });

  it("a published commit the strict reader refuses, a parent line that is no id, is still read by log, read and stat", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ expect: "any", changes: { a: "a" }, message: "valid" });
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

    const { commit } = await repo.commit({ expect: "any", changes: { a: "a" }, message: "a" });

    assert.equal((await repo.send([commit], [], { ofs: true, thin: false })).objects, 3);
    assert.deepEqual(await sql.execute("SELECT name FROM sqlite_master WHERE name IN ('exports', 'pinned')"), []);
  });

  it("every object the file API makes fits the per-file limit, as a push's and a clone's must: a 40 MiB message is refused, and nothing lands", async () => {
    const repo = await newRepo();

    await assert.rejects(repo.commit({ expect: "any", changes: { a: "a" }, message: "m".repeat(40 << 20) }), (e) => e instanceof LimitError && /commit is over the limit of 32 MiB per object/.test(e.message));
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
        await repo.commit({ expect: "any", changes, message: String(i) });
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
