import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Admission, Repository, type GcOutcome } from "grove-store";
import { memorySql } from "grove-store/testing";
import { appActor } from "../src/app.js";
import { repoActor } from "../src/repo.js";
import { GC_SOON_MS, type UpkeepCtx, gcIfNeeded, runGc } from "../src/upkeep.js";

function upkeep(state: UpkeepCtx["state"] = { gcAt: 0 }) {
  const alarms = new Map<string, { ms: number; action: string }>();
  let next = 0;

  const context: UpkeepCtx = {
    state,
    schedule: {
      after: async (ms: number, action: string) => {
        const id = String(++next);

        alarms.set(id, { ms, action });

        return id;
      },
      list: async () => [...alarms].map(([id, { action }]) => ({ id, action })),
      cancel: async (id: string) => alarms.delete(id),
    },
    broadcast: () => {},
  };

  return { context, alarms };
}

async function repoNeedingGc(repo = new Repository(memorySql())) {
  await repo.init({ defaultBranch: "main" });
  const { commit: tip } = await repo.commit({ changes: { a: "a" }, message: "m" });
  const { commit: gone } = await repo.commit({ branch: "gone", changes: { b: "b" }, message: "gone" });

  await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

  return { repo, tip };
}

function assertCollected(outcome: GcOutcome) {
  assert.ok("ms" in outcome, JSON.stringify(outcome));

  const { ms, ...counts } = outcome;

  assert.ok(Number.isSafeInteger(ms) && ms >= 0);
  assert.deepEqual(counts, { reachable: 3, deleted: 3 });
}

for (const schedulerFails of [false, true]) {
  const title = schedulerFails
    ? "both actors preserve a refused commit when scheduling collection also fails"
    : "both actors schedule collection when a file commit leaves objects in quarantine";

  it(title, async () => {
    const admission = new Admission(2 ** 30);
    const repoActions = repoActor(admission).config.actions;
    const appActions = appActor(admission).config.actions;

    assert.ok(repoActions && appActions);

    const repoCommit = repoActions.commit;
    const appCommit = appActions.commit;

    for (const commit of [repoCommit, appCommit]) {
      const db = memorySql();
      const repo = new Repository(db);
      const { context, alarms } = upkeep();

      const schedule = schedulerFails
        ? { ...context.schedule, after: () => Promise.reject(new Error("scheduler unavailable")) }
        : context.schedule;

      const ctx = { ...context, schedule, key: ["test"], db, vars: { repo, pauseArmed: false } };

      await repo.init({ defaultBranch: "main" });

      const input = { changes: { ".gitmodules": '[submodule "../../x"]\npath = x\nurl = https://x/y\n' }, bytes: {}, message: "refused" };

      // SAFETY: the fake supplies every context field either commit action reads.
      const fake = ctx as typeof ctx & Parameters<typeof repoCommit>[0] & Parameters<typeof appCommit>[0];

      await assert.rejects(commit(fake, input), /commit refused/);
      assert.equal(await repo.needsGc(), true);
      assert.deepEqual([...alarms.values()].map(({ action }) => action), schedulerFails ? [] : ["gc"]);
    }
  });
}

it("replaces the delayed GC alarm when the actor wakes and needs GC sooner", async () => {
  const { repo } = await repoNeedingGc();
  const { context, alarms } = upkeep();

  await gcIfNeeded(context, repo, 600_000);
  await gcIfNeeded({ ...context, state: { ...context.state } }, repo, GC_SOON_MS);
  assert.deepEqual([...alarms], [["2", { ms: GC_SOON_MS, action: "gc" }]]);
});

it("keeps the existing GC alarm when scheduling a sooner replacement fails", async () => {
  const { repo } = await repoNeedingGc();
  const { context, alarms } = upkeep();

  await gcIfNeeded(context, repo, 600_000);

  const scheduledAt = context.state.gcAt;

  const failingContext: UpkeepCtx = {
    ...context,
    schedule: {
      ...context.schedule,
      after: () => Promise.reject(new Error("scheduler unavailable")),
    },
  };

  await assert.rejects(gcIfNeeded(failingContext, repo, GC_SOON_MS), /scheduler unavailable/);
  assert.equal(context.state.gcAt, scheduledAt);
  assert.deepEqual([...alarms], [["1", { ms: 600_000, action: "gc" }]]);
});

