import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { deflateSync, gzipSync } from "node:zlib";
import { InputError, LimitError } from "../src/errors.js";
import { listDir, readFile } from "../src/files.js";
import { hashObject } from "../src/format/addon.js";
import { type Commit, encodeCommit, encodeTree } from "../src/format/objects.js";
import { DELIM, FLUSH, pkt, readFetchV2, readPush } from "../src/format/requests.js";
import { gitHttp } from "../src/git-http.js";
import { diff, log } from "../src/history.js";
import { READ_BATCH_IDS } from "../src/limits.js";
import { pushMeter } from "../src/meter.js";
import { Repository } from "../src/repository.js";
import type { Limits } from "../src/seams.js";
import { blobEntry, entryHead, ingestBuffer, ofsBytes, pack, varint } from "./packs.js";
import { author, dbOf, meterOf, newRepo, push, source, stored, text } from "./repos.js";
import { counted, memorySql, spied } from "./sqlite.js";

it("rejects an inline lookup above its batch limit before issuing SQL", () => {
  let queries = 0;
  const db = dbOf(spied(memorySql(), () => { queries++; }));
  const oids = Array.from({ length: READ_BATCH_IDS + 1 }, (_, i) => i.toString(16).padStart(40, "0"));

  assert.throws(() => db.lookUp(oids), /one inline lookup takes at most 400 ids/);
  assert.equal(queries, 0);
});

const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
const ALL = { read: true, write: true };

const post = (service: string, body: Buffer, headers: Record<string, string> = {}) =>
  new Request(`http://x/r.git/${service}`, { method: "POST", body: new Uint8Array(body), headers });

const answer = async (repo: Repository, r: Request) => Buffer.from(await (await gitHttp(repo, r, ALL)).response.arrayBuffer()).toString("latin1");

async function countedRepo(limits: Limits = LIMITS) {
  const n = { statements: 0 };
  const sql = spied(memorySql(), () => void n.statements++);
  const repo = new Repository(sql, { limits });

  await repo.init({ defaultBranch: "main" });

  return { repo, sql, n };
}

const ingestAll = async (p: Buffer) => {
  const oids = new Set<string>();

  await ingestBuffer(p, async () => null, async (o) => void oids.add(o.oid), { maxObjectBytes: Infinity, maxObjects: Infinity }, meterOf());

  return oids;
};

