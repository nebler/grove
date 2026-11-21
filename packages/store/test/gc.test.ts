// gc and the requests around it: a push stopped half-way, and what waits for what (lock.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Repository } from "../src/repository.js";
import { Lock, heldUntilRead } from "../src/lock.js";
import { fetchInto, newRepo, push, source, text } from "./repos.js";
import { memorySql } from "./sqlite.js";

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

  it("gc waits for a fetch under way while another request can read", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ changes: { a: "1" }, message: "1" });
    const { commit: gone } = await repo.commit({ branch: "gone", expect: null, changes: { g: "1" }, message: "gone" });
    const order: string[] = [];

    const stream = await repo.send([gone], [], { ofs: true, thin: false });

    await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

    const gc = repo.gc().then((r) => (order.push("gc"), r));
    const read = repo.read(a, "a").then((r) => (order.push("read"), r));

    await new Promise((r) => setImmediate(r));
    const during = [...order];

    let objects = 0;

    for await (const c of stream.chunks) objects += c.length > 0 ? 1 : 0;

    assert.ok(objects > 0, "the fetch's pack was sent whole while the branch was gone");

    const done = await gc;

    assert.ok("deleted" in done && done.deleted > 0, JSON.stringify(done));
    assert.equal(text(await read), "1");
    assert.deepEqual([during, order], [["read"], ["read", "gc"]]);
  });

  it("readers can pass a waiting gc during its grace period and queue when it ends", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const lock = new Lock();
    const fetch = await lock.share();
    const order: string[] = [];
    const gc = lock.alone(1000, 900).then((release) => (order.push("gc"), release));
    const early = lock.share().then((release) => (order.push("early"), release));

    await Promise.resolve();
    const during = [...order];
    assert.deepEqual(during, ["early"]);
    (await early)();

    t.mock.timers.tick(900);
    const late = lock.share().then((release) => (order.push("late"), release));

    await Promise.resolve();
    assert.deepEqual(order, ["early"]);
    fetch();

    const collect = await gc;
    assert.ok(collect);
    collect();
    (await late)();
    assert.deepEqual(order, ["early", "gc", "late"]);
  });

  it("gc gets priority on retry during overlapping two-second reads", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const sql = memorySql();
    let started = 0;

    const repo = await newRepo({
      execute: async (query, ...params) => {
        if (query === "SELECT v FROM meta WHERE k = ?" && params[0] === "defaultBranch") {
          started++;
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }

        return sql.execute(query, ...params);
      },
      transaction: (fn) => sql.transaction(fn),
    });

    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const reads = [repo.settings()];

    await flush();

    const first = repo.gc();

    for (let ms = 500; ms < 14_000; ms += 500) {
      t.mock.timers.tick(500);
      reads.push(repo.settings());
      await flush();
      assert.equal(started, reads.length, `read admitted at ${ms} ms`);
    }

    t.mock.timers.tick(1_500);
    await flush();
    assert.deepEqual(await first, { deferred: "requests under way" });

    const retry = repo.gc();
    const late = repo.settings();

    await flush();
    assert.equal(started, reads.length, "the retry queues the next read");

    t.mock.timers.tick(500);
    await flush();
    assert.ok("deleted" in await retry);

    t.mock.timers.tick(2_000);
    await Promise.all([...reads, late]);
    assert.equal(started, reads.length + 1);
  });

  it("offers grace again if an existing fetch outlasts the priority retry", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const repo = new Repository(memorySql(), { streamIdleMs: 60_000 });

    await repo.init({ defaultBranch: "main" });

    const { commit } = await repo.commit({ changes: { a: "1" }, message: "first" });
    const stream = await repo.send([commit], [], { ofs: true, thin: false });

    for (let attempt = 0; attempt < 2; attempt++) {
      const gc = repo.gc();

      t.mock.timers.tick(15_000);
      assert.deepEqual(await gc, { deferred: "requests under way" });
    }

    const order: string[] = [];
    const gc = repo.gc().then(() => order.push("gc"));
    const read = repo.settings().then(() => order.push("read"));

    await new Promise((resolve) => setImmediate(resolve));

    const during = [...order];

    await stream.chunks.return(undefined);
    await Promise.all([gc, read]);
    assert.deepEqual([during, order], [["read"], ["read", "gc"]]);
  });

  it("a writer waiting behind gc still queues later reads", async () => {
    const lock = new Lock();
    const fetch = await lock.share();
    const gc = lock.alone(1000, 900);
    const writer = lock.alone();
    const order: string[] = [];
    const read = lock.share().then((release) => (order.push("read"), release));

    await Promise.resolve();
    assert.deepEqual(order, []);
    fetch();

    const collect = await gc;
    assert.ok(collect);
    collect();

    const write = await writer;
    assert.ok(write);
    assert.deepEqual(order, []);
    write();
    (await read)();
    assert.deepEqual(order, ["read"]);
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
