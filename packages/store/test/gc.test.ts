import assert from "node:assert/strict";
import { gateOf } from "../src/sql.js";
import { randomBytes } from "node:crypto";
import { describe, it, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Lock } from "../src/lock.js";
import { releaseOnStreamEndOrIdle } from "../src/stream.js";
import { type GcOutcome, Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { fetchInto, newRepo, push, source, stored, text } from "./repos.js";
import { collectGarbage } from "../src/gc.js";
import { GC_PAGE_ROWS } from "../src/limits.js";
import { silent } from "../src/seams.js";
import { gated, memorySql, spied } from "./sqlite.js";
import v8 from "node:v8";
import vm from "node:vm";

v8.setFlagsFromString("--expose_gc");

// SAFETY: --expose_gc exposes V8's global gc() function inside a new VM context.
const collect = vm.runInNewContext("gc") as () => void;

async function heldBuffers(): Promise<number> {
  for (let i = 0; i < 3; i++) {
    collect();
    await nextTurn();
  }

  return process.memoryUsage().arrayBuffers;
}

describe("Repository: crashes and gc", () => {
  it("gc deletes the verdicts of special files a refused push left, with the files, and keeps those of files still stored", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);
    const verdicts = async () => (await sql.execute<{ oid: string }>("SELECT oid FROM special ORDER BY oid")).map((r) => r.oid);

    try {
      git.write(".gitattributes", "* text\n");
      await push(git, repo, [git.commit("good")]);

      const kept = git.run("rev-parse", "HEAD:.gitattributes");

      git.write(".gitattributes", `${"x".repeat(2049)}\n`);

      const bad = git.commit("bad");
      const refused = git.run("rev-parse", "HEAD:.gitattributes");

      assert.deepEqual((await repo.receive(git.pack([bad], "--delta-base-offset"), [{ name: "refs/heads/bad", expect: null, to: bad }])).results.map((r) => r.ok), [false]);
      await sql.execute("INSERT INTO special (oid, kind, problem) VALUES (?, 'gitattributes', NULL)", "1".repeat(40));
      assert.deepEqual(await verdicts(), ["1".repeat(40), kept, refused].sort());
      await repo.gc();
      assert.deepEqual(await verdicts(), [kept]);
    } finally {
      git.remove();
    }
  });

  it("gc, a seal and a clear leave none of the bytes the repository's reads had cached", async () => {
    const cached = async (deleting: (repo: Repository) => Promise<object | void>) => {
      const git = new Git();
      const repo = await newRepo();

      try {
        git.write("f", randomBytes(12 << 20));
        await push(git, repo, [`main=${git.commit("c")}`]);
        await fetchInto(repo, [git.run("rev-parse", "HEAD")]);

        const before = await heldBuffers();

        await deleting(repo);

        const freed = before - (await heldBuffers());

        await repo.needsGc();

        return freed >= 11 << 20;
      } finally {
        git.remove();
      }
    };

    const freed = [];

    for (const deleting of [(repo: Repository) => repo.gc(), (repo: Repository) => repo.seal({ readOnly: true, defaultBranchOnly: false }), (repo: Repository) => repo.clear()]) freed.push(await cached(deleting));

    assert.deepEqual(freed, [true, true, true]);
  });

  it("gc reserves the repack scan before deleting even one loose object", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    await repo.commit({ expect: "any", changes: { f: "live" }, message: "one" });
    await stored(sql, "blob", Buffer.from("dead"));

    const writes: string[] = [];

    const observed = spied(sql, (q) => {
      if (/^\s*(DELETE|INSERT|UPDATE|REPLACE)/i.test(q)) writes.push(q);
    });

    await assert.rejects(collectGarbage(gateOf(observed), silent, undefined, 64 << 10), /pending changes/);
    assert.deepEqual(writes, []);
    assert.deepEqual((await sql.execute("SELECT count(*) AS n FROM objects")).map((r) => r.n), [4]);
  });

  it("a push killed between its objects and its refs: its objects wait in quarantine; a restart sees them and its gc clears them", async () => {
    const git = source();
    const sql = memorySql();

    let reached = () => {};

    const atHook = new Promise<void>((r) => {
      reached = r;
    });

    const dying = await newRepo(sql, { beforeRefUpdate: async () => {
      reached();
      await new Promise<never>(() => {});
    } });

    try {
      await push(git, await newRepo(sql), ["main=main~1"]);

      const before = await dying.refs();

      void push(git, dying, ["main"]);
      await atHook;
      assert.deepEqual((await sql.execute<{ state: string }>("SELECT state FROM packs ORDER BY id")).map((p) => p.state), ["live", "quarantine"]);

      const restarted = await newRepo(sql);

      assert.deepEqual(await restarted.refs(), before);
      assert.equal(await restarted.needsGc(), true);
      assert.equal(await restarted.needsGc(), true);

      const gc = await restarted.gc();

      assert.ok("deleted" in gc && gc.deleted === git.run("rev-list", "--objects", "main").split("\n").length, JSON.stringify(gc));
      assert.equal(await restarted.needsGc(), false);

      const main1 = git.run("rev-parse", "main~1");

      git.verifyPack((await fetchInto(await newRepo(sql), [main1])).pack, main1);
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

      const restarted = await newRepo(sql);

      assert.equal(await restarted.needsGc(), true);
      assert.ok("deleted" in (await restarted.gc()));
      assert.equal(await (await newRepo(sql)).needsGc(), false);

      const main1 = git.run("rev-parse", "main~1");

      git.verifyPack((await fetchInto(await newRepo(sql), [main1])).pack, main1);
    } finally {
      git.remove();
    }
  });

  it("gc keeps blobs that the file API reads through noncanonical gitlink modes", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);
    const modes = ["160000", "0160000", "160644"];
    const entries: Buffer[] = [];

    try {
      for (const [i, mode] of modes.entries()) {
        const name = `sub${i}`;

        git.write(name, name);

        const blob = git.run("hash-object", "-w", name);

        entries.push(Buffer.from(`${mode} ${name}\0`), Buffer.from(blob, "hex"));
      }

      git.write("legacy-tree", Buffer.concat(entries));

      const tree = git.run("hash-object", "-w", "--literally", "-t", "tree", "legacy-tree");
      const commit = git.run("commit-tree", tree, "-m", "legacy");

      for (const [oid, { type, data }] of git.objects()) assert.equal(await stored(sql, type, data), oid);

      await sql.execute("DELETE FROM quarantine");
      await sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", commit);

      const read = () => Promise.all(modes.map(async (_, i) => text(await repo.read("main", `sub${i}`))));

      assert.deepEqual(await read(), [null, "sub1", "sub2"]);

      const gc = await repo.gc();

      assert.deepEqual(await read(), [null, "sub1", "sub2"]);
      assert.ok("deleted" in gc);
      assert.deepEqual({ reachable: gc.reachable, deleted: gc.deleted }, { reachable: 4, deleted: 1 });
    } finally {
      git.remove();
    }
  });

  it("gc waits for a fetch under way, and requests that come after the gc wait for it, then succeed", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ expect: "any", changes: { a: "1" }, message: "1" });
    const { commit: gone } = await repo.commit({ branch: "gone", expect: null, changes: { g: "1" }, message: "gone" });
    const order: string[] = [];

    const stream = await repo.send([gone], [], { ofs: true, thin: false });

    await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

    const gc = repo.gc().then((r) => (order.push("gc"), r));
    const read = repo.read(a, "a").then((r) => (order.push("read"), r));

    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, [], "the gc waits for the fetch, the read for the gc");

    let objects = 0;

    for await (const c of stream.chunks) objects += c.length > 0 ? 1 : 0;

    assert.ok(objects > 0, "the fetch's pack was sent whole while the branch was gone");

    const done = await gc;

    assert.ok("deleted" in done && done.deleted > 0, JSON.stringify(done));
    assert.equal(text(await read), "1");
    assert.deepEqual(order, ["gc", "read"]);
  });

  it("a gc that waits longer than its limit for the requests under way gives up and holds nothing", async () => {
    const lock = new Lock();
    const fetch = await lock.share();

    assert.equal(await lock.alone(20), null);

    const next = await lock.share();

    fetch();
    next();
    assert.ok((await lock.alone(20)) !== null);
  });

  it("a fetch whose pack is returned before its first read frees its share at once", async () => {
    const lock = new Lock();
    let returned = false;

    async function* pack() {
      try {
        yield Buffer.from("PACK");
      } finally {
        returned = true;
      }
    }

    const inner = pack();
    const chunks = releaseOnStreamEndOrIdle(inner, await lock.share(), 60_000);

    await chunks.return(undefined);

    const gc = await lock.alone(20);

    assert.ok(gc !== null, "the share is free without waiting for the idle limit");
    gc();
    assert.equal(returned, false, "a pack never started has nothing to end");
    assert.equal((await inner.next()).done, true);
    await chunks.return(undefined);
    assert.ok((await lock.share()) !== null);
  });

  it("a fetch whose pack nobody reads is aborted after its idle limit and frees its share", async () => {
    const lock = new Lock();
    let returned = false;

    async function* pack() {
      try {
        yield Buffer.from("PACK");
        yield Buffer.from("rest");
      } finally {
        returned = true;
      }
    }

    const chunks = releaseOnStreamEndOrIdle(pack(), await lock.share(), 20);

    assert.equal((await chunks.next()).value?.toString(), "PACK");

    const gc = await lock.alone(1000);

    assert.ok(gc !== null, "the stream left unread freed its share");
    assert.ok(returned, "and its pack was ended");
    await assert.rejects(chunks.next(), /not read for/);
    gc();
  });
});