it("Rivet's brief retries hold reads for at most one second during a ten-minute fetch", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { repo, tip } = await repoNeedingGc(new Repository(memorySql(), { streamIdleMs: 600_001 }));
  const { context, alarms } = upkeep();
  const { chunks } = await repo.send([tip], [], { ofs: true, thin: false });

  for (let attempt = 0; attempt < 10; attempt++) {
    const start = Date.now();

    alarms.clear();
    const collecting = runGc(context, repo);
    let read: { text: string | null; waited: number } | undefined;

    const reading = repo.read("main", "a").then((file) => {
      read = { text: file === null ? null : Buffer.from(file).toString(), waited: Date.now() - start };
    });

    t.mock.timers.tick(1_000);
    await nextTurn();
    assert.deepEqual(read, { text: "a", waited: 1_000 });
    assert.deepEqual(await collecting, { deferred: "requests under way" });
    await reading;
    assert.deepEqual([...alarms.values()], [{ ms: 60_000, action: "gc" }]);
    t.mock.timers.tick(attempt === 9 ? 50_000 : 60_000);
  }

  assert.equal(Date.now(), 600_000);
  await chunks.return(undefined);
  t.mock.timers.tick(10_000);
  alarms.clear();
  assertCollected(await runGc(context, repo));
  assert.equal(await repo.needsGc(), false);
});

async function gcOnWake(t: TestContext, sql: ReturnType<typeof memorySql>, tip: string, wake: ReturnType<typeof upkeep>) {
  const repo = new Repository(sql);
  const { context, alarms } = wake;

  context.state = structuredClone(context.state);
  await gcIfNeeded(context, repo, GC_SOON_MS);
  assert.deepEqual([...alarms.values()], [{ ms: 1_000, action: "gc" }]);
  const { chunks } = await repo.send([tip], [], { ofs: true, thin: false });

  t.mock.timers.tick(1_000);
  alarms.clear();
  const collecting = runGc(context, repo);

  t.mock.timers.tick(1_000);
  await nextTurn();
  t.mock.timers.tick(3_000);
  await chunks.return(undefined);

  return collecting;
}

it("gc gets the full wait after 60 deferrals across wakes 45 seconds apart", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const sql = memorySql();
  const { repo, tip } = await repoNeedingGc(new Repository(sql));
  const wake = upkeep();

  for (let i = 0; i < 60; i++) {
    assert.deepEqual(await gcOnWake(t, sql, tip, wake), { deferred: "requests under way" });
    assert.deepEqual([...wake.alarms.values()], [{ ms: 60_000, action: "gc" }]);
    t.mock.timers.tick(40_000);
  }

  assertCollected(await gcOnWake(t, sql, tip, wake));
  assert.equal(Date.now(), 45 * 60_000 + 5_000);
  assert.deepEqual([...wake.alarms], []);
  assert.equal(await repo.needsGc(), false);
});

it("a successful gc resets Rivet's deferral count", async () => {
  const { repo } = await repoNeedingGc();
  const { context } = upkeep({ gcAt: 1, gcDeferrals: 60 });

  await runGc(context, repo);
  assert.deepEqual(context.state, { gcAt: 0, gcDeferrals: 0 });
});

it("a collection error preserves Rivet's deferral count for the next deferral", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const repo = new Repository(memorySql());
  const { context } = upkeep({ gcAt: 1, gcDeferrals: 59 });
  const error = new Error("disk I/O error");
  const gc = t.mock.method(repo, "gc", async () => { throw error; });

  await assert.rejects(runGc(context, repo), error);
  assert.deepEqual(context.state, { gcAt: 0, gcDeferrals: 59 });

  gc.mock.mockImplementation(async () => ({ deferred: "requests under way" }));
  assert.deepEqual(await runGc(context, repo), { deferred: "requests under way" });
  assert.deepEqual(context.state, { gcAt: 60_000, gcDeferrals: 60 });
});

it("an older actor without a deferral count starts with the brief wait", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const repo = new Repository(memorySql());
  const { context } = upkeep({ gcAt: 1 });
  const gc = t.mock.method(repo, "gc", async () => ({ deferred: "requests under way" }));

  assert.deepEqual(await runGc(context, repo), { deferred: "requests under way" });
  assert.deepEqual(gc.mock.calls.map((call) => call.arguments), [[1_000]]);
  assert.deepEqual(context.state, { gcAt: 60_000, gcDeferrals: 1 });
});
