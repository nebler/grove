import { BASE_BYTES, CHECK_BYTES, GC_PLAN_BYTES, GC_WALK_BYTES, NEGOTIATION_BYTES, PACK_INDEX_ENTRY_BYTES, PUSH_HELD_BYTES, PUSH_OBJECTS_IN_FLIGHT, RUN_BYTES, SELECT_BYTES, STEP_BYTES, WALK_BYTES } from "../src/limits.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Admission, minBudget, worstCase } from "../src/admission.js";
import { BusyError, LimitError } from "../src/errors.js";
import { Repository } from "../src/repository.js";
import { type Limits, unlimited } from "../src/seams.js";
import { memorySql } from "./sqlite.js";

const TEST_LIMITS: Limits = {
  maxPushBytes: 1 << 20,
  maxObjects: 1000,
  maxFileBytes: 256 << 10,
  maxRefBytes: 4 << 10,
};

const PROD_LIMITS: Limits = {
  maxPushBytes: 64 << 20,
  maxObjects: 50_000,
  maxFileBytes: 32 << 20,
  maxRefBytes: 1 << 20,
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("Admission", () => {
  it("computes each operation's worst case from the store's limit constants and rejects non-finite limits", () => {
    assert.equal(
      worstCase("push", PROD_LIMITS),
      PROD_LIMITS.maxRefBytes + PUSH_HELD_BYTES + PROD_LIMITS.maxObjects * PACK_INDEX_ENTRY_BYTES + BASE_BYTES + PUSH_OBJECTS_IN_FLIGHT * PROD_LIMITS.maxFileBytes
        + STEP_BYTES + CHECK_BYTES + RUN_BYTES,
    );
    assert.equal(worstCase("unbundle", PROD_LIMITS), worstCase("push", PROD_LIMITS) + PROD_LIMITS.maxPushBytes);
    assert.equal(worstCase("fetch", PROD_LIMITS), NEGOTIATION_BYTES + Math.max(WALK_BYTES, SELECT_BYTES + RUN_BYTES));
    assert.equal(worstCase("gc", PROD_LIMITS), GC_WALK_BYTES + GC_PLAN_BYTES);
    assert.equal(worstCase("updateRefs", PROD_LIMITS), CHECK_BYTES + PROD_LIMITS.maxRefBytes);
    assert.equal(worstCase("clone", PROD_LIMITS), worstCase("fetch", PROD_LIMITS) + worstCase("unbundle", PROD_LIMITS));
    assert.equal(minBudget(PROD_LIMITS), worstCase("clone", PROD_LIMITS) + worstCase("fetch", PROD_LIMITS));

    assert.throws(() => worstCase("push", unlimited), /maxPushBytes/);
    assert.throws(() => worstCase("updateRefs", { ...PROD_LIMITS, maxRefBytes: Infinity }), /maxRefBytes/);
    assert.throws(() => worstCase("push", { ...PROD_LIMITS, maxFileBytes: Infinity }), /maxFileBytes/);

    const defaults = new Admission(minBudget(PROD_LIMITS));

    assert.equal(defaults.requestWaitMs, 10_000);
    assert.equal(defaults.gcWaitMs, 15_000);
    assert.equal(defaults.drainMs, 5_000);
    assert.equal(defaults.fetchBodyMs, 10_000);
    assert.equal(defaults.pushBodyMs, 480_000);
    assert.equal(defaults.pushIdleMs, 30_000);
    assert.equal(defaults.cloneWaitMs, 25_000);
    assert.ok(defaults.cloneWaitMs > defaults.requestWaitMs);
  });

  it("reserves the documented byte totals under the Artifacts limits", () => {
    assert.deepEqual({
      push: worstCase("push", PROD_LIMITS),
      unbundle: worstCase("unbundle", PROD_LIMITS),
      fetch: worstCase("fetch", PROD_LIMITS),
      gc: worstCase("gc", PROD_LIMITS),
      updateRefs: worstCase("updateRefs", PROD_LIMITS),
      clone: worstCase("clone", PROD_LIMITS),
      minimum: minBudget(PROD_LIMITS),
    }, {
      push: 225_952_384,
      unbundle: 293_061_248,
      fetch: 285_212_672,
      gc: 536_870_912,
      updateRefs: 68_157_440,
      clone: 578_273_920,
      minimum: 863_486_592,
    });
  });

  it("a commit is admitted on what its keys need, and again once on what its contents turn out to: 3 files once at 75,505,581, 64 MiB with a 32 MiB file at 159,626,056 then in tier one at 338,807,196, and a byte less than that is busy", async () => {
    const small = { expect: "any", changes: { a: "1", b: "2", c: "3" }, message: "m" };
    const files = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`f${String(i).padStart(5, "0")}`, "x"]));
    const large = { expect: "any", changes: { ...files, a: Buffer.alloc(32 << 20), b: Buffer.alloc((32 << 20) - 140_003) }, message: "m" };
    const outcomes = [];

    for (const budget of [338_807_196, 338_807_195]) {
      const asked: number[] = [];
      const admission = new Admission(budget, { requestWaitMs: 25 });
      const [tryEnter, enter] = [admission.tryEnter.bind(admission), admission.enter.bind(admission)];

      admission.tryEnter = (bytes) => {
        const granted = tryEnter(bytes);

        if (granted) asked.push(bytes);

        return granted;
      };

      admission.enter = (bytes, waitMs) => (asked.push(bytes), enter(bytes, waitMs));

      const repo = new Repository(memorySql(), { limits: PROD_LIMITS, admission });

      await repo.init({ defaultBranch: "main" });

      for (const c of [small, large]) outcomes.push(await repo.commit(c).then(() => "landed", (e: Error) => (e instanceof BusyError ? "busy" : e.message)));

      outcomes.push(asked);
    }

    assert.deepEqual(outcomes, [
      "landed", "landed", [75_505_581, 159_626_056, 338_807_196],
      "landed", "busy", [75_505_581, 159_626_056, 338_807_196],
    ]);
  });

  it("refuses to construct a Repository with an Admission and non-finite limits", () => {
    const admission = new Admission(minBudget(PROD_LIMITS));

    assert.throws(() => new Repository(memorySql(), { admission, limits: unlimited }), /maxPushBytes/);
    assert.throws(() => new Repository(memorySql(), { admission, limits: { ...PROD_LIMITS, maxPushBytes: Infinity } }), /maxPushBytes/);
    assert.throws(() => new Repository(memorySql(), { admission, limits: { ...PROD_LIMITS, maxRefBytes: Infinity } }), /maxRefBytes/);
    assert.throws(() => new Repository(memorySql(), { admission, limits: { ...PROD_LIMITS, maxObjects: Infinity } }), /maxObjects/);
    assert.throws(() => new Repository(memorySql(), { admission, limits: { ...PROD_LIMITS, maxFileBytes: Infinity } }), /maxFileBytes/);
  });

  it("counts no push body, and an unbundle's once up to the size held in one buffer and twice past it", () => {
    const rest = worstCase("unbundle", { ...PROD_LIMITS, maxPushBytes: 0 });

    assert.equal(worstCase("push", { ...PROD_LIMITS, maxPushBytes: 1 }), worstCase("push", { ...PROD_LIMITS, maxPushBytes: 1 << 30 }));
    assert.equal(worstCase("unbundle", { ...PROD_LIMITS, maxPushBytes: 64 << 20 }), rest + (64 << 20));
    assert.equal(worstCase("unbundle", { ...PROD_LIMITS, maxPushBytes: 65 << 20 }), rest + 2 * (65 << 20));
  });

  it("a gc waits for the budget no longer than the wait it was given", async () => {
    const admission = new Admission(worstCase("gc", TEST_LIMITS), { gcWaitMs: 60_000 });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });
    const held = await admission.enter(admission.budget, 100);
    const began = Date.now();

    assert.ok(held);
    assert.deepEqual(await repo.gc(20), { deferred: "memory budget" });
    assert.ok(Date.now() - began < 5_000, "the brief wait, not the budget's own 60 s");
    held();
  });

  it("gc defers at the admission deadline when the caller can wait longer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const admission = new Admission(worstCase("gc", TEST_LIMITS), { gcWaitMs: 20 });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });
    const held = await admission.enter(admission.budget);

    assert.ok(held);

    const result = repo.gc(30_000);

    t.mock.timers.tick(19);
    assert.equal(await Promise.race([result, Promise.resolve("waiting")]), "waiting");
    t.mock.timers.tick(1);
    const nextTurn = new Promise<string>((resolve) => setImmediate(() => resolve("waiting")));

    assert.deepEqual(await Promise.race([result, nextTurn]), { deferred: "memory budget" });
    held();
  });

  it("enforces strict FIFO order, all or nothing", async () => {
    const admission = new Admission(100);
    const first = await admission.enter(40, 100);
    const second = await admission.enter(20, 100);

    assert.ok(first && second);
    assert.equal(admission.used, 60);

    const granted: string[] = [];

    const waitA = admission.enter(50, 1000).then((r) => {
      if (r) granted.push("A");

      return r;
    });

    const waitB = admission.enter(30, 1000).then((r) => {
      if (r) granted.push("B");

      return r;
    });

    const waitC = admission.enter(20, 1000).then((r) => {
      if (r) granted.push("C");

      return r;
    });

    second();
    await pause(10);
    assert.deepEqual(granted, ["A"]);
    assert.equal(admission.used, 90);

    first();
    const [relA, relB, relC] = await Promise.all([waitA, waitB, waitC]);

    assert.deepEqual(granted, ["A", "B", "C"]);
    assert.equal(admission.used, 100);

    relA?.();
    relB?.();
    relC?.();
    assert.equal(admission.used, 0);
  });

  it("blocks smaller arrivals behind a larger FIFO head so all-or-nothing holds", async () => {
    const admission = new Admission(100);
    const held = await admission.enter(60, 100);

    assert.ok(held);

    const order: string[] = [];

    const big = admission.enter(70, 1000).then((r) => {
      if (r) order.push("big");

      return r;
    });

    const small = admission.enter(30, 1000).then((r) => {
      if (r) order.push("small");

      return r;
    });

    await pause(10);
    assert.deepEqual(order, [], "small must wait behind big even though 40 bytes are free");

    held();
    const [relBig, relSmall] = await Promise.all([big, small]);

    assert.deepEqual(order, ["big", "small"]);
    assert.equal(admission.used, 100);
    relBig?.();
    relSmall?.();
    assert.equal(admission.used, 0);
  });

  it("refuses a wait past its bound and unblocks waiters behind it", async () => {
    const admission = new Admission(100);
    const held = await admission.enter(60, 100);

    assert.ok(held);
    assert.equal(await admission.enter(101, 50), null, "request larger than total budget fails immediately");

    const big = admission.enter(50, 25);
    const small = admission.enter(40, 500);

    assert.equal(await big, null);
    const relSmall = await small;

    assert.ok(relSmall !== null, "small is granted as soon as the timed-out head leaves the queue");
    assert.equal(admission.used, 100);

    held();
    relSmall();
    assert.equal(admission.used, 0);
  });

  it("releases a reservation exactly once even when called twice", async () => {
    const admission = new Admission(100);
    const a = await admission.enter(50, 100);
    const b = await admission.enter(50, 100);

    assert.ok(a && b);
    assert.equal(admission.used, 100);

    a();
    a();
    a();
    assert.equal(admission.used, 50);

    b();
    b();
    assert.equal(admission.used, 0);
  });

  it("shrinks a held reservation in place and serves the queue with what it gave back, and its release then gives back only what it still holds; growing one, or one no longer held, is refused", async () => {
    const admission = new Admission(100);
    const held = await admission.enter(80, 100);
    const refusal = (shrink: () => void) => assert.throws(shrink, RangeError) ?? "refused";

    assert.ok(held);

    const waiting = admission.enter(50, 500);

    admission.shrink(held, 30);

    const granted = await waiting;
    const afterShrink = admission.used;
    const grown = refusal(() => admission.shrink(held, 31));

    held();

    const afterRelease = admission.used;
    const released = refusal(() => admission.shrink(held, 0));

    granted?.();

    assert.deepEqual({ granted: granted !== null, afterShrink, grown, afterRelease, released, after: admission.used }, {
      granted: true, afterShrink: 80, grown: "refused", afterRelease: 50, released: "refused", after: 0,
    });
  });

  it("does not starve gc under a steady stream of foreground requests", async () => {
    const admission = new Admission(1000);
    let stop = false;
    let peak = 0;
    let foregroundCompleted = 0;
    let gcGrantedAt = -1;

    const record = () => {
      if (admission.used > peak) peak = admission.used;
    };

    const worker = async () => {
      while (!stop) {
        const rel = await admission.enter(400, 500);

        if (!rel) continue;

        record();
        await pause(10);
        foregroundCompleted++;
        rel();
      }
    };

    const workers = Array.from({ length: 4 }, () => worker());

    await pause(25);
    const relGc = await admission.enter(700, 1000);

    assert.ok(relGc !== null, "gc must be admitted despite continuous foreground traffic");
    record();
    gcGrantedAt = foregroundCompleted;
    await pause(15);
    relGc();

    stop = true;
    await Promise.all(workers);

    assert.ok(peak <= 1000, `peak ${peak} exceeded budget 1000`);
    assert.ok(gcGrantedAt > 0 && foregroundCompleted >= gcGrantedAt);
    assert.equal(admission.used, 0);
  });
});