async function busyRepo() {
  const repo = await newRepo();
  const { commit: main } = await repo.commit({ expect: "any", changes: { a: "a" }, message: "main" });
  const { commit: gone } = await repo.commit({ expect: "any", branch: "gone", changes: { g: "g" }, message: "gone" });
  const { chunks } = await repo.send([main], [], { ofs: true, thin: false });

  await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

  return { repo, main, gone, chunks };
}

async function expectDeferral(t: TestContext, repo: Repository, ms: number, waitMs?: number) {
  const start = Date.now();
  let outcome: GcOutcome | undefined;
  const gc = repo.gc(waitMs).then((result) => { outcome = result; });
  let read: { file: string | null; waited: number } | undefined;
  const reading = repo.read("main", "a").then((file) => { read = { file: text(file), waited: Date.now() - start }; });

  t.mock.timers.tick(ms - 1);
  await nextTurn();
  assert.equal(outcome, undefined);
  assert.equal(read, undefined);

  t.mock.timers.tick(1);
  await nextTurn();
  assert.deepEqual(outcome, { deferred: "requests under way" });
  assert.deepEqual(read, { file: "a", waited: ms });
  await Promise.all([gc, reading]);
}

function assertCollected(outcome: GcOutcome, expected: { reachable: number; deleted: number; repacked: number }) {
  assert.ok("ms" in outcome, JSON.stringify(outcome));

  const { ms, ...counts } = outcome;

  assert.ok(Number.isSafeInteger(ms) && ms >= 0);
  assert.deepEqual(counts, expected);
}

