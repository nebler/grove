import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { LIMITS, toArtifactsError } from "grove-artifacts";
import { Admission, BusyError, Repository, type Row, type Sql, type SqlValue, minBudget, worstCase } from "grove-store";
import { RivetError } from "rivetkit";
import { DEFAULT_REQUEST_MEMORY_MIB, createAdmission, requestMemoryBytes } from "../src/admission.js";
import { rivetHost, sealRepo } from "../src/namespace.js";
import { ConfigError, limitsFrom, testLimitsLine } from "../src/limits.js";
import { createRegistry } from "../src/registry.js";
import { type RepoCtx, type RepoRequestClient, repoRequestHandler } from "../src/repo.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SERVER = fileURLToPath(new URL("../src/server.ts", import.meta.url));

function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  let queue: Promise<void> = Promise.resolve();

  const run = <R extends Row>(query: string, params: SqlValue[]) => {
    // SAFETY: callers specify their SQL row shape; node:sqlite returns matching primitive values.
    return db.prepare(query).all(...params) as R[];
  };

  const tx: Sql = {
    execute: async <R extends Row = Row>(query: string, ...params: SqlValue[]) => run<R>(query, params),
    transaction: (fn) => fn(tx),
  };

  const queued = <T>(step: () => Promise<T>): Promise<T> => {
    const done = queue.then(step);

    queue = done.then(() => undefined, () => undefined);

    return done;
  };

  return {
    execute: <R extends Row = Row>(query: string, ...params: SqlValue[]) => queued(async () => run<R>(query, params)),
    transaction: (fn) => queued(async () => {
      db.exec("BEGIN");

      try {
        const result = await fn(tx);

        db.exec("COMMIT");

        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }),
  };
}

function makeRepoCtx(id: string, sql: Sql): RepoCtx {
  return {
    db: sql,
    vars: { repo: null, pauseArmed: false },
    key: ["ns", id],
    state: { gcAt: 0, gcDeferrals: 0 },
    schedule: {
      after: () => Promise.resolve("a1"),
      cancel: () => Promise.resolve(true),
      list: () => Promise.resolve([]),
    },
    broadcast: () => {},
    waitUntil: () => {},
  };
}

function makeClient(fetchRepo: (key: string[], path: string, init?: RequestInit) => Promise<Response>): RepoRequestClient {
  return {
    repo: {
      get: (key) => ({
        fetch: (path, init) => fetchRepo(key, path, init),
      }),
    },
    namespace: {
      get: () => ({
        pushed: () => Promise.resolve(),
      }),
    },
  };
}

async function seedRepo(sql: Sql, content: string): Promise<string> {
  const repo = new Repository(sql, { limits: LIMITS });

  await repo.init({ defaultBranch: "main" });
  const { commit } = await repo.commit({ expect: "any", changes: { "file.txt": content }, message: "seed" });

  return commit;
}

async function emptyRepo(sql: Sql): Promise<void> {
  await new Repository(sql, { limits: LIMITS }).init({ defaultBranch: "main" });
}

it("a Git push keeps its error when scheduling collection also fails", async (t) => {
  const sql = memorySql();
  const repo = new Repository(sql);
  const ctx = makeRepoCtx("repo", sql);
  const handle = repoRequestHandler(new Admission(2 ** 30));
  const failure = new Error("could not read repository settings");

  const request = new Request("http://localhost/git-receive-pack", {
    method: "POST", headers: { "x-grove-access": "write" },
  });

  const client = makeClient(() => Promise.reject(new Error("unexpected clone")));

  ctx.vars.repo = repo;
  ctx.schedule.after = async () => { throw new Error("scheduler unavailable"); };

  t.mock.method(repo, "settings", async () => { throw failure; });
  t.mock.method(repo, "needsGc", async () => true);

  await assert.rejects(handle(ctx, request, client), failure);
});

