// One budget a request: each case is input that sat between two per-part limits before
// (reviews 2026-11-17f), now charged to the request's budget before the work (guarantees.md §2).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { deflateSync, gzipSync } from "node:zlib";
import { callBudget, fetchBudget, pushBudget } from "../src/budget.js";
import { importPage } from "../src/copy.js";
import { InputError, LimitError } from "../src/errors.js";
import { type Commit, encodeCommit, encodeTree, hashObject } from "../src/format/objects.js";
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

      await repo.commit({ message: `m${i}`, author, changes: { [`f${i}`]: data } }, callBudget(repo.limits));

      const delta = Buffer.from([...varint(size - i), 2, 2, 120, 48 + (i % 10)]);

      entries.push([entryHead(7, delta.length), Buffer.from(hashObject("blob", data), "hex"), deflateSync(delta)]);
    }

    const thin = pack(entries);

    assert.ok(thin.length < 4096);
    assert.equal((await repo.receive(thin, [], pushBudget(repo.limits))).unpack, "the request inflates to over 1024 MiB");
  });

  it("a fetch's pack is charged to its budget as it is read, though sent as stored: a 1 MiB blob doesn't fit 512 KiB", async () => {
    const repo = await newRepo();
    const { commit } = await repo.commit({ changes: { big: randomBytes(1 << 20) }, message: "big" }, callBudget(repo.limits));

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
    const repo = new Repository(memorySql(), { limits: { ...LIMITS, maxPushBytes: 1024 } });

    await repo.init({ defaultBranch: "main" });
    await assert.rejects(repo.commit({ changes: {}, message: "m".repeat(2048) }, callBudget(repo.limits)), LimitError);
    await assert.rejects(repo.commit({ changes: { a: "x" }, message: "m", author: { name: "n".repeat(600), email: "e" } }, callBudget(repo.limits)), LimitError);
    assert.equal((await repo.metrics()).objects, 0);
    await repo.commit({ changes: { a: "x" }, message: "m", author }, callBudget(repo.limits));
  });

  it("include-tag sends a tag of a tag, the inner one too, whatever the refs' order, as git's pack-objects does", async () => {
    for (const refs of [["refs/tags/outer"], ["refs/tags/a=outer", "refs/tags/b=v1"]]) {
      const git = source();

      git.run("-c", "advice.nestedTag=false", "tag", "-a", "outer", "-m", "outer", "v1");

      const [tip, v1, outer] = ["main", "v1", "outer"].map((r) => git.run("rev-parse", r));
      const repo = await newRepo();

      assert.ok((await push(git, repo, ["main", ...refs])).results.every((r) => r.ok));

      const stream = await repo.send([tip ?? ""], [], { ofs: true, thin: false, includeTag: true }, fetchBudget());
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

    for (let i = 0; i < 20; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) }, callBudget(repo.limits));

    assert.equal((await log(sql, "main", { offset: 9, limit: 1 }, budgetOf({ entries: 10 }))).length, 1);
    await assert.rejects(log(sql, "main", { offset: 15, limit: 1 }, budgetOf({ entries: 10 })), /over 10 tree entries or commits/);

    const t = performance.now();

    await assert.rejects(repo.read("main", `${"d/".repeat(8 << 20)}f`, callBudget(repo.limits)), InputError);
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

  it("refs are read a page at a time, each charged before more are read: a fetch with no haves reads none (it read all 10,001), one with a have at most one past its allowance", async () => {
    let rows = 0;
    const sql = spied(memorySql(), (q, r) => void (rows += q.includes("FROM refs") ? r.length : 0));
    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" }, callBudget(repo.limits));

    for (let i = 0; i < 10_000; i += 500) {
      await sql.execute(`INSERT INTO refs (name, oid) VALUES ${Array.from({ length: 500 }, (_, j) => `('refs/tags/t${i + j}', '${commit}')`).join(",")}`);
    }

    const none = budgetOf({ body: 0, lines: 0, commands: 0, objects: 0, inflate: 0, read: 0, special: 0, reach: 0, entries: 0, refs: 0 });

    rows = 0;
    assert.deepEqual(await repo.have([], none), []);
    assert.equal(rows, 0, "no have, no ref read");
    await assert.rejects(repo.have([commit], budgetOf({ refs: 100 })), /over 100 refs to read/);
    await assert.rejects(repo.refs(budgetOf({ refs: 10_000 })), /over 10000 refs to read/);
    assert.ok(rows <= 101 + 10_001, `${rows} rows`);
    assert.equal((await repo.refs(budgetOf({ refs: 10_001 }))).size, 10_001);
  });

  it("updateRefs charges every move as a push's ref update, before it looks at any: 1,000 deletions of absent refs are over 1 KiB, and nothing is read", async () => {
    let statements = 0;
    const sql = spied(memorySql(), () => void statements++);
    const repo = await newRepo(sql);
    const moves = Array.from({ length: 1000 }, (_, i) => ({ name: `refs/heads/no${i}`, expect: null, to: null }));

    statements = 0;
    await assert.rejects(repo.updateRefs(moves, budgetOf({ commands: 1024 })), /ref updates over 1 KiB/);
    assert.equal(statements, 0);
    assert.equal((await repo.updateRefs(moves.slice(0, 10), budgetOf({ commands: 1024 }))).results.length, 10);
  });

  it("a tree's entries are charged as they are parsed: a listing or a diff of a tree past the allowance is refused before the parser reaches its end", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const blob = await putObject(sql, "blob", Buffer.from("x"));
    // 20 entries, then bytes no tree entry is: only a parser that reads past the 10th meets them.
    const tree = await putObject(sql, "tree", Buffer.concat([encodeTree(Array.from({ length: 20 }, (_, i) => ({ mode: "100644", name: Buffer.from(`f${i}`), oid: blob }))), Buffer.from("junk")]));

    const commitOf = (t: string, parents: string[]) => {
      const c: Commit = { tree: t, parents, author: "t <t@t> 0 +0000", committer: "t <t@t> 0 +0000", message: "x\n" };

      return putObject(sql, "commit", encodeCommit(c));
    };

    const empty = await commitOf(await putObject(sql, "tree", encodeTree([])), []);
    const junk = await commitOf(tree, [empty]);

    await sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", junk);
    await sql.execute("DELETE FROM quarantine");

    await assert.rejects(repo.list("main", "", budgetOf({ entries: 10 })), /over 10 tree entries/);
    await assert.rejects(repo.readTree(tree, budgetOf({ entries: 10 })), /over 10 tree entries/);
    await assert.rejects(repo.diff(empty, junk, budgetOf({ entries: 10 })), /over 10 tree entries/);
  });

  it("a read at a branch looks up that ref alone and reads its tip once: three objects read, the commit, its tree and the file", async () => {
    let bodies = 0;
    let refScans = 0;

    const sql = spied(memorySql(), (q, rows) => {
      refScans += q.includes("SELECT name, oid FROM refs") ? 1 : 0;
      bodies += rows.filter((r) => q.includes("hex(z)") && r.zh !== null).length;
    });

    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" }, callBudget(repo.limits));

    await repo.updateRefs([{ name: "refs/heads/other", expect: null, to: commit }], callBudget(repo.limits));
    bodies = 0;
    refScans = 0;
    assert.equal(Buffer.from((await repo.read("main", "a", callBudget(repo.limits))) ?? "").toString(), "a");
    assert.equal(bodies, 3);
    assert.equal(refScans, 0);
  });
});