describe("Repository: gc lock wait", () => {
  it("gc defers at the requested wait and releases a queued read without changing the database", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { repo, gone, chunks } = await busyRepo();

    await expectDeferral(t, repo, 250, 250);
    assert.equal(await repo.typeOf(gone), "commit");
    assert.equal(await repo.needsGc(), true);
    await chunks.return(undefined);
    assertCollected(await repo.gc(), { reachable: 3, deleted: 3, repacked: 0 });
    assert.equal(await repo.needsGc(), false);
  });

  it("gc waits the full 15 seconds by default", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { repo, chunks } = await busyRepo();

    await expectDeferral(t, repo, 15_000);
    await chunks.return(undefined);
  });

  it("gc takes the lock on its first attempt when the fetch ends within one second", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { repo, gone, chunks } = await busyRepo();
    const gc = repo.gc(1_000);
    const read = repo.typeOf(gone);

    t.mock.timers.tick(500);
    await chunks.return(undefined);
    assertCollected(await gc, { reachable: 3, deleted: 3, repacked: 0 });
    assert.equal(await read, null);
  });
});

describe("Repository: gc excludes other requests", () => {
  it("a first-parent read already under way can still follow a deleted branch while gc waits", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const git = source();

    try {
      const tip = git.run("rev-parse", "main");
      const parent = git.run("rev-parse", "main^");
      const sql = memorySql();
      const gate = gated(sql, (q, p) => q.includes("length(z) AS stored") && q.includes("oid NOT IN (SELECT oid FROM quarantine)") && p.includes(tip));
      const repo = await newRepo(gate.sql);

      await push(git, repo, ["gone=main", "main=main^"]);
      const reading = repo.hasFirstParent("gone", parent, 2);

      await gate.reached;
      await repo.updateRefs([{ name: "refs/heads/gone", expect: tip, to: null }]);
      const gc = repo.gc();

      await nextTurn();
      assert.deepEqual(await sql.execute("SELECT oid FROM quarantine"), []);
      gate.release();
      assert.equal(await reading, true);
      assertCollected(await gc, { reachable: 6, deleted: 3, repacked: 0 });
    } finally {
      git.remove();
    }
  });

  it("a push re-sending just the deleted branch's commit keeps its tree after a gc defers", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const git = source();

    try {
      const tip = git.run("rev-parse", "main");
      const parent = git.run("rev-parse", "main^");
      const onlyTip = git.bytes(Buffer.from(`${tip}\n`), "pack-objects", "--stdout", "-q");
      const stored = Promise.withResolvers<void>();
      const publish = Promise.withResolvers<void>();
      let pause = false;

      const repo = await newRepo(memorySql(), { beforeRefUpdate: async () => {
        if (pause) {
          stored.resolve();
          await publish.promise;
        }
      } });

      assert.equal(onlyTip.readUInt32BE(8), 1);
      await push(git, repo, ["gone=main", "main=main^"]);
      const held = await repo.send([parent], [], { ofs: true, thin: false });

      await repo.updateRefs([{ name: "refs/heads/gone", expect: tip, to: null }]);
      pause = true;

      const gc = repo.gc();
      const receive = repo.receive(onlyTip, [{ name: "refs/heads/restored", expect: null, to: tip }]);

      t.mock.timers.tick(15_000);
      await stored.promise;
      await held.chunks.return(undefined);
      const outcome = await gc;

      publish.resolve();
      const change = { name: "refs/heads/restored", from: null, to: tip };

      assert.deepEqual(await receive, { unpack: "ok", moved: [change], results: [{ name: change.name, ok: true, change }] });
      assert.deepEqual(outcome, { deferred: "requests under way" });
      assertCollected(await repo.gc(), { reachable: 9, deleted: 0, repacked: 0 });
      git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
    } finally {
      git.remove();
    }
  });

  it("a ref deletion queued while gc waits leaves gcNeeded set for the next collection", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { repo, main, chunks } = await busyRepo();
    const gc = repo.gc();
    const name = "refs/heads/main";
    const dropping = repo.updateRefs([{ name, expect: main, to: null }]);
    const change = { name, from: main, to: null };

    await chunks.return(undefined);
    assertCollected(await gc, { reachable: 3, deleted: 3, repacked: 0 });
    assert.deepEqual(await dropping, { results: [{ name, ok: true, change }], moved: [change] });
    assert.deepEqual(await repo.refs(), new Map());
    assert.equal(await repo.typeOf(main), "commit");
    assert.equal(await repo.needsGc(), true);
    assertCollected(await repo.gc(), { reachable: 0, deleted: 3, repacked: 0 });
    assert.equal(await repo.needsGc(), false);
  });
});

