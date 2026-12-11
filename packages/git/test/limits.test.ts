import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { deflateSync, gzipSync } from "node:zlib";
import { type Limits, Repository } from "grove-store";
import { blobEntry, entryHead, hashObject, memorySql, meterOf, newRepo, ofsBytes, pack, push, source, spied, varint } from "grove-store/testing";
import { DELIM, FLUSH, pkt, readFetchV2, readPush } from "grove-store/transport";
import { gitHttp } from "../src/git-http.js";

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

describe("limits charged where bytes are read", () => {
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
});

describe("arguments checked at the door, before any work", () => {
  it("a protocol-v2 advertisement reads no ref; v0's lists them", async () => {
    const { repo, sql } = await countedRepo();
    let refReads = 0;
    const spy = spied(sql, (q) => void (refReads += q.includes("FROM refs") ? 1 : 0));
    const watched = new Repository(spy, { limits: LIMITS });
    const get = (v2: boolean) => new Request("http://x/r.git/info/refs?service=git-upload-pack", { headers: v2 ? { "git-protocol": "version=2" } : {} });

    await repo.commit({ expect: "any", changes: { a: "a" }, message: "a" });
    assert.match(await answer(watched, get(true)), /version 2/);
    assert.equal(refReads, 0);
    assert.match(await answer(watched, get(false)), /refs\/heads\/main/);
    assert.ok(refReads > 0);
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
