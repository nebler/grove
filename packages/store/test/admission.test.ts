import { BASE_BYTES, CHECK_BYTES, GC_PLAN_BYTES, GC_WALK_BYTES, NEGOTIATION_BYTES, PACK_INDEX_ENTRY_BYTES, PUSHED_BODY_BYTES, PUSH_BATCH_BYTES, PUSH_HELD_BYTES, PUSH_OBJECTS_IN_FLIGHT, RUN_BYTES, SELECT_BYTES, STEP_BYTES, WALK_BYTES } from "../src/limits.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import { gzipSync } from "node:zlib";
import { Admission, commitReservation, minBudget, worstCase } from "../src/admission.js";
import { type CommitInput, checkCommit, staged } from "../src/commit.js";
import { BusyError, LimitError } from "../src/errors.js";
import { DELIM, FLUSH, pkt } from "../src/format/requests.js";
import { type GitHttpResult, gitHttp } from "../src/git-http.js";
import { BodyTimeoutError, readBody, rejectGzipRead } from "../src/http-body.js";
import { Repository } from "../src/repository.js";
import { type Limits, unlimited } from "../src/seams.js";
import { type Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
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

const RW = { read: true, write: true };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function gate() {
  let open = () => {};

  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });

  return { wait, open };
}

function streamRequest(req: IncomingMessage, origin: string): Request {
  const headers = new Headers();

  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);

  const method = req.method ?? "GET";

  if (method !== "POST") return new Request(`${origin}${req.url ?? "/"}`, { method, headers });

  const body = new ReadableStream<Uint8Array>({
    start(ctl) {
      req.on("data", (chunk: Buffer) => ctl.enqueue(new Uint8Array(chunk)));
      req.on("end", () => ctl.close());
      req.on("error", (err) => ctl.error(err));
    },
    cancel() {
      req.destroy();
    },
  });

  // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
  return new Request(`${origin}${req.url ?? "/"}`, { method, headers, body, duplex: "half" } as RequestInit);
}

async function sendResponse(res: ServerResponse, { response }: GitHttpResult) {
  res.writeHead(response.status, Object.fromEntries(response.headers));

  if (response.body) for await (const chunk of response.body) res.write(chunk);

  res.end();
}

function pushBody(ref: string, oldOid: string, newOid: string, pack: Buffer): Buffer {
  const line = `${oldOid} ${newOid} ${ref}\0report-status\n`;

  return Buffer.concat([pkt(line), FLUSH, pack]);
}

