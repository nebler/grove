import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { LIMITS, toArtifactsError } from "grove-artifacts";
import { Admission, BusyError, Repository, type Row, type Sql, type SqlValue, minBudget, worstCase } from "grove-store";
import { RivetError } from "rivetkit";
import { ConfigError, DEFAULT_REQUEST_MEMORY_MIB, createAdmission, requestMemoryBytes } from "../src/admission.js";
import { rivetHost, sealRepo } from "../src/namespace.js";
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
    state: { gcAt: 0 },
    schedule: {
      after: () => Promise.resolve("a1"),
      cancel: () => Promise.resolve(true),
      list: () => Promise.resolve([]),
    },
    broadcast: () => {},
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
        checkToken: () => Promise.resolve(null),
        pushed: () => Promise.resolve(),
      }),
    },
  };
}

async function seedRepo(sql: Sql, content: string): Promise<string> {
  const repo = new Repository(sql, { limits: LIMITS });

  await repo.init({ defaultBranch: "main" });
  const { commit } = await repo.commit({ changes: { "file.txt": content }, message: "seed" });

  return commit;
}

async function emptyRepo(sql: Sql): Promise<void> {
  await new Repository(sql, { limits: LIMITS }).init({ defaultBranch: "main" });
}

describe("rivet process admission", () => {
  it("parses GROVE_REQUEST_MEMORY_MIB with a default for an 8 GB host and refuses values below the largest request", () => {
    const minMiB = Math.ceil(minBudget(LIMITS) / 2 ** 20);

    assert.equal(DEFAULT_REQUEST_MEMORY_MIB, 3072);
    assert.equal(minMiB, 1072);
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

  it("does not fail on import with a bad setting, and fails server start with one clear line", () => {
    const imported = spawnSync(
      "npx",
      ["tsx", "-e", 'import("./packages/rivet/src/registry.ts").then(() => console.log("ok"))'],
      { cwd: ROOT, env: { ...process.env, GROVE_REQUEST_MEMORY_MIB: "bogus" }, encoding: "utf8" },
    );

    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout.trim(), "ok");

    for (const bad of ["bogus", "500", "1e308"]) {
      const started = spawnSync(
        "npx",
        ["tsx", SERVER],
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

  it("rejects delayed or replayed clone permits instead of bypassing admission", async () => {
    const fetchCost = worstCase("fetch", LIMITS);
    const admission = new Admission(minBudget(LIMITS), { cloneWaitMs: 50 });
    const handle = repoRequestHandler(admission);
    const srcSql = memorySql();

    await seedRepo(srcSql, "secret\n");
    const srcCtx = makeRepoCtx("src", srcSql);
    const dstSql = memorySql();

    await emptyRepo(dstSql);
    const dstCtx = makeRepoCtx("dst", dstSql);

    // 1. Capture outgoing headers from a clone whose source fetch fails, then deliver a delayed /bundle.
    let captured: Headers | null = null;

    const interceptFail = makeClient((_key, _path, init) => {
      captured = new Headers(init?.headers);

      return Promise.reject(new Error("transport dropped"));
    });

    await assert.rejects(handle(dstCtx, new Request("http://actor/clone?from=src"), interceptFail), /transport dropped/);
    assert.equal(admission.used, 0);
    assert.ok(captured !== null);

    // While budget is full, the delayed /bundle with the captured permit must be refused (503).
    const held = await admission.enter(admission.budget, 100);

    assert.ok(held);

    const delayedFull = await handle(srcCtx, new Request("http://actor/bundle", { headers: captured }), interceptFail);

    assert.equal(delayedFull.status, 503);
    held();
    assert.equal(admission.used, 0);

    // With room available, the delayed /bundle must reserve fetchCost for itself instead of running at used === 0.
    const delayedOpen = await handle(srcCtx, new Request("http://actor/bundle", { headers: captured }), interceptFail);

    assert.equal(delayedOpen.status, 200);
    assert.equal(admission.used, fetchCost);
    await delayedOpen.body?.cancel();
    assert.equal(admission.used, 0);

    // 2. A permit already consumed by a succeeding same-process clone cannot be replayed.
    let usedHeaders: Headers | null = null;

    const interceptPass = makeClient((_key, path, init) => {
      usedHeaders = new Headers(init?.headers);

      return handle(srcCtx, new Request(`http://actor${path}`, init), interceptPass);
    });

    const okRes = await handle(dstCtx, new Request("http://actor/clone?from=src"), interceptPass);

    assert.equal(okRes.status, 204);
    assert.equal(admission.used, 0);
    assert.ok(usedHeaders !== null);

    const replayed = await handle(srcCtx, new Request("http://actor/bundle", { headers: usedHeaders }), interceptPass);

    assert.equal(replayed.status, 200);
    assert.equal(admission.used, fetchCost);
    await replayed.body?.cancel();
    assert.equal(admission.used, 0);
  });

  it("allows two separate processes at the minimum budget to clone from each other concurrently without deadlocking or holding unused fetch shares", async () => {
    const budget = minBudget(LIMITS);
    const pushCost = worstCase("push", LIMITS);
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

    // Barrier guarantees both clones hold their reservations before either calls the other process's /bundle.
    let arrived = 0;
    const bothInFlight = Promise.withResolvers<void>();

    const waitBoth = async () => {
      arrived++;

      if (arrived === 2) bothInFlight.resolve();

      await bothInFlight.promise;
    };

    const clientA = makeClient(async (_key, path, init) => {
      await waitBoth();

      return handleB(srcBCtx, new Request(`http://actor${path}`, init), clientB);
    });

    const clientB = makeClient(async (_key, path, init) => {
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

    // Single cross-process clone: once the remote /bundle answers, target holds only pushCost (not fetch + push).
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
    assert.equal(usedOnADuringRemoteUnbundle, pushCost, "target must release its unused fetch share once the remote /bundle answers");
    assert.equal(admissionA.used, 0);
    assert.equal(admissionB.used, 0);
  });
});
