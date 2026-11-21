import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  Admission, CLONE_WAIT_MS, GC_WAIT_MS, REQUEST_WAIT_MS, worstCase,
} from "../src/admission.js";
import { MAX_RESERVATION } from "../src/body.js";
import { PUSHED_BODY_BYTES } from "../src/connected.js";
import { BusyError, LimitError } from "../src/errors.js";
import { CHECK_BYTES } from "../src/format/checked.js";
import { BASE_BYTES, STEP_BYTES } from "../src/format/ingest.js";
import { GC_WALK_BYTES } from "../src/format/marked.js";
import { DELIM, FLUSH, pkt } from "../src/format/requests.js";
import { SELECT_BYTES } from "../src/format/selected.js";
import { PLAN_BYTES } from "../src/gc.js";
import { type GitHttpResult, gitHttp } from "../src/git-http.js";
import { BATCH_BYTES } from "../src/receive.js";
import { Repository } from "../src/repository.js";
import { type Limits, unlimited } from "../src/seams.js";
import { RUN_BYTES, type Sql } from "../src/sql.js";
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
  it("computes each operation's worst case from the store's limit constants", () => {
    assert.equal(
      worstCase("push", PROD_LIMITS),
      2 * PROD_LIMITS.maxPushBytes + BASE_BYTES + PUSHED_BODY_BYTES + CHECK_BYTES + STEP_BYTES + BATCH_BYTES,
    );
    assert.equal(worstCase("fetch", PROD_LIMITS), SELECT_BYTES + RUN_BYTES);
    assert.equal(worstCase("gc", PROD_LIMITS), GC_WALK_BYTES + PLAN_BYTES);
    assert.equal(worstCase("commit", PROD_LIMITS), PROD_LIMITS.maxPushBytes + CHECK_BYTES);
    assert.equal(worstCase("updateRefs", PROD_LIMITS), CHECK_BYTES + PROD_LIMITS.maxRefBytes);

    assert.equal(
      worstCase("push", unlimited),
      2 * MAX_RESERVATION + BASE_BYTES + PUSHED_BODY_BYTES + CHECK_BYTES + STEP_BYTES + BATCH_BYTES,
    );
    assert.equal(worstCase("commit", unlimited), MAX_RESERVATION + CHECK_BYTES);
    assert.equal(worstCase("updateRefs", unlimited), CHECK_BYTES);

    assert.deepEqual([REQUEST_WAIT_MS, CLONE_WAIT_MS, GC_WAIT_MS], [10_000, 25_000, 15_000]);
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

    assert.equal(admission.waiting, 3);

    // Freeing 20 leaves 60 free; A needs 50 (fits!), B needs 30 (only 10 left, waits), C stays behind B.
    second();
    await pause(10);
    assert.deepEqual(granted, ["A"]);
    assert.equal(admission.used, 90);

    // Freeing 40 leaves 50 free; B(30) and C(20) both fit in FIFO order.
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

  it("refuses a push when full without holding its body in memory and without moving any ref", async () => {
    const pushCost = worstCase("push", PROD_LIMITS);
    const admission = new Admission(pushCost, { requestWaitMs: 20 });
    const repo = new Repository(memorySql(), { limits: PROD_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });

    const held = await admission.enter(pushCost, 100);

    assert.ok(held);

    const chunkSize = 1 << 20;
    const chunkCount = 48;
    const sharedChunk = Buffer.alloc(chunkSize, 0x41);
    const header = Buffer.concat([pkt(`${"0".repeat(40)} ${"1".repeat(40)} refs/heads/main\0report-status\n`), FLUSH]);
    let sent = 0;

    const baseline = process.memoryUsage();
    let maxArrayBuffers = baseline.arrayBuffers;
    let maxExternal = baseline.external;
    let maxHeap = baseline.heapUsed;

    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        const now = process.memoryUsage();

        maxArrayBuffers = Math.max(maxArrayBuffers, now.arrayBuffers);
        maxExternal = Math.max(maxExternal, now.external);
        maxHeap = Math.max(maxHeap, now.heapUsed);

        if (sent === 0) {
          sent = 1;
          ctl.enqueue(new Uint8Array(header));

          return;
        }

        if (sent <= chunkCount) {
          sent++;
          ctl.enqueue(new Uint8Array(sharedChunk.buffer, sharedChunk.byteOffset, sharedChunk.byteLength));

          return;
        }

        ctl.close();
      },
    });

    // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
    const request = new Request("http://x/r.git/git-receive-pack", { method: "POST", body, duplex: "half" } as RequestInit);
    const { response, push } = await gitHttp(repo, request, RW);
    const text = Buffer.from(await response.arrayBuffer()).toString();

    held();

    assert.equal(sent, chunkCount + 1, "refused push body was read and discarded");
    assert.equal(response.status, 200);
    assert.match(text, /unpack server busy, try again\n0000$/);
    assert.deepEqual(push?.moved, []);
    assert.deepEqual([...(await repo.refs()).keys()], []);
    assert.equal(admission.used, 0);

    const abGrowth = maxArrayBuffers - baseline.arrayBuffers;
    const extGrowth = maxExternal - baseline.external;
    const heapGrowth = maxHeap - baseline.heapUsed;

    assert.ok(abGrowth < 16 << 20, `arrayBuffers grew by ${Math.round(abGrowth / 2 ** 20)} MiB on a 48 MiB refused push`);
    assert.ok(extGrowth < 16 << 20, `external grew by ${Math.round(extGrowth / 2 ** 20)} MiB on a 48 MiB refused push`);
    assert.ok(heapGrowth < 32 << 20, `heapUsed grew by ${Math.round(heapGrowth / 2 ** 20)} MiB on a 48 MiB refused push`);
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

    // 1. SQL failure during commit, updateRefs, send, bundle, gc, and HTTP push.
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
          if (query.includes("INSERT OR IGNORE INTO objects")) return Promise.reject(new Error("disk full"));

          return baseSql.execute(query, ...params);
        },
        transaction: (fn) => baseSql.transaction((tx) => fn({
          execute: (query, ...params) => {
            if (query.includes("INSERT OR IGNORE INTO objects")) return Promise.reject(new Error("disk full"));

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

    // 2. Cancelled HTTP fetch stream (before first read, and after first chunk).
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

    // 3. Unread PackStream and bundle returned unread.
    const unreadSend = await repo.send([commit], [], { ofs: true, thin: false });

    assert.equal(admission.used, worstCase("fetch", TEST_LIMITS));
    await unreadSend.chunks.return(undefined);
    assert.equal(admission.used, 0);

    const unreadBundle = await repo.bundle();

    assert.equal(admission.used, worstCase("fetch", TEST_LIMITS));
    await unreadBundle.return(undefined);
    assert.equal(admission.used, 0);

    // 4. Idle timeout on an unread HTTP fetch Response and an unread bundle stream.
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

    // 5. SQL failure mid-stream during send.
    const midStream = await repo.send([commit], [], { ofs: true, thin: false });

    failSql = true;
    await assert.rejects(async () => {
      for await (const chunk of midStream.chunks) void chunk;
    }, /sql/);
    failSql = false;
    assert.equal(admission.used, 0);

    // 6. Failing unbundle releases admission.
    await assert.rejects(repo.unbundle(async function* () {
      yield Buffer.from("not a bundle");
    }()));
    assert.equal(admission.used, 0);
  });

  it("refuses file writes, clone operations, and defers gc when budget is full; no budget behaves as before", async () => {
    const budget = worstCase("push", TEST_LIMITS) + worstCase("gc", TEST_LIMITS);
    const admission = new Admission(budget, { requestWaitMs: 25, cloneWaitMs: 25, gcWaitMs: 25 });
    const repo = new Repository(memorySql(), { limits: TEST_LIMITS, admission });

    await repo.init({ defaultBranch: "main" });
    const { commit } = await repo.commit({ changes: { a: "1" }, message: "init" });
    const held = await admission.enter(budget, 100);

    assert.ok(held);

    await assert.rejects(repo.commit({ changes: { b: "2" }, message: "busy" }), (e: Error) => e instanceof BusyError && e instanceof LimitError);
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

    // No admission passed: behaves as today.
    const open = new Repository(memorySql(), { limits: TEST_LIMITS });

    await open.init({ defaultBranch: "main" });
    assert.equal(open.admission, undefined);
    await open.commit({ changes: { x: "1" }, message: "open" });
    assert.ok("reachable" in (await open.gc()));
  });
});

describe("real git against HTTP with a budget of two pushes", () => {
  it("refuses the third concurrent push with a reason, exits non-zero, and succeeds on retry after the first two finish", { timeout: 30_000 }, async () => {
    const pushCost = worstCase("push", TEST_LIMITS);
    const admission = new Admission(2 * pushCost, { requestWaitMs: 150 });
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

      // Third push is refused while the first two hold the budget; git prints the reason and exits non-zero.
      await assert.rejects(g3.runAsync("push", urlOf("r3"), "main"), (e: Error) => {
        assert.match(e.message, /server busy, try again/);

        return true;
      });
      assert.equal(await repos.get("r3")?.resolve("main"), null);

      // A fetch while the budget is full also fails with the ERR reason and non-zero exit.
      await assert.rejects(gFetch.runAsync("fetch", urlOf("fetch-src"), "main"), (e: Error) => {
        assert.match(e.message, /server busy, try again/);

        return true;
      });

      // Let the first two finish, then retry the third push and fetch.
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