describe("Admission", () => {
  it("computes each operation's worst case from the store's limit constants and rejects non-finite limits", () => {
    assert.equal(
      worstCase("push", PROD_LIMITS),
      PROD_LIMITS.maxRefBytes + PUSH_HELD_BYTES + PROD_LIMITS.maxObjects * PACK_INDEX_ENTRY_BYTES + BASE_BYTES + PUSH_OBJECTS_IN_FLIGHT * PROD_LIMITS.maxFileBytes
        + STEP_BYTES + PUSHED_BODY_BYTES + CHECK_BYTES + RUN_BYTES,
    );
    assert.equal(worstCase("unbundle", PROD_LIMITS), worstCase("push", PROD_LIMITS) + PROD_LIMITS.maxPushBytes);
    assert.equal(worstCase("fetch", PROD_LIMITS), NEGOTIATION_BYTES + Math.max(WALK_BYTES, SELECT_BYTES + RUN_BYTES));
    assert.equal(worstCase("gc", PROD_LIMITS), GC_WALK_BYTES + GC_PLAN_BYTES);
    assert.equal(worstCase("commit", PROD_LIMITS), PROD_LIMITS.maxPushBytes + PUSH_BATCH_BYTES + (32 << 20) + 2 * ((32 << 20) + 8192 + 2048 + 1 + 13) + CHECK_BYTES);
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
      commit: worstCase("commit", PROD_LIMITS),
      updateRefs: worstCase("updateRefs", PROD_LIMITS),
      clone: worstCase("clone", PROD_LIMITS),
      minimum: minBudget(PROD_LIMITS),
    }, {
      push: 293_061_248,
      unbundle: 360_170_112,
      fetch: 285_212_672,
      gc: 536_870_912,
      commit: 243_290_140,
      updateRefs: 68_157_440,
      clone: 645_382_784,
      minimum: 930_595_456,
    });
  });

  it("a commit reserves what it will do: 3 files 33,554,823 bytes, a commit as large as the limits allow 238,164,408, and a budget a byte short of that admits the first and refuses the second as busy", async () => {
    const small = { changes: { a: "1", b: "2", c: "3" }, message: "m" };
    const files = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`f${String(i).padStart(5, "0")}`, "x"]));
    const large = { changes: { ...files, a: Buffer.alloc(32 << 20), b: Buffer.alloc((32 << 20) - 140_003) }, message: "m" };
    const reserved = (c: CommitInput) => commitReservation(checkCommit(staged(c), PROD_LIMITS), PROD_LIMITS);

    assert.deepEqual([reserved(small), reserved(large), worstCase("commit", PROD_LIMITS)], [33_554_823, 238_164_408, 243_290_140]);

    const outcomes = [];

    for (const budget of [238_164_408, 238_164_407]) {
      const repo = new Repository(memorySql(), { limits: PROD_LIMITS, admission: new Admission(budget, { requestWaitMs: 25 }) });

      await repo.init({ defaultBranch: "main" });

      for (const c of [small, large]) outcomes.push(await repo.commit(c).then(() => "landed", (e: Error) => (e instanceof BusyError ? "busy" : e.message)));
    }

    assert.deepEqual(outcomes, ["landed", "landed", "landed", "busy"]);
  });

  it("refuses to construct a Repository with an Admission and non-finite limits", () => {
    const admission = new Admission(minBudget(PROD_LIMITS));

    assert.throws(() => new Repository(memorySql(), { admission }), /maxPushBytes/);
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
  it("never exceeds the budget across several repositories under concurrent pushes and fetches", async () => {
    const pushCost = worstCase("push", TEST_LIMITS);
    const budget = 2 * pushCost;
    const admission = new Admission(budget, { requestWaitMs: 3000 });

    let peak = 0;
    const originalEnter = admission.enter.bind(admission);

    admission.enter = async (bytes, waitMs) => {
      const release = await originalEnter(bytes, waitMs);

      if (admission.used > peak) peak = admission.used;

      return release;
    };

    const repos = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

        await repo.init({ defaultBranch: "main" });

        return repo;
      }),
    );

    const git = new Git();

    try {
      git.write("hello.txt", "world\n");
      git.commit("initial");
      const head = git.run("rev-parse", "main");
      const pack = git.pack(["main"], "--delta-base-offset");
      const rawPush = pushBody("refs/heads/main", "0".repeat(40), head, pack);

      for (const repo of repos) {
        const req = new Request("http://x/r.git/git-receive-pack", { method: "POST", body: new Uint8Array(rawPush) });
        const { push } = await gitHttp(repo, req, RW);

        assert.equal(push?.unpack, "ok");
      }

      git.write("next.txt", "update\n");
      git.commit("second");
      const second = git.run("rev-parse", "main");
      const secondPack = git.pack(["main", `^${head}`], "--delta-base-offset");
      const v2Fetch = Buffer.concat([pkt("command=fetch\n"), DELIM, pkt(`want ${head}\n`), pkt("done\n"), FLUSH]);

      const jobs: Promise<void>[] = [];

      for (const [i, repo] of repos.entries()) {
        for (let k = 0; k < 2; k++) {
          const refPush = pushBody(`refs/heads/b-${i}-${k}`, "0".repeat(40), second, secondPack);

          jobs.push(
            gitHttp(repo, new Request("http://x/r.git/git-receive-pack", { method: "POST", body: new Uint8Array(refPush) }), RW)
              .then(async (r) => {
                await r.response.arrayBuffer();
                assert.equal(r.push?.unpack, "ok");
              }),
          );
          jobs.push(
            gitHttp(
              repo,
              new Request("http://x/r.git/git-upload-pack", {
                method: "POST",
                headers: { "git-protocol": "version=2" },
                body: new Uint8Array(v2Fetch),
              }),
              RW,
            ).then(async (r) => {
              await r.response.arrayBuffer();
              assert.equal(r.response.status, 200);
            }),
          );
        }
      }

      await Promise.all(jobs);

      assert.ok(peak > 0 && peak <= budget, `peak ${peak} must stay within budget ${budget}`);
      assert.equal(admission.used, 0);
    } finally {
      git.remove();
    }
  });

  it("reserves before reading a fetch body, carries the reservation across negotiation and send, and releases negotiation-only rounds", async () => {
    const fetchCost = worstCase("fetch", TEST_LIMITS);
    const admission = new Admission(fetchCost, { requestWaitMs: 25, drainMs: 50 });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });
    const { commit } = await repo.commit({ changes: { a: "1" }, message: "init" });

    let usedDuringHave: number[] = [];
    const originalHave = repo.have.bind(repo);

    repo.have = async (oids, meter) => {
      usedDuringHave.push(admission.used);

      return originalHave(oids, meter);
    };

    const observedBody = (buf: Buffer, onFirstPull: () => void) => {
      let sent = false;

      return new ReadableStream<Uint8Array>(
        {
          pull(ctl) {
            if (!sent) {
              sent = true;
              onFirstPull();
              ctl.enqueue(new Uint8Array(buf));
            } else {
              ctl.close();
            }
          },
        },
        { highWaterMark: 0 },
      );
    };

    const held = await admission.enter(fetchCost, 100);

    assert.ok(held);

    const negOnly = Buffer.concat([pkt("command=fetch\n"), DELIM, pkt(`want ${commit}\n`), pkt(`have ${"1".repeat(40)}\n`), FLUSH]);

    const busyRes = await gitHttp(
      repo,
      // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
      new Request("http://x/r.git/git-upload-pack", {
        method: "POST",
        headers: { "git-protocol": "version=2" },
        body: observedBody(negOnly, () => {}),
        duplex: "half",
      } as RequestInit),
      RW,
    );

    assert.match(Buffer.from(await busyRes.response.arrayBuffer()).toString(), /ERR upload-pack: server busy, try again\n$/);
    assert.deepEqual(usedDuringHave, [], "refused fetch must not reach negotiation");

    held();
    assert.equal(admission.used, 0);

    let usedOnFirstPull = -1;

    const nakRes = await gitHttp(
      repo,
      // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
      new Request("http://x/r.git/git-upload-pack", {
        method: "POST",
        headers: { "git-protocol": "version=2" },
        body: observedBody(negOnly, () => {
          usedOnFirstPull = admission.used;
        }),
        duplex: "half",
      } as RequestInit),
      RW,
    );

    assert.match(Buffer.from(await nakRes.response.arrayBuffer()).toString(), /NAK\n/);
    assert.equal(usedOnFirstPull, fetchCost, "reservation must be held before the first byte of the fetch body is pulled");
    assert.deepEqual(usedDuringHave, [fetchCost]);
    assert.equal(admission.used, 0);

    usedDuringHave = [];
    usedOnFirstPull = -1;
    const doneBody = Buffer.concat([pkt("command=fetch\n"), DELIM, pkt(`want ${commit}\n`), pkt("done\n"), FLUSH]);

    const packRes = await gitHttp(
      repo,
      // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
      new Request("http://x/r.git/git-upload-pack", {
        method: "POST",
        headers: { "git-protocol": "version=2" },
        body: observedBody(doneBody, () => {
          usedOnFirstPull = admission.used;
        }),
        duplex: "half",
      } as RequestInit),
      RW,
    );

    assert.equal(usedOnFirstPull, fetchCost);
    assert.deepEqual(usedDuringHave, [fetchCost]);
    assert.equal(admission.used, fetchCost, "reservation stays held until the pack stream finishes");
    await packRes.response.arrayBuffer();
    assert.equal(admission.used, 0);

    const lsRefsBody = Buffer.concat([pkt("command=ls-refs\n"), DELIM, FLUSH]);

    const lsRes = await gitHttp(
      repo,
      new Request("http://x/r.git/git-upload-pack", {
        method: "POST",
        headers: { "git-protocol": "version=2" },
        body: new Uint8Array(lsRefsBody),
      }),
      RW,
    );

    assert.equal(lsRes.response.status, 200);
    await lsRes.response.arrayBuffer();
    assert.equal(admission.used, 0);
  });

  it("refuses a push when full without holding fresh body chunks in memory and without moving any ref", async () => {
    const pushCost = worstCase("push", PROD_LIMITS);
    const admission = new Admission(pushCost, { requestWaitMs: 20 });
    const repo = new Repository(memorySql(), { limits: PROD_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });

    const held = await admission.enter(pushCost, 100);

    assert.ok(held);

    v8.setFlagsFromString("--expose_gc");
    // SAFETY: --expose_gc exposes V8's global gc() function inside a new VM context.
    const gc = vm.runInNewContext("gc") as () => void;

    const chunkSize = 1 << 20;
    const chunkCount = 48;
    const header = Buffer.concat([pkt(`${"0".repeat(40)} ${"1".repeat(40)} refs/heads/main\0report-status\n`), FLUSH]);
    let sent = 0;

    gc();
    const baseline = process.memoryUsage();
    let maxExternal = baseline.external;
    let maxHeap = baseline.heapUsed;

    const sample = () => {
      const now = process.memoryUsage();

      maxExternal = Math.max(maxExternal, now.external);
      maxHeap = Math.max(maxHeap, now.heapUsed);
    };

    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (sent > 0 && sent % 4 === 0) gc();

        sample();

        if (sent === 0) {
          sent = 1;
          ctl.enqueue(new Uint8Array(header));

          return;
        }

        if (sent <= chunkCount) {
          sent++;
          const buf = new Uint8Array(chunkSize);

          buf.fill(sent & 0xff);
          ctl.enqueue(buf);

          return;
        }

        ctl.close();
      },
    });

    // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
    const request = new Request("http://x/r.git/git-receive-pack", { method: "POST", body, duplex: "half" } as RequestInit);
    const { response, push } = await gitHttp(repo, request, RW);

    gc();
    sample();
    const text = Buffer.from(await response.arrayBuffer()).toString();

    held();

    assert.equal(sent, chunkCount + 1, "refused push body was read and discarded");
    assert.equal(response.status, 200);
    assert.match(text, /unpack server busy, try again\n0000$/);
    assert.deepEqual(push?.moved, []);
    assert.deepEqual([...(await repo.refs()).keys()], []);
    assert.equal(admission.used, 0);

    const extGrowth = maxExternal - baseline.external;
    const heapGrowth = maxHeap - baseline.heapUsed;

    assert.ok(extGrowth < 24 << 20, `external grew by ${Math.round(extGrowth / 2 ** 20)} MiB on a 48 MiB refused push`);
    assert.ok(heapGrowth < 32 << 20, `heapUsed grew by ${Math.round(heapGrowth / 2 ** 20)} MiB on a 48 MiB refused push`);
  });

  it("cancels a stalled refused push body at the drain deadline and handles a disconnected client", async () => {
    const pushCost = worstCase("push", TEST_LIMITS);
    const admission = new Admission(pushCost, { requestWaitMs: 20, drainMs: 40 });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });
    const held = await admission.enter(pushCost, 100);

    assert.ok(held);

    let cancelled = false;

    const stalledBody = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel() {
        cancelled = true;
      },
    });

    const started = performance.now();
    // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
    const stalledReq = new Request("http://x/r.git/git-receive-pack", { method: "POST", body: stalledBody, duplex: "half" } as RequestInit);
    const stalledRes = await gitHttp(repo, stalledReq, RW);
    const elapsed = performance.now() - started;

    assert.equal(cancelled, true);
    assert.ok(elapsed < 500, `stalled refused push took ${Math.round(elapsed)} ms`);
    assert.match(Buffer.from(await stalledRes.response.arrayBuffer()).toString(), /unpack server busy, try again\n0000$/);

    let pulled = 0;

    const brokenBody = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (pulled++ === 0) ctl.enqueue(new Uint8Array(Buffer.from("partial")));
        else ctl.error(new Error("client disconnected"));
      },
    });

    // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
    const brokenReq = new Request("http://x/r.git/git-receive-pack", { method: "POST", body: brokenBody, duplex: "half" } as RequestInit);
    const brokenRes = await gitHttp(repo, brokenReq, RW);

    assert.match(Buffer.from(await brokenRes.response.arrayBuffer()).toString(), /unpack server busy, try again\n0000$/);

    held();
    assert.equal(admission.used, 0);
  });

  const overTheWireLimit = {
    plain: Buffer.alloc(NEGOTIATION_BYTES + 1),
    gzip: gzipSync(randomBytes(NEGOTIATION_BYTES + 1), { level: 0 }),
  };

  for (const encoding of ["plain", "gzip"] as const) {
    it(`cancels an admitted ${encoding} fetch over the wire limit without waiting for cancellation`, { timeout: 2000 }, async () => {
      const admission = new Admission(worstCase("fetch", TEST_LIMITS));
      const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

      await repo.init({ defaultBranch: "main" });

      const oversized = overTheWireLimit[encoding];
      let cancelled = false;

      const body = new ReadableStream<Uint8Array>({
        start(ctl) {
          ctl.enqueue(oversized);
        },
        cancel() {
          cancelled = true;

          return new Promise<void>(() => {});
        },
      });

      // SAFETY: Node supports duplex: "half" for streaming request bodies.
      const request = new Request("http://x/r.git/git-upload-pack", {
        method: "POST",
        headers: encoding === "gzip" ? { "content-encoding": "gzip" } : {},
        body,
        duplex: "half",
      } as RequestInit);

      const { response } = await gitHttp(repo, request, RW);

      assert.equal(response.status, 413);
      assert.equal(cancelled, true);
      assert.equal(admission.used, 0);
    });
  }

  it("drains a bounded gzip upload before refusing a fetch that inflates over the limit", { timeout: 2000 }, async () => {
    const admission = new Admission(worstCase("fetch", TEST_LIMITS));
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });

    const oversized = gzipSync(Buffer.alloc(NEGOTIATION_BYTES + 1));
    const events: string[] = [];

    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(oversized);
      },
      async pull(ctl) {
        await pause(100);
        ctl.enqueue(Buffer.from("a tail gunzip would reject"));
        ctl.close();
        events.push("body ended");
      },
      cancel() {
        events.push("body cancelled");
      },
    });

    // SAFETY: Node supports duplex: "half" for streaming request bodies.
    const request = new Request("http://x/r.git/git-upload-pack", {
      method: "POST", headers: { "content-encoding": "gzip" }, body, duplex: "half",
    } as RequestInit);

    const { response } = await gitHttp(repo, request, RW);

    assert.deepEqual([response.status, events, admission.used], [413, ["body ended"], 0]);
  });

  it("waits for the deadline after draining a gzip tail and still answers HTTP 413", { timeout: 8000 }, async () => {
    const fetchBodyMs = 3000;
    const admission = new Admission(worstCase("fetch", TEST_LIMITS), { fetchBodyMs });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });

    const oversized = gzipSync(Buffer.concat([randomBytes(128 << 10), Buffer.alloc(NEGOTIATION_BYTES)]), { level: 1 });
    const events: string[] = [];
    let sentTail = false;

    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(oversized);
      },
      async pull(ctl) {
        if (sentTail) {
          events.push("stalled after tail");

          return new Promise<void>(() => {});
        }

        await pause(100);
        sentTail = true;
        events.push("sent tail");
        ctl.enqueue(Buffer.alloc(256));
      },
      cancel() {
        events.push("cancelled");
      },
    }, { highWaterMark: 0 });

    // SAFETY: Node requires duplex: "half" for a streaming Request body.
    const request = new Request("http://x/r.git/git-upload-pack", {
      method: "POST", body, duplex: "half", headers: { "content-encoding": "gzip" },
    } as RequestInit);

    const started = performance.now();
    const { response } = await gitHttp(repo, request, RW);

    assert.ok(performance.now() - started >= fetchBodyMs - 10, "the tail waits for the body deadline");
    assert.deepEqual([response.status, events, admission.used], [413, ["sent tail", "stalled after tail", "cancelled"], 0]);
  });

  it("reports a pending body deadline even if the gzip pipeline reports malformed data", async () => {
    const deadline = new BodyTimeoutError("request body timed out");

    await assert.rejects(rejectGzipRead(new Error("incorrect header check"), Promise.reject(deadline)), (error) => error === deadline);
  });

  for (const tail of ["error", "wire limit", "no deadline"] as const) {
    it(`keeps the gzip refusal when the compressed tail hits ${tail}`, { timeout: 5000 }, async () => {
      const maxBytes = 32 << 10;
      const kept = Buffer.alloc(maxBytes, 0x61);
      const compressed = gzipSync(Buffer.concat([kept, Buffer.from("extra")]));
      const events: string[] = [];

      const body = new ReadableStream<Uint8Array>({
        start(ctl) {
          ctl.enqueue(compressed);
        },
        async pull(ctl) {
          if (tail === "no deadline") return new Promise<void>(() => {});

          await pause(100);
          events.push(tail);

          if (tail === "error") ctl.error(new Error("client disconnected"));
          else ctl.enqueue(Buffer.alloc(maxBytes));
        },
        cancel() {
          events.push("cancelled");
        },
      }, { highWaterMark: 0 });

      // SAFETY: Node requires duplex: "half" for a streaming Request body.
      const request = new Request("http://x", {
        method: "POST", body, duplex: "half", headers: { "content-encoding": "gzip" },
      } as RequestInit);

      const result = await readBody(request, {
        maxBytes, plainOverflow: "cancel", deadline: tail === "no deadline" ? undefined : { totalMs: 500 },
      });

      const expectedEvents = tail === "wire limit" ? [tail, "cancelled"] : tail === "error" ? [tail] : ["cancelled"];

      assert.deepEqual({ ...result, events }, { body: kept, tooLarge: true, events: expectedEvents });
    });
  }

  it("times out an admitted push whose total body time exceeds the deadline while chunks keep arriving", { timeout: 2000 }, async () => {
    const admission = new Admission(worstCase("push", TEST_LIMITS), { pushBodyMs: 45, pushIdleMs: 500 });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });

    let cancelled = false;
    let sent = 0;

    const body = new ReadableStream<Uint8Array>({
      async pull(ctl) {
        await pause(15);

        if (cancelled) return;

        ctl.enqueue(new Uint8Array([0x30]));

        if (++sent === 8) ctl.close();
      },
      cancel() {
        cancelled = true;
      },
    });

    // SAFETY: Node supports duplex: "half" for streaming request bodies.
    const request = new Request("http://x/r.git/git-receive-pack", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);

    const { response, push } = await gitHttp(repo, request, RW);

    assert.equal(response.status, 408);
    assert.equal(cancelled, true);
    assert.equal(push, undefined);
    assert.deepEqual(await repo.refs(), new Map());
    assert.equal(admission.used, 0);
  });

  it("cancels stalled admitted fetch and push bodies at their deadlines and releases the reservation", { timeout: 2000 }, async () => {
    const budget = Math.max(worstCase("fetch", TEST_LIMITS), worstCase("push", TEST_LIMITS));
    const admission = new Admission(budget, { requestWaitMs: 50, fetchBodyMs: 45, pushIdleMs: 55 });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });

    let trickleCancelled = false;

    const trickleBody = new ReadableStream<Uint8Array>({
      async pull(ctl) {
        await pause(15);

        if (!trickleCancelled) ctl.enqueue(new Uint8Array([0x30]));
      },
      cancel() {
        trickleCancelled = true;
      },
    });

    // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
    const trickleReq = new Request("http://x/r.git/git-upload-pack", {
      method: "POST",
      headers: { "git-protocol": "version=2" },
      body: trickleBody,
      duplex: "half",
    } as RequestInit);

    const trickleRes = await gitHttp(repo, trickleReq, RW);

    assert.equal(trickleCancelled, true);
    assert.equal(trickleRes.response.status, 408);
    assert.equal(admission.used, 0);

    let gzipCancelled = false;

    const gzipBody = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel() {
        gzipCancelled = true;
      },
    });

    // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
    const gzipReq = new Request("http://x/r.git/git-upload-pack", {
      method: "POST",
      headers: { "git-protocol": "version=2", "content-encoding": "gzip" },
      body: gzipBody,
      duplex: "half",
    } as RequestInit);

    const gzipRes = await gitHttp(repo, gzipReq, RW);

    assert.equal(gzipCancelled, true);
    assert.equal(gzipRes.response.status, 408);
    assert.equal(admission.used, 0);

    let pushCancelled = false;
    let pushSent = 0;

    const stalledPushBody = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (pushSent++ === 0) {
          ctl.enqueue(new Uint8Array(Buffer.concat([pkt(`${"0".repeat(40)} ${"1".repeat(40)} refs/heads/main\0report-status\n`), FLUSH])));

          return;
        }

        return new Promise<void>(() => {});
      },
      cancel() {
        pushCancelled = true;
      },
    });

    // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
    const stalledPushReq = new Request("http://x/r.git/git-receive-pack", { method: "POST", body: stalledPushBody, duplex: "half" } as RequestInit);
    const stalledPushRes = await gitHttp(repo, stalledPushReq, RW);

    assert.equal(pushCancelled, true);
    assert.equal(stalledPushRes.response.status, 408);
    assert.equal(stalledPushRes.push, undefined);
    assert.deepEqual([...(await repo.refs()).keys()], []);
    assert.equal(admission.used, 0);

    const git = new Git();

    try {
      git.write("slow.txt", "steady\n");
      git.commit("steady");
      const head = git.run("rev-parse", "main");
      const rawPush = pushBody("refs/heads/main", "0".repeat(40), head, git.pack(["main"], "--delta-base-offset"));
      const step = Math.ceil(rawPush.length / 5);
      let offset = 0;

      const steadyBody = new ReadableStream<Uint8Array>({
        async pull(ctl) {
          if (offset >= rawPush.length) {
            ctl.close();

            return;
          }

          await pause(20);
          ctl.enqueue(new Uint8Array(rawPush.subarray(offset, offset + step)));
          offset += step;
        },
      });

      // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
      const steadyReq = new Request("http://x/r.git/git-receive-pack", { method: "POST", body: steadyBody, duplex: "half" } as RequestInit);
      const steadyRes = await gitHttp(repo, steadyReq, RW);

      assert.equal(steadyRes.response.status, 200);
      assert.equal(steadyRes.push?.unpack, "ok");
      assert.equal(await repo.resolve("main"), head);
      assert.equal(admission.used, 0);
    } finally {
      git.remove();
    }
  });

  it("refuses a fetch with git's ERR pkt-line when the budget is full", async () => {
    const fetchCost = worstCase("fetch", TEST_LIMITS);
    const admission = new Admission(fetchCost, { requestWaitMs: 20 });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });
    const { commit } = await repo.commit({ changes: { a: "1" }, message: "init" });
    const held = await admission.enter(fetchCost, 100);

    assert.ok(held);

    const v2 = Buffer.concat([pkt("command=fetch\n"), DELIM, pkt(`want ${commit}\n`), pkt("done\n"), FLUSH]);

    const resV2 = await gitHttp(
      repo,
      new Request("http://x/r.git/git-upload-pack", {
        method: "POST",
        headers: { "git-protocol": "version=2" },
        body: new Uint8Array(v2),
      }),
      RW,
    );

    assert.equal(resV2.response.status, 200);
    assert.match(Buffer.from(await resV2.response.arrayBuffer()).toString(), /ERR upload-pack: server busy, try again\n$/);

    const v0 = Buffer.concat([pkt(`want ${commit} ofs-delta\n`), FLUSH, pkt("done\n")]);

    const resV0 = await gitHttp(
      repo,
      new Request("http://x/r.git/git-upload-pack", { method: "POST", body: new Uint8Array(v0) }),
      RW,
    );

    assert.equal(resV0.response.status, 200);
    assert.match(Buffer.from(await resV0.response.arrayBuffer()).toString(), /ERR upload-pack: server busy, try again\n$/);

    held();
    assert.equal(admission.used, 0);
  });

  it("releases reservations after SQL failures, cancelled streams, unread streams, and idle timeouts", async () => {
    const budget = worstCase("push", TEST_LIMITS) + worstCase("gc", TEST_LIMITS);
    const admission = new Admission(budget, { requestWaitMs: 50, cloneWaitMs: 50, gcWaitMs: 50 });
    const baseSql = memorySql();
    let failSql = false;

    const flakySql: Sql = {
      execute: (query, ...params) => {
        if (failSql) return Promise.reject(new Error("sql exploded"));

        return baseSql.execute(query, ...params);
      },
      transaction: (fn) => {
        if (failSql) return Promise.reject(new Error("sql tx exploded"));

        return baseSql.transaction(fn);
      },
    };

    const repo = new Repository(flakySql, { limits: TEST_LIMITS, admission, streamIdleMs: 30 });

    await repo.init({ defaultBranch: "main" });
    const { commit } = await repo.commit({ changes: { a: "hello" }, message: "first" });

    assert.equal(admission.used, 0);

    failSql = true;
    await assert.rejects(repo.commit({ changes: { b: "2" }, message: "fail" }), /sql/);
    assert.equal(admission.used, 0);

    await assert.rejects(repo.updateRefs([{ name: "refs/heads/other", expect: null, to: commit }]), /sql/);
    assert.equal(admission.used, 0);

    await assert.rejects(repo.send([commit], [], { ofs: true, thin: false }), /sql/);
    assert.equal(admission.used, 0);

    await assert.rejects(repo.bundle(), /sql/);
    assert.equal(admission.used, 0);

    await assert.rejects(repo.gc(), /sql/);
    assert.equal(admission.used, 0);

    const git = new Git();

    try {
      git.write("x", "y");
      git.commit("c");
      const oid = git.run("rev-parse", "main");
      const rawPush = pushBody("refs/heads/p", "0".repeat(40), oid, git.pack(["main"], "--delta-base-offset"));

      failSql = false;

      const failWriteSql: Sql = {
        execute: (query, ...params) => {
          if (query.includes("INSERT INTO pack_chunks")) return Promise.reject(new Error("disk full"));

          return baseSql.execute(query, ...params);
        },
        transaction: (fn) => baseSql.transaction((tx) => fn({
          execute: (query, ...params) => {
            if (query.includes("INSERT INTO pack_chunks")) return Promise.reject(new Error("disk full"));

            return tx.execute(query, ...params);
          },
          transaction: (inner) => tx.transaction(inner),
        })),
      };

      const failRepo = new Repository(failWriteSql, { limits: TEST_LIMITS, admission });
      const { push } = await gitHttp(failRepo, new Request("http://x/r.git/git-receive-pack", { method: "POST", body: new Uint8Array(rawPush) }), RW);

      assert.notEqual(push?.unpack, "ok");
      assert.equal(admission.used, 0);
    } finally {
      git.remove();
    }

    const v2 = Buffer.concat([pkt("command=fetch\n"), DELIM, pkt(`want ${commit}\n`), pkt("done\n"), FLUSH]);

    const fetchReq = () => new Request("http://x/r.git/git-upload-pack", {
      method: "POST",
      headers: { "git-protocol": "version=2" },
      body: new Uint8Array(v2),
    });

    const cancelledBefore = await gitHttp(repo, fetchReq(), RW);

    assert.equal(admission.used, worstCase("fetch", TEST_LIMITS));
    await cancelledBefore.response.body?.cancel();
    assert.equal(admission.used, 0);

    const cancelledMid = await gitHttp(repo, fetchReq(), RW);
    const reader = cancelledMid.response.body?.getReader();

    assert.ok(reader);
    await reader.read();
    await reader.cancel();
    assert.equal(admission.used, 0);

    const unreadSend = await repo.send([commit], [], { ofs: true, thin: false });

    assert.equal(admission.used, worstCase("fetch", TEST_LIMITS));
    await unreadSend.chunks.return(undefined);
    assert.equal(admission.used, 0);

    const unreadBundle = await repo.bundle();

    assert.equal(admission.used, worstCase("fetch", TEST_LIMITS));
    await unreadBundle.return(undefined);
    assert.equal(admission.used, 0);

    const abandoned = await gitHttp(repo, fetchReq(), RW);

    assert.equal(admission.used, worstCase("fetch", TEST_LIMITS));
    void abandoned;
    await pause(120);
    assert.equal(admission.used, 0, "idle timeout must free admission even when Response.body is never read or cancelled");

    const idleBundle = await repo.bundle();

    assert.equal(admission.used, worstCase("fetch", TEST_LIMITS));
    await pause(120);
    assert.equal(admission.used, 0);
    await assert.rejects(idleBundle.next(), /was not read/);

    const midStream = await repo.send([commit], [], { ofs: true, thin: false });

    failSql = true;
    await assert.rejects(async () => {
      for await (const chunk of midStream.chunks) void chunk;
    }, /sql/);
    failSql = false;
    assert.equal(admission.used, 0);

    await assert.rejects(repo.unbundle(async function* () {
      yield Buffer.from("not a bundle");
    }()));
    assert.equal(admission.used, 0);
  });

  it("refuses file writes, clone operations, and defers gc when budget is full; no budget preserves lock ordering", async () => {
    const budget = worstCase("push", TEST_LIMITS) + worstCase("gc", TEST_LIMITS);
    const admission = new Admission(budget, { requestWaitMs: 25, cloneWaitMs: 25, gcWaitMs: 25 });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });
    const { commit } = await repo.commit({ changes: { a: "1" }, message: "init" });
    const held = await admission.enter(budget, 100);

    assert.ok(held);

    await assert.rejects(repo.commit({ changes: { b: "2" }, message: "busy" }), (e: Error) => e instanceof BusyError && e instanceof LimitError);
    await assert.rejects(repo.commit({ changes: { "c/d": "a file under", c: "a file" }, message: "sorted only once admitted" }), BusyError);
    await assert.rejects(repo.updateRefs([{ name: "refs/heads/b", expect: null, to: commit }]), BusyError);
    await assert.rejects(repo.bundle(), BusyError);
    await assert.rejects(repo.unbundle((async function* () {})()), BusyError);
    await assert.rejects(repo.seal({ readOnly: false, defaultBranchOnly: true }), BusyError);
    assert.deepEqual(await repo.gc(), { deferred: "memory budget" });

    held();
    assert.equal(admission.used, 0);

    assert.ok("reachable" in (await repo.gc()));
    await repo.commit({ changes: { b: "2" }, message: "ok" });
    assert.equal(admission.used, 0);

    const open = new Repository(memorySql());

    await open.init({ defaultBranch: "main" });
    assert.equal(open.admission, undefined);
    const seeded = await open.commit({ changes: { x: "1" }, message: "open" });
    const activeStream = await open.send([seeded.commit], [], { ofs: true, thin: false });

    const commitBeforeGc = open.commit({ changes: { y: "2" }, message: "before gc" });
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
    const { commit } = await repo.commit({ changes: { a: "1" }, message: "seed" });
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