describe("limits charged where bytes are read", () => {
  it("every stored byte a query returns was charged first: a push, a fetch, file reads, a log and a diff", async () => {
    const { sql, reads } = counted(memorySql());
    const repo = await newRepo(sql);
    const git = source();
    const allowance = 2 ** 40;
    const meter = meterOf({ bytes: allowance });
    const spent = () => allowance - meter.left("bytes");

    try {
      const main = git.run("rev-parse", "main");

      reads.total = 0;
      assert.ok((await repo.receive(git.pack(["main", "v1"]), [{ name: "refs/heads/main", expect: null, to: main }], meter)).results[0]?.ok);

      for await (const c of (await repo.send([main], [], { ofs: true, thin: false, includeTag: true }, meter)).chunks) void c;

      const d = dbOf(sql, meter);

      assert.equal(Buffer.from((await readFile(d, "main", "a/b/deep.txt")) ?? []).toString(), "deep\n");
      assert.equal((await log(d, "main", 10, 0)).length, 2);
      assert.deepEqual((await diff(d, git.run("rev-parse", "main~1"), main)).map((c) => c.path), ["README.md"]);
      assert.ok(reads.total > 0 && reads.total <= spent(), `${reads.total} bytes read, ${spent()} charged`);
    } finally {
      git.remove();
    }
  });

  it("pkt-lines are charged as they are read: a body of empty ones stops at the meter's items, or at a push's ref updates", async () => {
    const empty = (n: number) => Buffer.from("0004".repeat(n));
    const items = meterOf({ items: 10 });

    assert.throws(() => readFetchV2(empty(1000), items), /over 10 pkt-lines/);
    assert.equal(items.left("items"), 0, "ten lines read, the eleventh refused");

    const capped = meterOf();

    assert.throws(() => readPush(empty(1000), capped, 1024), /ref updates over 1 KiB/);
    assert.equal(capped.left("items"), Infinity, "refused by its offset");

    const repo = await newRepo();
    const mib = (n: number) => empty((n << 20) / 4);

    assert.match(await answer(repo, post("git-receive-pack", mib(16))), /^[0-9a-f]{4}unpack ref updates over 1024 KiB\n0000$/);
    assert.match(await answer(repo, post("git-receive-pack", gzipSync(mib(64)), { "content-encoding": "gzip" })), /^[0-9a-f]{4}unpack ref updates over 1024 KiB\n0000$/);
    assert.match(await answer(repo, post("git-upload-pack", gzipSync(mib(8)), { "content-encoding": "gzip", "git-protocol": "version=2" })), /ERR upload-pack: over 1048576 pkt-lines/);
    assert.equal((await gitHttp(repo, post("git-receive-pack", Buffer.from("000400040000")), ALL)).response.status, 400);
  });

  it("thin-pack bases are charged before they are read: 40 of 32 MiB from a 4 KiB pack are refused at 1 GiB", async () => {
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

  it("a fetch's pack is charged as it is read, though sent as stored: a 1 MiB blob doesn't fit 512 KiB", async () => {
    const repo = await newRepo();
    const { commit } = await repo.commit({ changes: { big: randomBytes(1 << 20) }, message: "big" });

    const drain = async (bytes: number) => {
      for await (const c of (await repo.send([commit], [], { ofs: true, thin: false }, meterOf({ bytes }))).chunks) void c;
    };

    await assert.rejects(drain(512 << 10), /inflates to over 0.5 MiB/);
    await drain(2 << 20);
  });

  it("delta results are charged before they are made: 35 deltas copying one 30 MiB base pass 1 GiB", async () => {
    const size = 30 << 20;
    const base = Buffer.alloc(size);
    const delta = Buffer.from([...varint(size), ...varint(size + 1), 0x80 | 0x40, 0xf0, 0x80 | 0x04 | 0x40, 0xf0, 0xf0, 1, 0x79]);
    const deltas = Array.from({ length: 35 }, () => [entryHead(7, delta.length), Buffer.from(hashObject("blob", base), "hex"), deflateSync(delta)]);

    await assert.rejects(ingestBuffer(pack([blobEntry(base), ...deltas]), async () => null, async () => {}, { maxObjectBytes: 32 << 20, maxObjects: 50_000 }, pushMeter()), (e) => e instanceof LimitError && e.message === "the request inflates to over 1024 MiB");
  });

  it("100 blobs of 30 MiB of zeros and a delta of each, pushed as git does: refused in the first pass at 1 GiB in the meter's words, nothing stored", async () => {
    const size = 30 << 20;
    const blob = blobEntry(Buffer.alloc(size));
    const delta = deflateSync(Buffer.from([...varint(size), 1, 1, 0x78]));
    const length = (entry: Buffer[]) => entry.reduce((n, b) => n + b.length, 0);
    const deltas: Buffer[][] = [];
    let at = 12 + 100 * length(blob);

    for (let i = 0; i < 100; i++) {
      const entry = [entryHead(6, 7), ofsBytes(at - (12 + i * length(blob))), delta];

      deltas.push(entry);
      at += length(entry);
    }

    const writes = { n: 0 };
    const repo = new Repository(spied(memorySql(), (q) => void (/^\s*insert/i.test(q) && writes.n++)), { limits: LIMITS });

    await repo.init({ defaultBranch: "main" });
    writes.n = 0;

    const command = pkt(`${"0".repeat(40)} ${hashObject("blob", Buffer.from("x"))} refs/heads/bases\0report-status\n`);
    const said = await answer(repo, post("git-receive-pack", Buffer.concat([command, FLUSH, pack([...Array(100).fill(blob), ...deltas])])));

    assert.deepEqual({ said, writes: writes.n }, {
      said: "0031unpack the request inflates to over 1024 MiB\n003eng refs/heads/bases the request inflates to over 1024 MiB\n0000",
      writes: 0,
    });
  });

  it("9 blobs of 30 MiB, each the base of a delta after all of them, are read back as their deltas come: the push lands, in git's report", async () => {
    const size = 30 << 20;
    const blobs = Array.from({ length: 9 }, (_, i) => blobEntry(Buffer.alloc(size, i)));
    const length = (entry: Buffer[]) => entry.reduce((n, b) => n + b.length, 0);
    const starts = blobs.map((_, i) => 12 + blobs.slice(0, i).reduce((n, b) => n + length(b), 0));
    const deltas: Buffer[][] = [];
    let at = 12 + blobs.reduce((n, b) => n + length(b), 0);

    for (const [i, start] of starts.entries()) {
      const entry = [entryHead(6, 7), ofsBytes(at - start), deflateSync(Buffer.from([...varint(size), 1, 1, 0x61 + i]))];

      deltas.push(entry);
      at += length(entry);
    }

    const repo = await newRepo();
    const a = hashObject("blob", Buffer.from("a"));
    const command = pkt(`${"0".repeat(40)} ${a} refs/tags/bases\0report-status\n`);
    const said = await answer(repo, post("git-receive-pack", Buffer.concat([command, FLUSH, pack([...blobs, ...deltas])])));

    assert.equal(said, `${pkt("unpack ok\n").toString()}${pkt("ok refs/tags/bases\n").toString()}0000`);
    assert.deepEqual(await repo.refs(), new Map([["refs/tags/bases", a]]));
  });

  it("maxPushInflatedBytes replaces a push's 1 GiB: a blob of 2 MiB is refused at 1 MiB over git HTTP and by receive, and lands at 4 MiB and without it", async () => {
    const blob = pack([blobEntry(Buffer.alloc(2 << 20))]);
    const oid = hashObject("blob", Buffer.alloc(2 << 20));
    const command = pkt(`${"0".repeat(40)} ${oid} refs/tags/big\0report-status\n`);
    const body = Buffer.concat([command, FLUSH, blob]);
    const small = (await countedRepo({ ...LIMITS, maxPushInflatedBytes: 1 << 20 })).repo;
    const plain = (await countedRepo()).repo;
    const larger = (await countedRepo({ ...LIMITS, maxPushInflatedBytes: 4 << 20 })).repo;

    assert.equal(await answer(small, post("git-receive-pack", body)), `${pkt("unpack the request inflates to over 1 MiB\n").toString()}${pkt("ng refs/tags/big the request inflates to over 1 MiB\n").toString()}0000`);
    assert.equal((await small.receive(blob, [])).unpack, "the request inflates to over 1 MiB");
    assert.equal(await answer(plain, post("git-receive-pack", body)), `${pkt("unpack ok\n").toString()}${pkt("ok refs/tags/big\n").toString()}0000`);
    assert.equal(await answer(larger, post("git-receive-pack", body)), `${pkt("unpack ok\n").toString()}${pkt("ok refs/tags/big\n").toString()}0000`);
  });

  it("a commit's message and author count toward its size: an empty commit or a one-byte file over a push's limit is refused", async () => {
    const repo = new Repository(memorySql(), { limits: { ...LIMITS, maxPushBytes: 1024 } });

    await repo.init({ defaultBranch: "main" });
    await assert.rejects(repo.commit({ changes: {}, message: "m".repeat(2048) }), LimitError);
    await assert.rejects(repo.commit({ changes: { a: "x" }, message: "m", author: { name: "n".repeat(600), email: "e" } }), LimitError);
    assert.equal((await repo.metrics()).objects, 0);
    await repo.commit({ changes: { a: "x" }, message: "m", author });
  });

  it("a commit is held to a push's objects, counting the distinct ones it makes: at the limit it lands, one more is refused with nothing written", async () => {
    const writes: string[] = [];
    const sql = spied(memorySql(), (q) => void (/^(INSERT|UPDATE|DELETE)/.test(q) && writes.push(q)));
    const limited = (maxObjects: number) => new Repository(sql, { limits: { ...LIMITS, maxObjects } });
    const over = (made: number, limit: number) => (e: Error) => e instanceof LimitError && e.message === `the commit makes ${made} objects, over the limit of ${limit} objects of a push`;
    const eight = { a: "1", b: "2", "d/c": "3", "d/e/f": "4" };

    await newRepo(sql);

    const outcomes = [];

    for (const [limit, changes] of [[8, eight], [2, { "p/q/r/s/t/u/v/w": null }], [3, { x: "same", y: "same" }], [2, { a: null, b: null, x: null, y: null, d: null }]] as const) {
      outcomes.push((await limited(limit).commit({ changes, message: "at the limit" })).moved.to === (await limited(limit).resolve("main")));
    }

    assert.deepEqual(outcomes, [true, true, true, true]);
    assert.deepEqual(await limited(2).list("main", ""), []);

    writes.length = 0;
    await assert.rejects(limited(8).commit({ changes: { ...eight, g: "5" }, message: "nine" }), over(9, 8));
    await assert.rejects(limited(3).commit({ changes: { x: "1", y: "2" }, message: "four" }), over(4, 3));
    await assert.rejects(limited(1).commit({ changes: { "p/q": null }, message: "two" }), over(2, 1));
    assert.deepEqual(writes, []);
  });

  it("the largest commit a push's objects allow lands within its edited trees' budget: 49,898 files in 100 directories, 50,000 objects", async () => {
    const repo = new Repository(memorySql(), { limits: LIMITS });

    await repo.init({ defaultBranch: "main" });

    const changes = Object.fromEntries(Array.from({ length: 49_898 }, (_, i) => [`d${i % 100}/f${i}`, String(i)]));

    await repo.commit({ changes, message: "50,000 objects" });
    assert.equal((await repo.metrics()).objects, 50_000);
  });

  it("a commit of 200,000 deletions, which main accepts, lands", async () => {
    const repo = await newRepo();

    await repo.commit({ changes: { ...Object.fromEntries(Array.from({ length: 199_999 }, (_, i) => [`p${i}`, null])), kept: "x" }, message: "200,000" });
    assert.equal(text(await repo.read("main", "kept")), "x");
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

    for (let i = 0; i < 5000; i++) await stored(sql, "blob", Buffer.from(`dead ${i}`));

    most = 0;

    const gc = await repo.gc();

    assert.ok("deleted" in gc && gc.deleted === 5000, JSON.stringify(gc));
    assert.ok(most <= 2000, `${most} rows in one query`);
  });

  it("a log's skip charges the commits it may pass before its query runs, and gives back what it did not pass: none selected with no room", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 5; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) });

    const runs = await Promise.all([[0, 3], [3, 3], [100, 3], [100, 10]].map(async ([items = 0, skip = 0]) => {
      const meter = meterOf({ items });
      const leftAsItRan: number[] = [];
      const watched = spied(sql, (q) => void (q.includes("max(n) AS n") && leftAsItRan.push(meter.left("items"))));
      const logged = await log(dbOf(watched, meter), "main", 1, skip).then((c) => c.length, (e: Error) => e.message);

      return { items, skip, leftAsItRan, logged, left: meter.left("items") };
    }));

    assert.deepEqual(runs, [
      { items: 0, skip: 3, leftAsItRan: [], logged: "over 0 pkt-lines, refs, tree entries or commits", left: 0 },
      { items: 3, skip: 3, leftAsItRan: [0], logged: "over 3 pkt-lines, refs, tree entries or commits", left: 0 },
      { items: 100, skip: 3, leftAsItRan: [97], logged: 1, left: 96 },
      { items: 100, skip: 10, leftAsItRan: [90], logged: 0, left: 95 },
    ]);
  });

  it("a log's page charges the commits it may select before its query runs, and refuses the page after the meter runs out", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 8; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) });

    const meter = meterOf({ items: 5 });
    const leftAsItRan: number[] = [];
    const watched = spied(sql, (q) => void (q.includes("WITH RECURSIVE page") && leftAsItRan.push(meter.left("items"))));
    const logged = await log(dbOf(watched, meter), "main", 10, 0).then((c) => c.length, (e: Error) => e.message);

    assert.deepEqual({ leftAsItRan, logged }, { leftAsItRan: [0], logged: "over 5 pkt-lines, refs, tree entries or commits" });
  });

  it("a log's walk, skipped commits too, is charged as items", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 20; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) });

    assert.equal((await log(dbOf(sql, meterOf({ items: 10 })), "main", 1, 9)).length, 1);
    await assert.rejects(log(dbOf(sql, meterOf({ items: 10 })), "main", 1, 15), /over 10 pkt-lines, refs, tree entries or commits/);
  });

  it("an entry a pack holds twice is held once as a delta base, two copies of 130 MiB within 256 MiB, and the pack is refused at its end as git index-pack --strict refuses it", async () => {
    const big = Buffer.alloc(130 << 20);
    const oid = hashObject("blob", big);
    const delta = Buffer.from([...varint(big.length), 1, 1, 120]);
    const twice = pack([blobEntry(big), blobEntry(big), [entryHead(7, delta.length), Buffer.from(oid, "hex"), deflateSync(delta)]]);

    await assert.rejects(
      ingestBuffer(twice, async () => null, async () => {}, { maxObjectBytes: Infinity, maxObjects: Infinity }, meterOf()),
      new RegExp(`: the object ${oid} appears twice in the pack$`),
    );
  });

  it("refs are read a page at a time, each charged before more are read: a fetch with no haves reads none, one with a have at most one past its allowance", async () => {
    let rows = 0;
    const sql = spied(memorySql(), (q, r) => void (rows += q.includes("FROM refs") ? r.length : 0));
    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" });

    for (let i = 0; i < 10_000; i += 500) {
      await sql.execute(`INSERT INTO refs (name, oid) VALUES ${Array.from({ length: 500 }, (_, j) => `('refs/tags/t${i + j}', '${commit}')`).join(",")}`);
    }

    rows = 0;
    assert.deepEqual(await repo.have([], meterOf({ bytes: 0, items: 0, reach: 0 })), []);
    assert.equal(rows, 0, "no have, no ref read");
    await assert.rejects(repo.have([commit], meterOf({ items: 100 })), /over 100 pkt-lines, refs/);
    await assert.rejects(repo.refs(meterOf({ items: 10_000 })), /over 10000 pkt-lines, refs/);
    assert.ok(rows <= 100 + 10_001, `${rows} rows`);
    assert.equal((await repo.refs(meterOf({ items: 10_001 }))).size, 10_001);
  });

  it("a tree's entries are charged as they are parsed: a listing or a diff of a tree past the meter is refused before the parser reaches its end", async () => {
    const sql = memorySql();
    await newRepo(sql);

    const blob = await stored(sql, "blob", Buffer.from("x"));
    const tree = await stored(sql, "tree", Buffer.concat([encodeTree(Array.from({ length: 20 }, (_, i) => ({ mode: "100644", name: Buffer.from(`f${i}`), oid: blob }))), Buffer.from("junk")]));

    const commitOf = (t: string, parents: string[]) => {
      const c: Commit = { tree: t, parents, author: "t <t@t> 0 +0000", committer: "t <t@t> 0 +0000", message: "x\n" };

      return stored(sql, "commit", encodeCommit(c));
    };

    const empty = await commitOf(await stored(sql, "tree", encodeTree([])), []);
    const junk = await commitOf(tree, [empty]);

    await sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", junk);
    await sql.execute("DELETE FROM quarantine");

    await assert.rejects(listDir(dbOf(sql, meterOf({ items: 10 })), "main", ""), /over 10 pkt-lines, refs, tree entries/);
    await assert.rejects(diff(dbOf(sql, meterOf({ items: 10 })), empty, junk), /over 10 pkt-lines, refs, tree entries/);
  });

  it("a read at a branch looks up that ref alone and reads its tip once: three objects read, the commit, its tree and the file", async () => {
    let bodies = 0;
    let refScans = 0;

    const sql = spied(memorySql(), (q, rows) => {
      refScans += q.includes("SELECT name, oid FROM refs") ? 1 : 0;
      bodies += rows.filter((r) => q.includes("AS compressedHex") && r.compressedHex !== null).length;
    });

    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" });

    await repo.updateRefs([{ name: "refs/heads/other", expect: null, to: commit }]);
    bodies = 0;
    refScans = 0;
    assert.equal(Buffer.from((await repo.read("main", "a")) ?? "").toString(), "a");
    assert.equal(bodies, 3);
    assert.equal(refScans, 0);
  });
});