it("a Git push is answered before the namespace has recorded when it happened, and the actor is kept awake until it has", async () => {
  const sql = memorySql();
  const ctx = makeRepoCtx("repo", sql);
  const tip = await seedRepo(sql, "seed");
  const recorded = Promise.withResolvers<void>();
  const kept: Promise<unknown>[] = [];
  const client = makeClient(() => Promise.reject(new Error("unexpected clone")));
  const command = `${"0".repeat(40)} ${tip} refs/heads/other\0report-status\n`;

  client.namespace.get = () => ({ pushed: () => recorded.promise });
  ctx.waitUntil = (promise) => void kept.push(promise);

  const response = await repoRequestHandler(new Admission(2 ** 30))(ctx, new Request("http://localhost/git-receive-pack", {
    method: "POST", headers: { "x-grove-access": "write" }, body: `${(command.length + 4).toString(16).padStart(4, "0")}${command}0000`,
  }), client);

  const pending = await Promise.race([...kept.map((k) => k.then(() => "recorded")), Promise.resolve("not yet recorded")]);

  recorded.resolve();

  assert.deepEqual(
    [await response.text(), kept.length, pending, await kept[0]?.then(() => "recorded")],
    ["000eunpack ok\n0018ok refs/heads/other\n0000", 1, "not yet recorded", "recorded"],
  );
});

it("a git request has the access its x-grove-access header names: none without one or with an unknown one, no push with read", async () => {
  const sql = memorySql();
  const handle = repoRequestHandler(new Admission(2 ** 30));
  const client = makeClient(() => Promise.reject(new Error("unexpected clone")));

  await seedRepo(sql, "seed");

  const statusOf = async (service: string, headers: Record<string, string>) =>
    (await handle(makeRepoCtx("repo", sql), new Request(`http://localhost/info/refs?service=${service}`, { headers }), client)).status;

  assert.deepEqual([
    await statusOf("git-upload-pack", {}),
    await statusOf("git-upload-pack", { "x-grove-authorization": "Bearer token" }),
    await statusOf("git-upload-pack", { "x-grove-access": "all" }),
    await statusOf("git-upload-pack", { "x-grove-access": "read" }),
    await statusOf("git-receive-pack", { "x-grove-access": "read" }),
    await statusOf("git-receive-pack", { "x-grove-access": "write" }),
  ], [401, 401, 401, 200, 403, 200]);
});

describe("rivet process admission", () => {
  it("parses GROVE_REQUEST_MEMORY_MIB with a default for an 8 GB host and refuses values below the largest request", () => {
    const minMiB = Math.ceil(minBudget(LIMITS) / 2 ** 20);

    assert.equal(DEFAULT_REQUEST_MEMORY_MIB, 3072);
    assert.equal(minMiB, 824);
    assert.equal(requestMemoryBytes(undefined), 3072 * 2 ** 20);
    assert.equal(requestMemoryBytes("   "), 3072 * 2 ** 20);
    assert.equal(requestMemoryBytes(String(minMiB)), minMiB * 2 ** 20);
    assert.equal(requestMemoryBytes("2048"), 2048 * 2 ** 20);

    for (const bad of ["0", "-512", "abc", "Infinity", "NaN", "1e308", "512", String(minMiB - 1)]) {
      assert.throws(() => requestMemoryBytes(bad), ConfigError, bad);
    }

    assert.equal(createAdmission("2048").budget, 2048 * 2 ** 20);
    assert.ok(createRegistry("2048"));
  });

  it("holds the app actor's limits too: with the repo actor's limits lowered until its minimum is 754 MiB, a budget under the app actor's 758 MiB is refused", () => {
    const lowered = limitsFrom({ GROVE_TEST_MAX_PUSH_BYTES: "1", GROVE_TEST_MAX_OBJECTS: "1" });

    assert.equal(Math.ceil(minBudget(lowered) / 2 ** 20), 754);
    assert.throws(() => requestMemoryBytes("757", lowered), new ConfigError('GROVE_REQUEST_MEMORY_MIB must be at least 758 MiB (clone plus incoming bundle), got "757"'));
    assert.equal(requestMemoryBytes("758", lowered), 758 * 2 ** 20);
  });

  it("does not fail on import with a bad setting, and fails server start with one clear line", () => {
    const imported = spawnSync(
      process.execPath,
      ["--import", "tsx", "-e", 'import("./packages/rivet/src/registry.ts").then(() => console.log("ok"))'],
      { cwd: ROOT, env: { ...process.env, GROVE_REQUEST_MEMORY_MIB: "bogus" }, encoding: "utf8" },
    );

    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout.trim(), "ok");

    for (const bad of ["bogus", "500", "1e308"]) {
      const started = spawnSync(
        process.execPath,
        ["--import", "tsx", SERVER],
        { cwd: ROOT, env: { ...process.env, GROVE_REQUEST_MEMORY_MIB: bad }, encoding: "utf8" },
      );

      assert.equal(started.status, 1, bad);
      assert.match(started.stderr, /GROVE_REQUEST_MEMORY_MIB/, bad);
      assert.ok(!started.stderr.includes("at requestMemoryBytes"), `expected one clear line without stack trace: ${started.stderr}`);
    }
  });

  it("translates a busy seal RivetError back into BusyError and fails a busy clone once without retrying", async () => {
    const busyRpc = new RivetError("user", "UPSTREAM_UNAVAILABLE", "server busy, try again");

    await assert.rejects(
      sealRepo({ seal: () => Promise.reject(busyRpc) }, { readOnly: false, defaultBranchOnly: true }),
      (e: Error) => e instanceof BusyError && toArtifactsError(e).code === "UPSTREAM_UNAVAILABLE",
    );

    let cloneCalls = 0;

    const host = rivetHost(
      {
        get: () => ({
          resolve: () => Promise.resolve("src-id"),
          seal: () => Promise.reject(busyRpc),
          fetch: () => {
            cloneCalls++;

            return Promise.resolve(new Response("server busy, try again", { status: 503 }));
          },
          info: () => Promise.resolve({}),
          destroy: () => Promise.resolve(true),
        }),
        getOrCreate: () => ({
          resolve: () => Promise.resolve("id"),
          seal: () => Promise.resolve(),
          fetch: () => Promise.resolve(new Response(null, { status: 204 })),
          info: () => Promise.resolve({}),
          destroy: () => Promise.resolve(true),
        }),
        fork: () => Promise.resolve({}),
      },
      "ns",
    );

    await assert.rejects(
      host.fork("src", "dst", { readOnly: false, defaultBranchOnly: true }),
      (e: Error) => e instanceof BusyError && toArtifactsError(e).code === "UPSTREAM_UNAVAILABLE",
    );

    await assert.rejects(
      host.clone("src", "dst", { readOnly: false, defaultBranchOnly: false }),
      (e: Error) => e instanceof BusyError && toArtifactsError(e).code === "UPSTREAM_UNAVAILABLE",
    );
    assert.equal(cloneCalls, 1);
  });
});

