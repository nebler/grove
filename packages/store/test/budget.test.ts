// One budget a request: each case is input that sat between two per-part limits before
// (reviews 2026-11-17f), now charged to the request's budget before the work (guarantees.md §2).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { deflateSync, gzipSync } from "node:zlib";
import { pushBudget } from "../src/budget.js";
import { importPage } from "../src/copy.js";
import { InputError, LimitError } from "../src/errors.js";
import { hashObject } from "../src/format/objects.js";
import { ingestPack } from "../src/format/pack-read.js";
import { gitHttp } from "../src/git-http.js";
import { log } from "../src/history.js";
import { getDeltas } from "../src/reads.js";
import { Repository } from "../src/repository.js";
import { putObject } from "../src/storage.js";
import { blobEntry, entryHead, pack, varint } from "./packs.js";
import { author, budgetOf, newRepo, push, source } from "./repos.js";
import { memorySql, spied } from "./sqlite.js";

const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

/** Peak RSS growth in MiB while `f` runs. */
async function grows(f: () => Promise<void>): Promise<number> {
  const before = process.memoryUsage().rss;
  let peak = before;
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);

  try {
    await f();
  } finally {
    clearInterval(timer);
  }

  return (Math.max(peak, process.memoryUsage().rss) - before) / 2 ** 20;
}

const post = (service: string, body: Buffer, headers: Record<string, string> = {}) =>
  new Request(`http://x/r.git/${service}`, { method: "POST", body: new Uint8Array(body), headers });

const ingestAll = async (p: Buffer) => {
  const oids = new Set<string>();

  await ingestPack(p, async () => null, async (o) => void oids.add(o.oid), { maxObjectBytes: Infinity }, budgetOf());

  return oids;
};