describe("real git against HTTP with a budget that two pushes fill and one fetch fits", () => {
  it("refuses the third concurrent push with a reason, exits non-zero, and succeeds on retry after the first two finish", { timeout: 30_000 }, async () => {
    const pushCost = worstCase("push", TEST_LIMITS);
    const admission = new Admission(Math.max(2 * pushCost, worstCase("fetch", TEST_LIMITS)), { requestWaitMs: 150 });
    const releaseFirstTwo = gate();
    let paused = 0;
    const bothPaused = gate();

    const makeRepo = async (hold: boolean) => {
      const repo = new Repository(memorySql(), {
        limits: TEST_LIMITS,
        admission,
        hooks: hold
          ? {
            beforeRefUpdate: async () => {
              paused++;

              if (paused === 2) bothPaused.open();

              await releaseFirstTwo.wait;
            },
          }
          : {},
      });

      await repo.init({ defaultBranch: "main" });

      return repo;
    };

    const repos = new Map<string, Repository>([
      ["r1", await makeRepo(true)],
      ["r2", await makeRepo(true)],
      ["r3", await makeRepo(false)],
      ["fetch-src", await makeRepo(false)],
    ]);

    const fetchSrc = repos.get("fetch-src");

    assert.ok(fetchSrc);
    await fetchSrc.commit({ changes: { f: "content\n" }, message: "seed" });

    const server = createServer((req, res) => {
      const origin = `http://${req.headers.host ?? "localhost"}`;
      const name = (req.url ?? "").split("/")[1]?.replace(/\.git$/, "") ?? "";
      const target = repos.get(name);

      if (!target) {
        res.writeHead(404).end("not found\n");

        return;
      }

      void gitHttp(target, streamRequest(req, origin), RW)
        .then((result) => sendResponse(res, result))
        .catch(() => {
          if (!res.headersSent) res.writeHead(500);

          res.end();
        });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    // SAFETY: a listening TCP server returns AddressInfo.
    const { port } = server.address() as AddressInfo;
    const urlOf = (name: string) => `http://127.0.0.1:${port}/${name}.git`;

    const g1 = new Git();
    const g2 = new Git();
    const g3 = new Git();
    const gFetch = new Git();

    try {
      g1.write("a.txt", "one\n");
      g1.commit("one");
      g2.write("b.txt", "two\n");
      g2.commit("two");
      g3.write("c.txt", "three\n");
      g3.commit("three");

      const p1 = g1.runAsync("push", urlOf("r1"), "main");
      const p2 = g2.runAsync("push", urlOf("r2"), "main");

      await bothPaused.wait;
      assert.equal(admission.used, 2 * pushCost);

      await assert.rejects(g3.runAsync("push", urlOf("r3"), "main"), (e: Error) => {
        assert.match(e.message, /server busy, try again/);

        return true;
      });
      assert.equal(await repos.get("r3")?.resolve("main"), null);

      await assert.rejects(gFetch.runAsync("fetch", urlOf("fetch-src"), "main"), (e: Error) => {
        assert.match(e.message, /server busy, try again/);

        return true;
      });

      releaseFirstTwo.open();
      await Promise.all([p1, p2]);
      assert.equal(admission.used, 0);

      await g3.runAsync("push", urlOf("r3"), "main");
      assert.equal(await repos.get("r3")?.resolve("main"), g3.run("rev-parse", "main"));

      await gFetch.runAsync("fetch", urlOf("fetch-src"), "main:refs/remotes/origin/main");
      assert.equal(gFetch.run("rev-parse", "origin/main"), await fetchSrc.resolve("main"));
      assert.equal(admission.used, 0);
    } finally {
      releaseFirstTwo.open();
      g1.remove();
      g2.remove();
      g3.remove();
      gFetch.remove();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