describe("repo actor request handler clone admission", () => {
  it("admits 11 concurrent same-process clones under 3 GiB without starving and releases all reservations", async () => {
    const budget = 3072 * 2 ** 20;
    const admission = new Admission(budget, { cloneWaitMs: 5000 });
    const handle = repoRequestHandler(admission);
    const srcSql = memorySql();
    const head = await seedRepo(srcSql, "hello clone\n");
    const srcCtx = makeRepoCtx("src", srcSql);

    const targets = await Promise.all(
      Array.from({ length: 11 }, async (_, i) => {
        const sql = memorySql();

        await emptyRepo(sql);

        return makeRepoCtx(`dst-${i}`, sql);
      }),
    );

    let peak = 0;

    const client = makeClient((key, path, init) => {
      peak = Math.max(peak, admission.used);
      assert.deepEqual(key, ["ns", "src"]);

      return handle(srcCtx, new Request(`http://actor${path}`, init), client);
    });

    const responses = await Promise.all(
      targets.map((dst) => handle(dst, new Request("http://actor/clone?from=src"), client)),
    );

    for (const res of responses) assert.equal(res.status, 204);

    assert.ok(peak > 0 && peak <= budget, `peak ${peak} exceeded budget ${budget}`);
    assert.equal(admission.used, 0);

    for (const dst of targets) {
      assert.equal(await new Repository(dst.db, { limits: LIMITS }).resolve("main"), head);
    }
  });

  it("propagates 503 from source /bundle and releases reservations when the source fetch throws", async () => {
    const admission = new Admission(minBudget(LIMITS), { cloneWaitMs: 200 });
    const handle = repoRequestHandler(admission);
    const dstSql = memorySql();

    await emptyRepo(dstSql);
    const dstCtx = makeRepoCtx("dst", dstSql);

    const busyClient = makeClient(() => Promise.resolve(new Response("server busy, try again", { status: 503 })));
    const busyRes = await handle(dstCtx, new Request("http://actor/clone?from=src"), busyClient);

    assert.equal(busyRes.status, 503);
    assert.equal(admission.used, 0);

    const failClient = makeClient(() => Promise.reject(new Error("source unreachable")));

    await assert.rejects(handle(dstCtx, new Request("http://actor/clone?from=src"), failClient), /source unreachable/);
    assert.equal(admission.used, 0);
  });

  for (const remote of [false, true]) {
    it(`returns 503 when ordinary traffic fills the ${remote ? "remote" : "local"} source bundle's budget`, async () => {
      const pushCost = worstCase("unbundle", LIMITS);
      const budget = minBudget(LIMITS);
      const target = new Admission(budget, { cloneWaitMs: 50 });
      const source = remote ? new Admission(budget, { cloneWaitMs: 50 }) : target;
      const handleTarget = repoRequestHandler(target);
      const handleSource = remote ? repoRequestHandler(source) : handleTarget;
      const srcSql = memorySql();
      const dstSql = memorySql();

      await seedRepo(srcSql, "hello clone\n");
      await emptyRepo(dstSql);

      const src = makeRepoCtx("src", srcSql);
      const dst = makeRepoCtx("dst", dstSql);
      const busyBytes = remote ? budget : budget - pushCost;
      const held = await source.enter(busyBytes);

      assert.ok(held);

      let calls = 0;

      const client = makeClient((_key, path, init) => {
        calls++;

        return handleSource(src, new Request(`http://actor${path}`, init), client);
      });

      try {
        const response = await handleTarget(dst, new Request("http://actor/clone?from=src"), client);

        assert.equal(response.status, 503);
        assert.equal(calls, 1, "the target's push fits and the source independently refuses the bundle");
        assert.equal(source.used, busyBytes);
        assert.equal(await new Repository(dstSql, { limits: LIMITS }).resolve("main"), null);
      } finally {
        held();
      }

      assert.equal(source.used, 0);
      assert.equal(target.used, 0);
    });
  }

  it("allows two separate processes at the minimum budget to clone from each other concurrently with a push share at each target", { timeout: 3000 }, async () => {
    const budget = minBudget(LIMITS);
    const pushCost = worstCase("unbundle", LIMITS);
    const admissionA = new Admission(budget, { cloneWaitMs: 1000 });
    const admissionB = new Admission(budget, { cloneWaitMs: 1000 });
    const handleA = repoRequestHandler(admissionA);
    const handleB = repoRequestHandler(admissionB);

    const srcASql = memorySql();
    const srcBSql = memorySql();
    const headA = await seedRepo(srcASql, "from-A\n");
    const headB = await seedRepo(srcBSql, "from-B\n");
    const dstASql = memorySql();
    const dstBSql = memorySql();

    await emptyRepo(dstASql);
    await emptyRepo(dstBSql);

    const srcACtx = makeRepoCtx("src-a", srcASql);
    const srcBCtx = makeRepoCtx("src-b", srcBSql);
    const dstACtx = makeRepoCtx("dst-a", dstASql);
    const dstBCtx = makeRepoCtx("dst-b", dstBSql);

    let arrived = 0;
    const bothInFlight = Promise.withResolvers<void>();

    const waitBoth = async () => {
      arrived++;

      if (arrived === 2) bothInFlight.resolve();

      await bothInFlight.promise;
    };

    const clientA = makeClient(async (_key, path, init) => {
      assert.equal(admissionA.used, pushCost);
      await waitBoth();

      return handleB(srcBCtx, new Request(`http://actor${path}`, init), clientB);
    });

    const clientB = makeClient(async (_key, path, init) => {
      assert.equal(admissionB.used, pushCost);
      await waitBoth();

      return handleA(srcACtx, new Request(`http://actor${path}`, init), clientA);
    });

    const [resA, resB] = await Promise.all([
      handleA(dstACtx, new Request("http://actor/clone?from=src-b"), clientA),
      handleB(dstBCtx, new Request("http://actor/clone?from=src-a"), clientB),
    ]);

    assert.equal(resA.status, 204);
    assert.equal(resB.status, 204);
    assert.equal(await new Repository(dstASql, { limits: LIMITS }).resolve("main"), headB);
    assert.equal(await new Repository(dstBSql, { limits: LIMITS }).resolve("main"), headA);
    assert.equal(admissionA.used, 0);
    assert.equal(admissionB.used, 0);

    const dstA2Sql = memorySql();

    await emptyRepo(dstA2Sql);
    const dstA2Ctx = makeRepoCtx("dst-a2", dstA2Sql);
    let usedOnADuringRemoteUnbundle = -1;

    const observeClientA = makeClient(async (_key, path, init) => {
      const res = await handleB(srcBCtx, new Request(`http://actor${path}`, init), clientB);

      if (!res.body) return res;

      const reader = res.body.getReader();

      return new Response(
        new ReadableStream<Uint8Array>(
          {
            async pull(ctl) {
              if (usedOnADuringRemoteUnbundle < 0) usedOnADuringRemoteUnbundle = admissionA.used;

              const chunk = await reader.read();

              if (chunk.done) ctl.close();
              else ctl.enqueue(chunk.value);
            },
            cancel() {
              return reader.cancel();
            },
          },
          { highWaterMark: 0 },
        ),
        { status: res.status, headers: res.headers },
      );
    });

    const resA2 = await handleA(dstA2Ctx, new Request("http://actor/clone?from=src-b"), observeClientA);

    assert.equal(resA2.status, 204);
    assert.equal(usedOnADuringRemoteUnbundle, pushCost);
    assert.equal(admissionA.used, 0);
    assert.equal(admissionB.used, 0);
  });
});