describe("one budget a request", () => {
  it("a body of empty pkt-lines is refused as it is read: 16 MiB to push, 64 MiB gzipped, 8 MiB to fetch (each took GBs)", async () => {
    const repo = await newRepo();
    const empty = (mib: number) => Buffer.from("0004".repeat((mib << 20) / 4));
    const answer = async (r: Request) => Buffer.from(await (await gitHttp(repo, r, { read: true, write: true })).response.arrayBuffer()).toString("latin1");

    const cases: [Request, RegExp][] = [
      [post("git-receive-pack", empty(16)), /^[0-9a-f]{4}unpack ref updates over 1024 KiB\n0000$/],
      [post("git-receive-pack", gzipSync(empty(64)), { "content-encoding": "gzip" }), /^[0-9a-f]{4}unpack ref updates over 1024 KiB\n0000$/],
      [post("git-upload-pack", gzipSync(empty(8)), { "content-encoding": "gzip", "git-protocol": "version=2" }), /ERR upload-pack: over 262144 pkt-lines/],
    ];

    for (const [request, expected] of cases) {
      let got = "";
      const t = performance.now();
      const mib = await grows(async () => void (got = await answer(request)));

      assert.match(got, expected);
      assert.ok(performance.now() - t < 3000 && mib < 400, `${Math.round(performance.now() - t)} ms, ${Math.round(mib)} MiB`);
    }

    // Within the limits, a line that isn't `old new ref` is git's protocol error, not a ref named "".
    assert.equal((await gitHttp(repo, post("git-receive-pack", Buffer.from("000400040000")), { read: true, write: true })).response.status, 400);
  });

  it("thin-pack bases are charged before they are read: 40 of 32 MiB from a 4 KiB pack are refused at 1 GiB inflated", async () => {
    const repo = await newRepo();
    const size = 32 << 20;
    const entries: Buffer[][] = [];

    for (let i = 0; i < 40; i++) {
      const data = Buffer.alloc(size - i);

      await repo.commit({ message: `m${i}`, author, changes: { [`f${i}`]: data } });

      const delta = Buffer.from([...varint(size - i), 2, 2, 120, 48 + (i % 10)]);

      entries.push([entryHead(7, delta.length), Buffer.from(hashObject("blob", data), "hex"), deflateSync(delta)]);
    }

    const thin = pack(entries);

    assert.ok(thin.length < 4096);
    assert.equal((await repo.receive(thin, [])).unpack, "the request inflates to over 1024 MiB");
  });

  it("a fetch's pack is charged to its budget as it is read, though sent as stored: a 1 MiB blob doesn't fit 512 KiB", async () => {
    const repo = await newRepo();
    const { commit } = await repo.commit({ changes: { big: randomBytes(1 << 20) }, message: "big" });

    const drain = async (read: number) => {
      for await (const c of (await repo.send([commit], [], { ofs: true, thin: false }, budgetOf({ read }))).chunks) void c;
    };

    await assert.rejects(drain(512 << 10), /reads over 0.5 MiB stored/);
    await drain(2 << 20);
    // The deltas it sends are charged before they are read, the same way.
    await assert.rejects(getDeltas(memorySql(), [{ oid: commit, stored: 100 }], budgetOf({ read: 99 })), LimitError);
  });

  it("delta results are charged before they are made: 35 deltas copying one 30 MiB base pass 1 GiB", async () => {
    const size = 30 << 20;
    const base = Buffer.alloc(size);
    const delta = Buffer.from([...varint(size), ...varint(size + 1), 0x80 | 0x40, size >> 16, 1, 0x79]);
    const deltas = Array.from({ length: 35 }, () => [entryHead(7, delta.length), Buffer.from(hashObject("blob", base), "hex"), deflateSync(delta)]);

    await assert.rejects(ingestPack(pack([blobEntry(base), ...deltas]), async () => null, async () => {}, { maxObjectBytes: 32 << 20 }, pushBudget(LIMITS)), /inflates to over 1024 MiB/);
  });

  it("a copy page is charged to the call's budget before it is decoded", async () => {
    await assert.rejects(importPage(memorySql(), Buffer.alloc(200), 1, 32 << 20, budgetOf({ body: 100 })), LimitError);
  });

  it("a commit's message and author count toward its size: an empty commit or a one-byte file over a push's limit is refused", async () => {
    const repo = new Repository(memorySql(), { limits: { ...LIMITS, maxPushBytes: 1024, maxFileBytes: 512 } });

    await repo.init({ defaultBranch: "main" });
    await assert.rejects(repo.commit({ changes: {}, message: "m".repeat(2048) }), LimitError);
    await assert.rejects(repo.commit({ changes: { a: "x" }, message: "m", author: { name: "n".repeat(600), email: "e" } }), LimitError);
    assert.equal((await repo.metrics()).objects, 0);
    await repo.commit({ changes: { a: "x" }, message: "m", author });
  });

  it("include-tag sends a tag of a tag, the inner one too, whatever the refs' order, as git's pack-objects does", async () => {
    for (const refs of [["refs/tags/outer"], ["refs/tags/a=outer", "refs/tags/b=v1"]]) {
      const git = source();

      git.run("-c", "advice.nestedTag=false", "tag", "-a", "outer", "-m", "outer", "v1");

      const [tip, v1, outer] = ["main", "v1", "outer"].map((r) => git.run("rev-parse", r));
      const repo = await newRepo();

      assert.ok((await push(git, repo, ["main", ...refs])).results.every((r) => r.ok));

      const stream = await repo.send([tip ?? ""], [], { ofs: true, thin: false, includeTag: true });
      const parts: Buffer[] = [];

      for await (const c of stream.chunks) parts.push(c);

      const sent = await ingestAll(Buffer.concat(parts));
      const byGit = await ingestAll(git.pack([tip ?? ""], "--include-tag"));

      assert.ok(sent.has(v1 ?? "") && sent.has(outer ?? ""), refs.join(" "));
      assert.deepEqual([...sent].toSorted(), [...byGit].toSorted(), refs.join(" "));
      git.remove();
    }
  });

  it("gc's marking pages its tables: no query returns more than 2,000 rows of 5,000 dead objects", async () => {
    let most = 0;
    const sql = spied(memorySql(), (_, rows) => void (most = Math.max(most, rows.length)));
    const repo = await newRepo(sql);

    for (let i = 0; i < 5000; i++) await putObject(sql, "blob", Buffer.from(`dead ${i}`));

    most = 0;

    const gc = await repo.gc();

    assert.ok("deleted" in gc && gc.deleted === 5000, JSON.stringify(gc));
    assert.ok(most <= 2000, `${most} rows in one query`);
  });

  it("a log's walk, skipped commits too, is charged to the budget; a deep path is refused before it is split", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 20; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) });

    assert.equal((await log(sql, "main", { offset: 9, limit: 1 }, budgetOf({ entries: 10 }))).length, 1);
    await assert.rejects(log(sql, "main", { offset: 15, limit: 1 }, budgetOf({ entries: 10 })), /over 10 tree entries or commits/);

    const t = performance.now();

    await assert.rejects(repo.read("main", `${"d/".repeat(8 << 20)}f`), InputError);
    assert.ok(performance.now() - t < 200, `${Math.round(performance.now() - t)} ms`);
  });

  it("an entry a pack holds twice is held once as a delta base: two copies of 129 MiB fit 256 MiB", async () => {
    const big = Buffer.alloc(129 << 20);
    const oid = hashObject("blob", big);
    const delta = Buffer.from([...varint(big.length), 1, 1, 120]);
    const twice = pack([blobEntry(big), blobEntry(big), [entryHead(7, delta.length), Buffer.from(oid, "hex"), deflateSync(delta)]]);
    const oids: string[] = [];

    await ingestPack(twice, async () => null, async (o) => void oids.push(o.oid), { maxObjectBytes: Infinity }, budgetOf());
    assert.deepEqual(oids, [oid, oid, hashObject("blob", Buffer.from("x"))]);
  });

});