describe("gc's reads of the packs it deletes", () => {
  it("2,001 empty live packs are deleted, and no statement returns more than a page of 2,000 rows", async () => {
    const sql = memorySql();

    await newRepo(sql);
    await sql.execute("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2001) INSERT INTO packs (state, bytes) SELECT 'live', 0 FROM n");

    let most = 0;

    await collectGarbage(gateOf(spied(sql, (_, rows) => void (most = Math.max(most, rows.length)))), silent);

    const [left] = await sql.execute<{ n: number }>("SELECT count(*) AS n FROM packs");

    assert.deepEqual({ most, left: left?.n }, { most: GC_PAGE_ROWS, left: 0 });
  });
});

describe("whether gc is due", () => {
  const reasons: [string, string[]][] = [
    ["nothing", []],
    ["no clean marker", ["DELETE FROM meta WHERE k = 'clean'"]],
    ["gcNeeded set", ["INSERT INTO meta (k, v) VALUES ('gcNeeded', '1')"]],
    ["an id in quarantine", [`INSERT INTO quarantine (oid) VALUES ('${"1".repeat(40)}')`]],
    ["a dead pack", ["INSERT INTO packs (state, bytes) VALUES ('dead', 0)"]],
    ["16 small live packs", Array(16).fill("INSERT INTO packs (state, bytes) VALUES ('live', 1)")],
    ["17 small live packs", Array(17).fill("INSERT INTO packs (state, bytes) VALUES ('live', 1)")],
    ["17 live packs of 1 MiB", Array(17).fill("INSERT INTO packs (state, bytes) VALUES ('live', 1048576)")],
  ];

  it("is answered in one statement, yes for each reason gc has to run and no otherwise", async () => {
    const answers: [string, boolean, number][] = [];

    for (const [reason, statements] of reasons) {
      const sql = memorySql();

      await newRepo(sql);

      for (const s of statements) await sql.execute(s);

      let ran = 0;
      const due = await new Repository(spied(sql, () => void ran++)).needsGc();

      answers.push([reason, due, ran]);
    }

    assert.deepEqual(answers, [
      ["nothing", false, 1], ["no clean marker", true, 1], ["gcNeeded set", true, 1], ["an id in quarantine", true, 1], ["a dead pack", true, 1],
      ["16 small live packs", false, 1], ["17 small live packs", true, 1], ["17 live packs of 1 MiB", false, 1],
    ]);
  });
});
