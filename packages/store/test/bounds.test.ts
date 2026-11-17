// What a request makes grove do is bounded by the request: each test is a case that took seconds
// or threw before its bound (guarantees.md §2).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { randomBytes } from "node:crypto";
import { callBudget, fetchBudget } from "../src/budget.js";
import { checkConnected } from "../src/connected.js";
import { InputError, LimitError } from "../src/errors.js";
import { type Commit, TREE_MODE, ZERO, encodeCommit, encodeTree } from "../src/format/objects.js";
import { fsckObject } from "../src/format/fsck.js";
import { specialFileProblem } from "../src/format/gitmodules.js";
import { DELIM, FLUSH, pkt } from "../src/format/pktline.js";
import { gitHttp } from "../src/git-http.js";
import { RUN_BYTES } from "../src/reads.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { putObject } from "../src/storage.js";
import { uploadPack } from "../src/upload-pack.js";
import { budgetOf, fetchInto, newRepo } from "./repos.js";
import { counted, memorySql } from "./sqlite.js";

const WHO = "t <t@t> 0 +0000";

/** A commit of `tree`, stored, not yet named by a ref. */
async function commitOf(sql: Sql, tree: string): Promise<string> {
  const c: Commit = { tree, parents: [], author: WHO, committer: WHO, message: "x\n" };

  return putObject(sql, "commit", encodeCommit(c));
}

const timed = (f: () => void) => {
  const t = performance.now();

  f();

  return performance.now() - t;
};

