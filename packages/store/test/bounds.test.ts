import { RUN_BYTES } from "../src/limits.js";
import { gateOf } from "../src/sql.js";
import { Db } from "../src/db.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { randomBytes } from "node:crypto";
import { PushedObjects, storeOf } from "../src/connected.js";
import { LimitError } from "../src/errors.js";
import { type Want, checks } from "../src/format/checked.js";
import { type Commit, TREE_MODE, ZERO, encodeCommit, encodeTree } from "../src/format/objects.js";
import { DELIM, FLUSH, pkt } from "../src/format/requests.js";
import { gitHttp } from "../src/git-http.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { uploadPack } from "../src/git-http.js";
import { fetchMeter, unmetered } from "../src/meter.js";
import { objectProblem, specialFileProblem } from "./fsck-oracle.js";
import { dbOf, fetchInto, meterOf, newRepo, source, stored } from "./repos.js";
import { counted, memorySql, spied } from "./sqlite.js";

const WHO = "t <t@t> 0 +0000";

async function checkRoot(d: Db, root: Want, pushed?: PushedObjects) {
  const c = checks();

  try {
    return await d.transaction((tx) => c.check(storeOf(tx, pushed, new Map()), root, null));
  } finally {
    c.close();
  }
}

async function commitOf(sql: Sql, tree: string): Promise<string> {
  const c: Commit = { tree, parents: [], author: WHO, committer: WHO, message: "x\n" };

  return stored(sql, "commit", encodeCommit(c));
}