describe("store admission across shared repositories", () => {
  it("refuses file writes, clone operations, and defers gc when budget is full; no budget preserves lock ordering", async () => {
    const budget = worstCase("push", TEST_LIMITS) + worstCase("gc", TEST_LIMITS);
    const admission = new Admission(budget, { requestWaitMs: 25, cloneWaitMs: 25, gcWaitMs: 25 });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });
    const { commit } = await repo.commit({ expect: "any", changes: { a: "1" }, message: "init" });
    const held = await admission.enter(budget, 100);

    assert.ok(held);

    await assert.rejects(repo.commit({ expect: "any", changes: { b: "2" }, message: "busy" }), (e: Error) => e instanceof BusyError && e instanceof LimitError);
    await assert.rejects(repo.commit({ expect: "any", changes: { "c/d": "a file under", c: "a file" }, message: "sorted only once admitted" }), BusyError);
    await assert.rejects(repo.updateRefs([{ name: "refs/heads/b", expect: null, to: commit }]), BusyError);
    await assert.rejects(repo.bundle(), BusyError);
    await assert.rejects(repo.unbundle((async function* () {})()), BusyError);
    await assert.rejects(repo.seal({ readOnly: false, defaultBranchOnly: true }), BusyError);
    assert.deepEqual(await repo.gc(), { deferred: "memory budget" });

    held();
    assert.equal(admission.used, 0);

    assert.ok("reachable" in (await repo.gc()));
    await repo.commit({ expect: "any", changes: { b: "2" }, message: "ok" });
    assert.equal(admission.used, 0);

    const open = new Repository(memorySql());

    await open.init({ defaultBranch: "main" });
    assert.equal(open.admission, undefined);
    const seeded = await open.commit({ expect: "any", changes: { x: "1" }, message: "open" });
    const activeStream = await open.send([seeded.commit], [], { ofs: true, thin: false });

    const commitBeforeGc = open.commit({ expect: "any", changes: { y: "2" }, message: "before gc" });
    const gcAfterCommit = open.gc();

    const committed = await Promise.race([
      commitBeforeGc.then(() => "committed"),
      pause(200).then(() => "blocked behind gc"),
    ]);

    assert.equal(committed, "committed", "without admission, commit must not wait an extra tick behind gc");
    await activeStream.chunks.return(undefined);
    assert.ok("reachable" in (await gcAfterCommit));
  });
  it("queues unbudgeted send and bundle before a gc started immediately after them", async () => {
    const repo = new Repository(memorySql());

    await repo.init({ defaultBranch: "main" });
    const { commit } = await repo.commit({ expect: "any", changes: { a: "1" }, message: "seed" });
    const send = async () => (await repo.send([commit], [], { ofs: true, thin: false })).chunks;

    for (const open of [send, () => repo.bundle()]) {
      const active = await send();
      const next = open();
      const gc = repo.gc();

      try {
        const stream = await Promise.race([next, pause(500).then(() => null)]);

        assert.ok(stream, "the stream must get a lock share while gc is still waiting");
      } finally {
        await active.return(undefined);
        await (await next).return(undefined);
        await gc;
      }
    }
  });
});