describe("arguments checked at the door, before any work", () => {
  it("receive refuses more ref moves than a push may carry before a statement runs", async () => {
    const { repo, n } = await countedRepo({ ...LIMITS, maxRefBytes: 1024 });
    const moves = Array.from({ length: 13 }, (_, i) => ({ name: `refs/heads/no${i}`, expect: null, to: null }));

    n.statements = 0;
    await assert.rejects(repo.receive(Buffer.alloc(0), moves), /ref updates over 1 KiB/);
    await assert.rejects(repo.updateRefs(moves), /ref updates over 1 KiB/);
    assert.equal(n.statements, 0);
    assert.equal((await repo.receive(Buffer.alloc(0), moves.slice(0, 10))).results.length, 10);
    await assert.rejects(repo.updateRefs([{ name: "refs/heads/x", expect: null, to: "not an id" }]), InputError);
  });

  it("a path or a ref over 4,096 bytes is refused before a statement runs, however shallow; one at the limit is read", async () => {
    const { repo, n } = await countedRepo();
    const path = (bytes: number) => `${"d/".repeat((bytes - 2) / 2)}ff`;

    await repo.commit({ changes: { [path(4096)]: "at the limit" }, message: "m" });
    assert.equal(Buffer.from((await repo.read("main", path(4096))) ?? []).toString(), "at the limit");

    n.statements = 0;

    for (const call of [
      () => repo.read("main", "a".repeat(2 << 20)),
      () => repo.stat("main", "a".repeat(4097)),
      () => repo.list("main", "é".repeat(2049)),
      () => repo.read("x".repeat(4097), "a"),
      () => repo.log("main".repeat(2000)),
      () => repo.commit({ changes: { [path(4098)]: "x" }, message: "m" }),
      () => repo.commit({ changes: { [`${"d/".repeat(8 << 20)}f`]: "x" }, message: "m" }),
      () => repo.readBlob("z".repeat(40)),
      () => repo.readCommit("a".repeat(1 << 20)),
    ]) await assert.rejects(call(), InputError);

    assert.equal(n.statements, 0);
  });

  it("a file over 64 MiB is refused by readBlob and read from its stored size, never inflated; the rest of the repo reads", async () => {
    const repo = new Repository(memorySql());
    const big = Buffer.alloc((64 << 20) + 1);
    const blob = hashObject("blob", big);
    const tree = encodeTree([{ mode: "100644", name: Buffer.from("big"), oid: blob }, { mode: "100644", name: Buffer.from("small"), oid: hashObject("blob", Buffer.from("s")) }]);
    const person = "a <a@a> 0 +0000";
    const commit = encodeCommit({ tree: hashObject("tree", tree), parents: [], author: person, committer: person, message: "m\n" });
    const entries = [blobEntry(big), blobEntry(Buffer.from("s")), [entryHead(2, tree.length), deflateSync(tree)], [entryHead(1, commit.length), deflateSync(commit)]];

    await repo.init({ defaultBranch: "main" });
    await repo.receive(pack(entries), [{ name: "refs/heads/main", expect: null, to: hashObject("commit", commit) }]);

    await assert.rejects(repo.readBlob(blob), LimitError);
    await assert.rejects(repo.read("main", "big"), LimitError);
    assert.equal(Buffer.from((await repo.read("main", "small")) ?? []).toString(), "s");
  });

  it("the file API writes no file it cannot read back: one of 32 MiB that does not compress reads as written, one byte more is refused at commit whatever the host's limits", async () => {
    const repo = new Repository(memorySql());
    const largest = randomBytes(32 << 20);

    await repo.init({ defaultBranch: "main" });
    await repo.commit({ changes: { f: largest }, message: "largest" });
    assert.ok(largest.equals((await repo.read("main", "f")) ?? Buffer.alloc(0)));

    const before = await repo.metrics();
    const over = (e: Error) => e instanceof LimitError && e.message === "g is over the limit of 32 MiB per file";

    await assert.rejects(repo.commit({ changes: { g: Buffer.concat([largest, Buffer.from("x")]) }, message: "over" }), over);
    assert.deepEqual(await repo.metrics(), before);
  });

  it("the commits a log returns are held to 64 MiB together; the ones its offset skips are not", async () => {
    const repo = new Repository(memorySql());

    await repo.init({ defaultBranch: "main" });

    for (const n of ["1", "2", "3"]) await repo.commit({ changes: { f: n }, message: "m".repeat(30 << 20) });

    await repo.commit({ changes: { f: "4" }, message: "small" });

    await assert.rejects(repo.log("main", { limit: 4 }), LimitError);
    assert.equal((await repo.log("main", { limit: 2 })).length, 2);
    assert.equal((await repo.log("main", { limit: 1, offset: 3 })).length, 1);
  });

  it("a protocol-v2 advertisement reads no ref; v0's lists them", async () => {
    const { repo, sql } = await countedRepo();
    let refReads = 0;
    const spy = spied(sql, (q) => void (refReads += q.includes("FROM refs") ? 1 : 0));
    const watched = new Repository(spy, { limits: LIMITS });
    const get = (v2: boolean) => new Request("http://x/r.git/info/refs?service=git-upload-pack", { headers: v2 ? { "git-protocol": "version=2" } : {} });

    await repo.commit({ changes: { a: "a" }, message: "a" });
    assert.match(await answer(watched, get(true)), /version 2/);
    assert.equal(refReads, 0);
    assert.match(await answer(watched, get(false)), /refs\/heads\/main/);
    assert.ok(refReads > 0);
  });

  it("pkt() refuses a payload over 65,516 bytes", () => {
    assert.equal(pkt(Buffer.alloc(65516)).length, 65520);
    assert.throws(() => pkt(Buffer.alloc(65517)), /over 65516/);
  });

  it("a want of 60,000 hex digits, a commit's id first: git and grove read its first 40 and send the commit", async () => {
    const git = source();

    try {
      const repo = await newRepo();
      const commit = git.run("rev-parse", "main");

      await push(git, repo, ["main"]);

      const body = Buffer.concat([pkt("command=fetch\n"), DELIM, pkt(`want ${commit}${"a".repeat(59_960)}\n`), pkt("done\n"), FLUSH]);
      const got = await answer(repo, post("git-upload-pack", body, { "git-protocol": "version=2" }));
      const env = { ...process.env, GIT_PROTOCOL: "version=2", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
      const theirs = spawnSync("git", ["upload-pack", "--stateless-rpc", "."], { cwd: git.dir, env, input: body, maxBuffer: 64 << 20 });

      assert.equal(theirs.status, 0);
      assert.ok(theirs.stdout.includes("packfile\n"), "git sends the commit");
      assert.ok(got.includes("packfile\n"), got.slice(0, 200));
    } finally {
      git.remove();
    }
  });
});