describe("CPU bounds", () => {
  it("a .gitmodules of one long section and many keys parses in linear time", { timeout: 20_000 }, () => {
    const blob = Buffer.from(`[submodule "${"a".repeat(1 << 18)}"]\n${"path=x\n".repeat(1 << 14)}`);

    assert.equal(specialFileProblem("gitmodules", blob), null);
    assert.match(specialFileProblem("gitmodules", Buffer.alloc((1 << 20) + 1, 0x20)) ?? "", /over 1 MiB/);
  });

  it("ls-refs with 30,000 refs and 30,000 prefixes compares each ref with one prefix", { timeout: 20_000 }, async () => {
    const sql = memorySql();
    const repo = new Repository(sql);

    await repo.init({ defaultBranch: "main" });

    for (let i = 0; i < 30_000; i++) await sql.execute("INSERT INTO refs (name, oid) VALUES (?, ?)", `refs/tags/t${i}`, "1".repeat(40));

    const prefixes = Array.from({ length: 30_000 }, (_, i) => pkt(`ref-prefix refs/heads/p${i}\n`));
    const body = Buffer.concat([pkt("command=ls-refs\n"), DELIM, ...prefixes, pkt("ref-prefix refs/tags/t2999\n"), FLUSH]);
    const res = await uploadPack(repo, body, "main", true, fetchMeter());
    const text = Buffer.from(await res.arrayBuffer()).toString("latin1");

    assert.deepEqual(text.match(/refs\/tags\/\S+/g), ["refs/tags/t2999", ...Array.from({ length: 10 }, (_, i) => `refs/tags/t2999${i}`)]);
  });

  it("a tree of 130,000 entries lands, is kept by gc and is sent", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const empty = await stored(sql, "tree", encodeTree([]));
    const names = Array.from({ length: 130_000 }, (_, i) => `d${String(i).padStart(6, "0")}`);
    const wide = await stored(sql, "tree", encodeTree(names.map((n) => ({ mode: TREE_MODE, name: Buffer.from(n), oid: empty }))));
    const tip = await commitOf(sql, wide);
    const { results } = await repo.updateRefs([{ name: "refs/heads/main", expect: null, to: tip }]);

    assert.ok(results[0]?.ok, JSON.stringify(results));
    assert.deepEqual(await repo.gc().then((g) => "deleted" in g && g.deleted), 0);
    assert.equal((await fetchInto(repo, [tip])).objects, 3);
  });

  it("a special file's verdict is kept: a blob checked once is never read again for it", async () => {
    let blobsRead = 0;
    const sql = spied(memorySql(), (q, rows) => void (blobsRead += rows.filter((r) => r.type === "blob" && Boolean(r.compressedHex)).length));
    const repo = await newRepo(sql);
    const blobs: string[] = [];

    for (let i = 0; i < 3; i++) blobs.push(await stored(sql, "blob", Buffer.from(`# ${i}\n${"*.x binary\n".repeat(1000)}`)));

    const moves = async (salt: string) => Promise.all(blobs.map(async (oid, i) => {
      const tree = encodeTree([{ mode: "100644", name: Buffer.from(".gitattributes"), oid }, { mode: "100644", name: Buffer.from(salt), oid }]);

      return { name: `refs/heads/${salt}${i}`, expect: null, to: await commitOf(sql, await stored(sql, "tree", tree)) };
    }));

    assert.ok((await repo.updateRefs(await moves("a"))).results.every((r) => r.ok));
    assert.equal(blobsRead, 3);
    assert.ok((await repo.updateRefs(await moves("b"))).results.every((r) => r.ok));
    assert.equal(blobsRead, 3, "each blob's verdict was kept");
  });

  it("a walk charges each object to its budget before it reads it: junk earlier pushes left behind one tree costs nothing to refuse", async () => {
    const { sql, reads } = counted(memorySql());

    await newRepo(sql);

    const junk: string[] = [];

    for (let i = 0; i < 8; i++) junk.push(await stored(sql, "tree", randomBytes(4 << 20)));

    const root = await stored(sql, "tree", encodeTree(junk.map((oid, i) => ({ mode: TREE_MODE, name: Buffer.from(`d${i}`), oid }))));
    const tip = await commitOf(sql, root);
    const walk = (bytes: number) => checkRoot(dbOf(sql, meterOf({ bytes })), { oid: tip, type: "commit" });

    reads.most = reads.total = 0;

    const refused = await walk(1 << 20);

    assert.ok(reads.total < 4096, `read ${reads.total} bytes to refuse it`);
    assert.match(refused.ok ? "" : refused.reason, /^the request inflates to over 1 MiB$/);
    assert.equal((await walk(64 << 20)).ok, false, "with the budget for it, the junk is read and refused as malformed");
    assert.ok(reads.most <= RUN_BYTES + (4 << 20), `${reads.most} bytes in one query`);
  });

  it("a commit's date of 16 million digits is refused in one pass", { timeout: 20_000 }, () => {
    const commit = Buffer.from(`tree ${"1".repeat(40)}\nauthor a <a> ${"9".repeat(16e6)} +0000\ncommitter a <a> 0 +0000\n\nx\n`);

    assert.equal(objectProblem("commit", commit), "date out of range");
  });

  it("a new ref's place is checked by lookups, not by reading every ref: 2,000 new among 30,000", async () => {
    let refRows = 0;
    const sql = spied(memorySql(), (q, rows) => void (refRows += q.includes("FROM refs") ? rows.length : 0));
    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" });

    await sql.execute("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30000) INSERT INTO refs SELECT 'refs/tags/x/' || i, ? FROM n", commit);

    refRows = 0;

    const { results } = await repo.updateRefs(Array.from({ length: 2000 }, (_, i) => ({ name: `refs/tags/y${i}`, expect: null, to: commit })));

    assert.ok(results.every((r) => r.ok));
    assert.equal(refRows, 0, "no ref was read: each move looked up its own name and its place, and found nothing");

    const clashes = await repo.updateRefs([
      { name: "refs/heads/main/b", expect: null, to: commit },
      { name: "refs/tags/x", expect: null, to: commit },
      { name: "refs/tags/x/1/2", expect: null, to: commit },
    ]);

    assert.deepEqual(clashes.results.map((r) => r.ok || r.reason), ["conflicts with refs/heads/main", "conflicts with refs/tags/x/1", "conflicts with refs/tags/x/1"]);

    const deep = `refs/tags/${"d/".repeat(2000)}e`;

    refRows = 0;
    assert.deepEqual((await repo.updateRefs([{ name: deep, expect: null, to: commit }, { name: deep.slice(0, 999), expect: null, to: commit }])).results.map((r) => r.ok || r.reason), [true, `conflicts with ${deep}`]);
    assert.ok(refRows <= 1, `${refRows} refs read for a name of 2,000 directories`);

    const replaced = await repo.updateRefs([{ name: "refs/heads/main", expect: commit, to: null }, { name: "refs/heads/main/b", expect: null, to: commit }]);

    assert.ok(replaced.results.every((r) => r.ok), "deletions go first");
  });

  it("a ref name over 4,096 bytes is refused before its place (20,000 directories) is looked up", async () => {
    let lookups = 0;
    const repo = await newRepo(spied(memorySql(), (q) => void (lookups += q.includes("FROM refs WHERE name IN") ? 1 : 0)));
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" });
    const { results } = await repo.updateRefs([{ name: `refs/tags/${"a/".repeat(20_000)}z`, expect: null, to: commit }]);

    assert.deepEqual(results.map((r) => r.ok || r.reason), ["invalid ref name"]);
    assert.equal(lookups, 1, "only the first commit's branch was looked up");
  });

  it("a ref name that is not well-formed, a lone surrogate in it, is refused in every mode, for a move and a commit's branch, and no ref is stored", async () => {
    const repo = await newRepo();
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" });
    const { results, moved } = await repo.updateRefs([{ name: "refs/heads/\uD800x", expect: null, to: commit }]);

    assert.deepEqual({ results: results.map((r) => r.ok || r.reason), moved }, { results: ["invalid ref name"], moved: [] });
    await assert.rejects(repo.commit({ branch: "\uDC00", changes: { b: "b" }, message: "b" }), /not a branch name/);
    assert.deepEqual([...(await repo.refs()).keys()], ["refs/heads/main"]);
  });

  it("a push's ref updates over its limit are refused as they are read, before anything is stored", async () => {
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 1 << 20, maxObjects: 10, maxFileBytes: 1 << 20, maxRefBytes: 4 << 10 } });

    await repo.init({ defaultBranch: "main" });

    const commands = Array.from({ length: 60 }, (_, i) => pkt(`${ZERO} ${"1".repeat(40)} refs/heads/b${i}${i ? "" : "\0report-status"}\n`));
    const request = new Request("http://x/r.git/git-receive-pack", { method: "POST", body: Buffer.concat([...commands, FLUSH]) });
    const { response, push } = await gitHttp(repo, request, { read: true, write: true });

    assert.match(Buffer.from(await response.arrayBuffer()).toString(), /^[0-9a-f]{4}unpack ref updates over 4 KiB\n0000$/);
    assert.equal(push?.results.length, 0, "no line per ref: the commands past the limit were never read");
    assert.equal((await repo.metrics()).objects, 0);
  });

  it("a commit over a push's size in all is refused before anything is written", async () => {
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 1 << 20, maxObjects: 10, maxFileBytes: 512 << 10, maxRefBytes: 1 << 20 } });

    await repo.init({ defaultBranch: "main" });
    await repo.commit({ changes: { a: "a" }, message: "first" });

    const third = "x".repeat(400 << 10);

    await assert.rejects(repo.commit({ changes: { a: third, b: third, c: third }, message: "1.2 MiB" }), LimitError);
    assert.equal((await repo.log("main", {})).length, 1);
  });

  it("a .gitattributes is bounded as git's fsck bounds it: 2 MiB of short lines lands (git reads up to 100 MiB), a line of 2,048 bytes is refused", async () => {
    const repo = await newRepo();

    await repo.commit({ changes: { ".gitattributes": "*.bin binary\n".repeat(160_000) }, message: "large" });
    await assert.rejects(repo.commit({ changes: { ".gitattributes": `${"x".repeat(2048)}\n` }, message: "long line" }), /too long lines/);
    await repo.commit({ changes: { ".gitattributes": `${"x".repeat(2047)}\n` }, message: "under it" });
  });

  it("a push's check walks what it holds of its own objects and reads back the rest: the same verdict, whatever it could hold", async () => {
    const git = source();
    const sql = memorySql();

    try {
      await newRepo(sql);

      const objects = git.objects();

      for (const [, o] of objects) await stored(sql, o.type, o.data);

      const tip = git.run("rev-parse", "main");
      const verdicts = [];

      for (const most of [0, 300, Infinity]) {
        const pushed = new PushedObjects(Infinity, most);

        for (const [oid, o] of objects) pushed.add(oid, o.type, o.data);

        let read = 0;
        const c = await checkRoot(dbOf(spied(sql, (_q, rows) => void (read += rows.filter((r) => r.compressedHex !== undefined && r.compressedHex !== null).length))), { oid: tip, type: "commit" }, pushed);

        assert.ok(c.ok);
        assert.equal(read > 0, most !== Infinity, `${read} bodies read back, holding ${most} bytes`);
        verdicts.push(c.ok && c.checked.toSorted());
      }

      assert.deepEqual(verdicts[0], verdicts[2]);
      assert.deepEqual(verdicts[1], verdicts[2]);
    } finally {
      git.remove();
    }
  });
});

it("unmetered database reads bind finite numbers", async () => {
  const inner = memorySql();
  const repo = await newRepo(inner);
  const { commit } = await repo.commit({ changes: { a: "a" }, message: "main" });

  const sql: Sql = {
    execute: (query, ...params) => {
      assert.ok(!params.includes(Infinity) && !params.includes(-Infinity) && !params.includes(NaN));

      return inner.execute(query, ...params);
    },
    transaction: (fn) => inner.transaction(fn),
  };

  const d = new Db(gateOf(sql), unmetered());

  assert.deepEqual(await d.ancestors([commit]), [commit]);
  assert.deepEqual(await d.object("2e65efe2a145dda7ee51d1741299f848e5bf752e"), { type: "blob", data: Buffer.from("a") });
  const [row] = await d.lookUp([commit]);

  assert.ok(row?.z);
});