describe("test-only limits read at start", () => {
  const CLOUDFLARE = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
  const RAISED = { GROVE_TEST_MAX_PUSH_BYTES: "134217728", GROVE_TEST_MAX_OBJECTS: "250000", GROVE_TEST_MAX_INFLATED_BYTES: "8589934592" };

  it("are Cloudflare's unless a GROVE_TEST_MAX_* variable is set, a blank one counting as unset, and the start line names each one set", () => {
    assert.deepEqual(limitsFrom({}), CLOUDFLARE);
    assert.deepEqual(limitsFrom({ GROVE_TEST_MAX_OBJECTS: " " }), CLOUDFLARE);
    assert.equal(testLimitsLine({ GROVE_TEST_MAX_OBJECTS: " " }), null);
    assert.deepEqual(limitsFrom(RAISED), { ...CLOUDFLARE, maxPushBytes: 128 << 20, maxObjects: 250_000, maxPushInflatedBytes: 8 * 2 ** 30 });
    assert.deepEqual(limitsFrom({ GROVE_TEST_MAX_OBJECTS: "10" }), { ...CLOUDFLARE, maxObjects: 10 });
    assert.equal(
      testLimitsLine(RAISED),
      "grove: test limits in effect: GROVE_TEST_MAX_PUSH_BYTES=134217728 GROVE_TEST_MAX_OBJECTS=250000 GROVE_TEST_MAX_INFLATED_BYTES=8589934592",
    );
    assert.equal(testLimitsLine({ GROVE_TEST_MAX_OBJECTS: "50000" }), "grove: test limits in effect: GROVE_TEST_MAX_OBJECTS=50000");

    for (const bad of ["0", "-1", "1.5", "64MiB", "Infinity", "1e308", "1e3", "0x10", "99999999999999999"]) {
      assert.throws(() => limitsFrom({ GROVE_TEST_MAX_OBJECTS: bad }), ConfigError, bad);
    }
  });

  it("reserve what Cloudflare's limits reserve unless set, and more for workerd's: a push 225,952,384 bytes or 253,152,384", () => {
    const reserved = (env: NodeJS.ProcessEnv) => (["push", "unbundle", "clone"] as const).map((k) => worstCase(k, limitsFrom(env)));

    assert.deepEqual(reserved({}), [225_952_384, 293_061_248, 578_273_920]);
    assert.deepEqual(reserved(RAISED), [253_152_384, 521_587_840, 806_800_512]);
  });

  it("reach the repository a request opens", async () => {
    const sql = memorySql();
    const ctx = makeRepoCtx("repo", sql);
    const client = makeClient(() => Promise.reject(new Error("unexpected clone")));
    const limits = limitsFrom(RAISED);

    await seedRepo(sql, "seed");

    const response = await repoRequestHandler(new Admission(2 ** 32), limits)(ctx, new Request("http://localhost/info/refs?service=git-upload-pack", {
      headers: { "x-grove-access": "read" },
    }), client);

    assert.equal(response.status, 200);
    assert.deepEqual(ctx.vars.repo?.limits, limits);
  });

  it("fail server start with one clear line when one is not a positive whole number", () => {
    const started = spawnSync(process.execPath, ["--import", "tsx", SERVER], { cwd: ROOT, env: { ...process.env, GROVE_TEST_MAX_PUSH_BYTES: "lots" }, encoding: "utf8" });

    assert.equal(started.status, 1);
    assert.equal(started.stderr.trim(), 'GROVE_TEST_MAX_PUSH_BYTES must be a positive whole number, got "lots"');
  });
});
