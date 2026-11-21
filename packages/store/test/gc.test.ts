// gc and the requests around it: a push stopped half-way, and what waits for what (lock.ts).
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Lock, heldUntilRead } from "../src/lock.js";
import { Repository, type GcOutcome } from "../src/repository.js";
import { fetchInto, newRepo, push, source, text } from "./repos.js";
import { gated, memorySql, spied } from "./sqlite.js";

const HOST_RETRY_MS = 60_000;

describe("Repository: crashes and gc", () => {
  it("a push killed between its objects and its refs: its objects wait in quarantine; a restart sees them and its gc clears them", async () => {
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
      assert.ok((await sql.execute("SELECT 1 FROM quarantine")).length > 0);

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

  it("gc waits for a fetch under way, and requests that come after the gc wait for it, then succeed", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ changes: { a: "1" }, message: "1" });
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

    // The gc that gave up left the queue: a share after it is not held behind it.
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
    const chunks = heldUntilRead(inner, await lock.share(), 60_000);

    await chunks.return(undefined);

    const gc = await lock.alone(20);

    assert.ok(gc !== null, "the share is free without waiting for the idle limit");
    gc();
    assert.equal(returned, false, "a pack never started has nothing to end");
    assert.equal((await inner.next()).done, true);
    // Returned twice, the share is given back once.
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

    const chunks = heldUntilRead(pack(), await lock.share(), 20);

    assert.equal((await chunks.next()).value?.toString(), "PACK");

    const gc = await lock.alone(1000);

    assert.ok(gc !== null, "the stream left unread freed its share");
    assert.ok(returned, "and its pack was ended");
    await assert.rejects(chunks.next(), /not read for/);
    gc();
  });
});

async function busyRepo(sql = memorySql()) {
  const repo = new Repository(sql, { streamIdleMs: 2 * 60 * 60_000 });

  await repo.init({ defaultBranch: "main" });

  const { commit: main } = await repo.commit({ changes: { a: "a" }, message: "main" });
  const { commit: gone } = await repo.commit({ branch: "gone", changes: { g: "g" }, message: "gone" });
  const { chunks } = await repo.send([main], [], { ofs: true, thin: false });

  await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

  return { repo, main, gone, chunks };
}

async function expectDeferral(t: TestContext, repo: Repository, ms: number) {
  const start = Date.now();
  let outcome: GcOutcome | undefined;
  const gc = repo.gc().then((result) => { outcome = result; });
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

function assertCollected(outcome: GcOutcome, expected: { reachable: number; deleted: number }) {
  assert.ok("ms" in outcome, JSON.stringify(outcome));

  const { ms, ...counts } = outcome;

  assert.ok(Number.isSafeInteger(ms) && ms >= 0);
  assert.deepEqual(counts, expected);
}

describe("Repository: gc lock wait", () => {
  it("reads wait at most one second per gc attempt during a ten-minute fetch, then gc runs on retry", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const { repo, gone, chunks } = await busyRepo();
    const start = Date.now();

    for (let attempt = 0; attempt < 10; attempt++) {
      await expectDeferral(t, repo, 1_000);
      assert.equal(await repo.typeOf(gone), "commit");
      assert.equal(await repo.needsGc(), true);
      t.mock.timers.tick(attempt === 9 ? 50_000 : HOST_RETRY_MS);
    }

    assert.equal(Date.now() - start, 600_000);
    await chunks.return(undefined);
    t.mock.timers.tick(10_000);
    assertCollected(await repo.gc(), { reachable: 3, deleted: 3 });
    assert.equal(await repo.needsGc(), false);
  });

  it("after 60 deferrals gc waits 15 seconds and takes the lock when the fetch ends during that wait", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const { repo, chunks } = await busyRepo();

    for (let attempt = 0; attempt < 60; attempt++) {
      await expectDeferral(t, repo, 1_000);
      t.mock.timers.tick(HOST_RETRY_MS);
    }

    await expectDeferral(t, repo, 15_000);
    t.mock.timers.tick(HOST_RETRY_MS);
    const gc = repo.gc();

    t.mock.timers.tick(14_999);
    await chunks.return(undefined);
    assertCollected(await gc, { reachable: 3, deleted: 3 });
  });

  it("a failed gc preserves the deferral count and a successful gc resets it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

    let fail = false;

    const sql = spied(memorySql(), (query) => {
      if (fail && query.startsWith("SELECT oid AS k, oid, size, type FROM objects")) throw new Error("disk I/O error");
    });

    const { repo, main, chunks } = await busyRepo(sql);

    for (let attempt = 0; attempt < 60; attempt++) await expectDeferral(t, repo, 1_000);

    await chunks.return(undefined);
    fail = true;
    await assert.rejects(repo.gc(), /disk I\/O error/);
    assert.equal(await repo.needsGc(), true);
    fail = false;

    const afterFailure = await repo.send([main], [], { ofs: true, thin: false });

    await expectDeferral(t, repo, 15_000);
    await afterFailure.chunks.return(undefined);
    assertCollected(await repo.gc(), { reachable: 3, deleted: 3 });

    const afterSuccess = await repo.send([main], [], { ofs: true, thin: false });

    await expectDeferral(t, repo, 1_000);
    await afterSuccess.chunks.return(undefined);
  });

  it("gc takes the lock on its first attempt when the fetch ends within one second", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { repo, gone, chunks } = await busyRepo();
    const gc = repo.gc();
    const read = repo.typeOf(gone);

    t.mock.timers.tick(500);
    await chunks.return(undefined);
    assertCollected(await gc, { reachable: 3, deleted: 3 });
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
      assertCollected(await gc, { reachable: 6, deleted: 3 });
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
      assertCollected(await repo.gc(), { reachable: 9, deleted: 0 });
      git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
    } finally {
      git.remove();
    }
  });

  it("a ref deletion queued while gc waits leaves gcNeeded set for the next collection", async () => {
    const { repo, main, chunks } = await busyRepo();
    const gc = repo.gc();
    const dropping = repo.updateRefs([{ name: "refs/heads/main", expect: main, to: null }]);

    await chunks.return(undefined);
    assertCollected(await gc, { reachable: 3, deleted: 3 });
    assert.deepEqual((await dropping).moved, [{ name: "refs/heads/main", from: main, to: null }]);
    assert.deepEqual(await repo.refs(), new Map());
    assert.equal(await repo.typeOf(main), "commit");
    assert.equal(await repo.needsGc(), true);
    assertCollected(await repo.gc(), { reachable: 0, deleted: 3 });
    assert.equal(await repo.needsGc(), false);
  });
});