describe("CPU bounds", () => {
  it("a .gitmodules of one long section and many keys parses in linear time (it took 17 s)", () => {
    const blob = Buffer.from(`[submodule "${"a".repeat(1 << 18)}"]\n${"path=x\n".repeat(1 << 14)}`);

    assert.ok(timed(() => assert.equal(specialFileProblem("gitmodules", blob), null)) < 1000);
    assert.match(specialFileProblem("gitmodules", Buffer.alloc((1 << 20) + 1, 0x20)) ?? "", /over 1 MiB/);
  });

  it("ls-refs with 30,000 refs and 30,000 prefixes compares each ref with one prefix (it took seconds)", async () => {
    const sql = memorySql();
    const repo = new Repository(sql);

    await repo.init({ defaultBranch: "main" });

    for (let i = 0; i < 30_000; i++) await sql.execute("INSERT INTO refs (name, oid) VALUES (?, ?)", `refs/tags/t${i}`, "1".repeat(40));

    const prefixes = Array.from({ length: 30_000 }, (_, i) => pkt(`ref-prefix refs/heads/p${i}\n`));
    const body = Buffer.concat([pkt("command=ls-refs\n"), DELIM, ...prefixes, pkt("ref-prefix refs/tags/t2999\n"), FLUSH]);
    const t = performance.now();
    const res = await uploadPack(repo, body, "main", true, fetchBudget());
    const text = Buffer.from(await res.arrayBuffer()).toString("latin1");

    assert.ok(performance.now() - t < 1000, `${performance.now() - t} ms`);
    assert.deepEqual(text.match(/refs\/tags\/\S+/g), ["refs/tags/t2999", ...Array.from({ length: 10 }, (_, i) => `refs/tags/t2999${i}`)]);
  });

  it("a tree of 130,000 entries lands, is collected around and is sent (it threw: too many arguments)", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const empty = await putObject(sql, "tree", encodeTree([]));
    const names = Array.from({ length: 130_000 }, (_, i) => `d${String(i).padStart(6, "0")}`);
    const wide = await putObject(sql, "tree", encodeTree(names.map((n) => ({ mode: TREE_MODE, name: Buffer.from(n), oid: empty }))));
    const tip = await commitOf(sql, wide);
    const { results } = await repo.updateRefs([{ name: "refs/heads/main", expect: null, to: tip }], callBudget(repo.limits));

    assert.ok(results[0]?.ok, JSON.stringify(results));
    assert.deepEqual(await repo.gc().then((g) => "deleted" in g && g.deleted), 0);
    assert.equal((await fetchInto(repo, [tip])).objects, 3);
  });

  it("a ref move checks at most 64 MiB of special files not checked before; one checked before costs nothing", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const blobs: string[] = [];

    for (let i = 0; i < 3; i++) blobs.push(await putObject(sql, "blob", Buffer.from(`# ${i}\n${"*.x binary\n".repeat(Math.ceil((25 << 20) / 11))}`)));

    // New trees each time (a tree out of quarantine isn't walked again), naming the same blobs.
    const moves = async (salt: string, which: string[]) => Promise.all(which.map(async (oid, i) => {
      const tree = encodeTree([{ mode: "100644", name: Buffer.from(".gitattributes"), oid }, { mode: "100644", name: Buffer.from(salt), oid }]);

      return { name: `refs/heads/${salt}${i}`, expect: null, to: await commitOf(sql, await putObject(sql, "tree", tree)) };
    }));

    const first = await repo.updateRefs(await moves("a", blobs), callBudget(repo.limits));

    assert.match(first.results.map((r) => r.ok || r.reason).join(), /^true,true,over 64 MiB of .gitmodules and .gitattributes to check$/);
    await repo.updateRefs(await moves("b", blobs.slice(2)), callBudget(repo.limits));

    const t = performance.now();
    const again = await repo.updateRefs(await moves("c", blobs), callBudget(repo.limits));

    assert.deepEqual(again.results.map((r) => r.ok), [true, true, true], "each blob's verdict was kept");
    assert.ok(performance.now() - t < 1000);
  });

  it("a walk charges each object to its budget before it reads it: junk earlier pushes left behind one tree costs nothing to refuse", async () => {
    const { sql, reads } = counted(memorySql());

    await newRepo(sql);

    // As refused pushes leave them in quarantine: incompressible "trees", named by one root tree.
    const junk: string[] = [];

    for (let i = 0; i < 8; i++) junk.push(await putObject(sql, "tree", randomBytes(4 << 20)));

    const root = await putObject(sql, "tree", encodeTree(junk.map((oid, i) => ({ mode: TREE_MODE, name: Buffer.from(`d${i}`), oid }))));
    const tip = await commitOf(sql, root);
    const walk = (inflate: number) => checkConnected(sql, [{ oid: tip, type: "commit" }], { budget: budgetOf({ inflate }) });

    reads.most = reads.total = 0;

    const refused = await walk(1 << 20);

    assert.ok(reads.total < 4096, `read ${reads.total} bytes to refuse it (it read all 32 MiB in one query)`);
    assert.match(refused.ok ? "" : refused.reason, /^the request inflates to over 1 MiB$/);
    assert.equal((await walk(64 << 20)).ok, false, "with the budget for it, the junk is read and refused as malformed");
    assert.ok(reads.most <= RUN_BYTES + (4 << 20), `${reads.most} bytes in one query`);
  });

  it("a commit's date of 16 million digits is refused in one pass (it took 2 s)", () => {
    const commit = Buffer.from(`tree ${"1".repeat(40)}\nauthor a <a> ${"9".repeat(16e6)} +0000\ncommitter a <a> 0 +0000\n\nx\n`);

    assert.ok(timed(() => assert.equal(fsckObject("commit", commit), "date out of range")) < 200);
  });

  it("a new ref's place is checked by lookups, not by reading every ref: 2,000 new among 30,000 (it took seconds)", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" }, callBudget(repo.limits));

    await sql.execute("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30000) INSERT INTO refs SELECT 'refs/tags/x/' || i, ? FROM n", commit);

    const t = performance.now();
    const { results } = await repo.updateRefs(Array.from({ length: 2000 }, (_, i) => ({ name: `refs/tags/y${i}`, expect: null, to: commit })), callBudget(repo.limits));

    assert.ok(results.every((r) => r.ok));
    assert.ok(performance.now() - t < 2000, `${performance.now() - t} ms`);

    const clashes = await repo.updateRefs([
      { name: "refs/heads/main/b", expect: null, to: commit },
      { name: "refs/tags/x", expect: null, to: commit },
      { name: "refs/tags/x/1/2", expect: null, to: commit },
    ], callBudget(repo.limits));

    assert.deepEqual(clashes.results.map((r) => r.ok || r.reason), ["conflicts with refs/heads/main", "conflicts with refs/tags/x/1", "conflicts with refs/tags/x/1"]);

    const replaced = await repo.updateRefs([{ name: "refs/heads/main", expect: commit, to: null }, { name: "refs/heads/main/b", expect: null, to: commit }], callBudget(repo.limits));

    assert.ok(replaced.results.every((r) => r.ok), "deletions go first");
  });

  it("a ref name over 4,096 bytes is refused before its place is looked up (20,000 directories took O(n^2))", async () => {
    const repo = await newRepo();
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" }, callBudget(repo.limits));
    const t = performance.now();
    const { results } = await repo.updateRefs([{ name: `refs/tags/${"a/".repeat(20_000)}z`, expect: null, to: commit }], callBudget(repo.limits));

    assert.deepEqual(results.map((r) => r.ok || r.reason), ["invalid ref name"]);
    assert.ok(performance.now() - t < 100, `${performance.now() - t} ms`);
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

  it("a commit's paths deeper than 2,048 directories (counted before they are split), or over a push's size in all, are refused before anything is written", async () => {
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 1 << 20, maxObjects: 10, maxFileBytes: 512 << 10, maxRefBytes: 1 << 20 } });

    await repo.init({ defaultBranch: "main" });

    const deep = (n: number) => `${"d/".repeat(n)}f`;

    await repo.commit({ changes: { [deep(2048)]: "at git's depth" }, message: "deep" }, callBudget(repo.limits));
    assert.equal(Buffer.from((await repo.read("main", deep(2048), callBudget(repo.limits))) ?? []).toString(), "at git's depth");
    await assert.rejects(repo.commit({ changes: { [deep(20_000)]: "x" }, message: "deeper" }, callBudget(repo.limits)), InputError);

    // Refused before it is split: 8 million directories made 8 million strings first.
    const t = performance.now();

    await assert.rejects(repo.commit({ changes: { [deep(8 << 20)]: "x" }, message: "far deeper" }, callBudget(repo.limits)), /over 2048 directories deep/);
    assert.ok(performance.now() - t < 200, `${performance.now() - t} ms`);

    const third = "x".repeat(400 << 10);

    await assert.rejects(repo.commit({ changes: { a: third, b: third, c: third }, message: "1.2 MiB" }, callBudget(repo.limits)), LimitError);
    assert.equal((await repo.log("main", {}, callBudget(repo.limits))).length, 1);
  });
  it("a .gitattributes is bounded as git's fsck bounds it: 2 MiB of short lines lands (git reads up to 100 MiB), a line of 2,048 bytes is refused", async () => {
    const repo = await newRepo();

    await repo.commit({ changes: { ".gitattributes": "*.bin binary\n".repeat(160_000) }, message: "large" }, callBudget(repo.limits));
    await assert.rejects(repo.commit({ changes: { ".gitattributes": `${"x".repeat(2048)}\n` }, message: "long line" }, callBudget(repo.limits)), /too long lines/);
    await repo.commit({ changes: { ".gitattributes": `${"x".repeat(2047)}\n` }, message: "under it" }, callBudget(repo.limits));
  });
});
