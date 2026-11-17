// What a request reads is bounded by the request, whatever the repository holds (guarantees.md
// §2): its body, its negotiation, a fetch's planning and pack, and a diff.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { callBudget, fetchBudget } from "../src/budget.js";
import { type Commit, TREE_MODE, encodeCommit, encodeTree } from "../src/format/objects.js";
import { NEGOTIATION_BYTES, gitHttp } from "../src/git-http.js";
import { RUN_BYTES } from "../src/reads.js";
import { Repository } from "../src/repository.js";
import { unreachable } from "../src/negotiation.js";
import type { Sql } from "../src/sql.js";
import { putObject } from "../src/storage.js";
import { budgetOf, newRepo } from "./repos.js";
import { counted, gated, memorySql, spied } from "./sqlite.js";

const WHO = "t <t@t> 0 +0000";

/** A request whose body is a stream: Node needs `duplex`, which the DOM's RequestInit doesn't declare. */
interface StreamInit extends RequestInit {
  duplex: "half";
}

/** A commit of `tree`, stored, not yet named by a ref. */
async function commitOf(sql: Sql, tree: string): Promise<string> {
  const c: Commit = { tree, parents: [], author: WHO, committer: WHO, message: "x\n" };

  return putObject(sql, "commit", encodeCommit(c));
}

describe("what a request reads", () => {
  it("a fetch, its planning and the walks before it read a run of objects at a time: a merge of 40 large commits, 20 large tags", async () => {
    const { sql, reads } = counted(memorySql());
    const repo = await newRepo(sql);
    const tree = await putObject(sql, "tree", encodeTree([]));
    const large = () => `${randomBytes(300 << 10).toString("base64")}\n`;
    const parents: string[] = [];

    for (let i = 0; i < 40; i++) parents.push(await putObject(sql, "commit", encodeCommit({ tree, parents: [], author: WHO, committer: WHO, message: large() })));

    const merge = await putObject(sql, "commit", encodeCommit({ tree, parents, author: WHO, committer: WHO, message: "merge\n" }));
    const tags = [];

    for (let i = 0; i < 20; i++) tags.push({ name: `refs/tags/t${i}`, expect: null, to: await putObject(sql, "tag", Buffer.from(`object ${merge}\ntype commit\ntag t${i}\ntagger ${WHO}\n\n${large()}`)) });

    assert.ok((await repo.updateRefs([{ name: "refs/heads/main", expect: null, to: merge }, ...tags], callBudget(repo.limits))).results.every((r) => r.ok));

    const stored = (await sql.execute<{ n: number }>("SELECT sum(length(z)) AS n FROM objects"))[0]?.n ?? 0;

    reads.most = 0;
    assert.deepEqual(await repo.have([parents[0] ?? ""], fetchBudget()), [parents[0]]);

    const pack = await repo.send([merge], [], { ofs: true, thin: false, includeTag: true }, fetchBudget());

    assert.ok(reads.most <= RUN_BYTES, `planning read ${reads.most} bytes in one query, of ${stored} stored`);

    for await (const c of pack.chunks) void c;

    assert.equal(pack.objects, 62);
    assert.ok("deleted" in (await repo.gc()));
    assert.ok(stored > 2 * RUN_BYTES && reads.most <= RUN_BYTES, `${reads.most} bytes in one query, of ${stored} stored`);
  });

  it("a want or have is looked for in at most REACH_BYTES of commits below the refs (one no ref reaches cost a walk of the whole history)", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    let tip = (await repo.commit({ changes: { a: "0" }, message: "0" }, callBudget(repo.limits))).commit;
    const first = tip;

    for (let i = 1; i < 200; i++) tip = (await repo.commit({ changes: { a: String(i) }, message: String(i) }, callBudget(repo.limits))).commit;

    // Reading every commit above the first finds it.
    const needed = (await sql.execute<{ n: number }>("SELECT sum(size) AS n FROM objects WHERE type = 'commit' AND oid <> ?", first))[0]?.n ?? 0;

    assert.equal(await unreachable(sql, [first], budgetOf({ reach: needed })), undefined, "within the bound: reached");
    assert.equal(await unreachable(sql, [first], budgetOf({ reach: needed - 1 })), first, "past it: not reached, though a ref reaches it");
    assert.equal(await unreachable(sql, [tip], budgetOf({ reach: 0 })), undefined, "a ref's own target costs nothing");
  });

  it("a diff of a tree naming one subtree twice at every level (2^30 paths) stops at 250,000 entries; one beside it is one file", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    let tree = await putObject(sql, "tree", encodeTree([{ mode: "100644", name: Buffer.from("f"), oid: await putObject(sql, "blob", Buffer.from("leaf\n")) }]));

    for (let i = 0; i < 30; i++) tree = await putObject(sql, "tree", encodeTree(["a", "b"].map((n) => ({ mode: TREE_MODE, name: Buffer.from(n), oid: tree }))));

    const dag = await commitOf(sql, tree);

    await repo.updateRefs([{ name: "refs/heads/dag", expect: null, to: dag }], callBudget(repo.limits));

    const t = performance.now();
    const { commit } = await repo.commit({ branch: "dag", changes: { "note.txt": "x" }, message: "beside it" }, callBudget(repo.limits));
    const plain = (await repo.commit({ branch: "plain", changes: { f: "x" }, message: "plain" }, callBudget(repo.limits))).commit;

    assert.deepEqual(await repo.diff(dag, commit, callBudget(repo.limits)), [{ path: "note.txt", status: "added" }]);
    await assert.rejects(repo.diff(plain, commit, callBudget(repo.limits)), /over 250000 tree entries or commits to visit/);
    assert.ok(performance.now() - t < 5000, `${performance.now() - t} ms`);
  });

  it("a fetch's negotiation looks at its first 256 distinct haves: a real commit after them is ignored", async () => {
    const repo = await newRepo();
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" }, callBudget(repo.limits));
    const others = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(40, "0"));

    assert.deepEqual(await repo.have([...others, ...others, commit], fetchBudget()), []);
    assert.deepEqual(await repo.have([...others.slice(1), commit], fetchBudget()), [commit]);
  });

  it("a body is read only with the access it needs, and then at most to its limit, again after gunzip", async () => {
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 1 << 20, maxObjects: 10, maxFileBytes: 1 << 20, maxRefBytes: 4 << 10 } });

    await repo.init({ defaultBranch: "main" });

    /** A request whose body is 64 MiB, counting what is pulled of it. */
    const endless = (path: string) => {
      const read = { bytes: 0 };

      const body = new ReadableStream<Uint8Array>({
        pull(ctl) {
          read.bytes += 64 << 10;

          // "0000…": a flush, then what a push's pack would be.
          ctl.enqueue(new Uint8Array(64 << 10).fill(0x30));

          if (read.bytes >= 64 << 20) ctl.close();
        },
      }, { highWaterMark: 0 });

      const init: StreamInit = { method: "POST", body, duplex: "half" };

      return { read, request: new Request(`http://x/r.git/${path}`, init) };
    };

    const answer = async (path: string, access: { read: boolean; write: boolean }) => {
      const { read, request } = endless(path);
      const { response } = await gitHttp(repo, request, access);

      return { status: response.status, read: read.bytes };
    };

    assert.deepEqual(await answer("git-receive-pack", { read: false, write: false }), { status: 401, read: 0 });
    assert.deepEqual(await answer("git-receive-pack", { read: true, write: false }), { status: 403, read: 0 });

    const push = await answer("git-receive-pack", { read: true, write: true });

    assert.ok(push.status === 200 && push.read <= (2 << 20) + (128 << 10), `a push read ${push.read} bytes, answered ${push.status}`);

    const fetch = await answer("git-upload-pack", { read: true, write: false });

    assert.ok(fetch.status === 413 && fetch.read <= NEGOTIATION_BYTES + (128 << 10), `a fetch read ${fetch.read} bytes`);

    const zipped = new Request("http://x/r.git/git-upload-pack", { method: "POST", body: gzipSync(Buffer.alloc(64 << 20)), headers: { "content-encoding": "gzip" } });

    assert.equal((await gitHttp(repo, zipped, { read: true, write: false })).response.status, 413, "64 MiB from 64 KiB of gzip");
  });
  it("a fetch's walk for a want no ref reaches holds no transaction: a commit lands while the walk is held", async () => {
    const g = gated(memorySql(), (q) => q.includes("o.type IN ('commit','tag')"));
    const repo = await newRepo(g.sql);
    const call = () => callBudget(repo.limits);

    for (let i = 0; i < 3; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) }, call());

    const gone = (await repo.commit({ branch: "gone", expect: null, changes: { g: "1" }, message: "gone" }, call())).commit;

    await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }], call());

    const fetching = repo.send([gone], [], { ofs: true, thin: false }, fetchBudget());

    await g.reached;

    let timer: NodeJS.Timeout | undefined;

    const landed = await Promise.race([
      repo.commit({ changes: { b: "while the fetch walks" }, message: "w" }, call()).then(() => true),
      new Promise<boolean>((resolve) => void (timer = setTimeout(() => resolve(false), 2000))),
    ]);

    clearTimeout(timer);
    g.release();
    assert.ok(landed, "the commit waited for the fetch's walk");
    await assert.rejects(fetching, /not our ref/);
  });

  it("a want that isn't a stored object is refused by one lookup: no ref or commit is read", async () => {
    let walked = 0;
    const sql = spied(memorySql(), (q) => void (walked += /FROM refs|o\.type IN/.test(q) ? 1 : 0));
    const repo = await newRepo(sql);

    await repo.commit({ changes: { a: "a" }, message: "a" }, callBudget(repo.limits));
    walked = 0;
    await assert.rejects(repo.send(["0123".repeat(10)], [], { ofs: true, thin: false }, fetchBudget()), /not our ref/);
    assert.equal(walked, 0);
  });

  it("a ref moved while a fetch looked for its want: it looks again, so a want a deleted branch and a gc took is not our ref, not an empty pack", async () => {
    const inner = memorySql();
    let before: (() => Promise<void>) | null = null;

    // Runs `before` right before the next transaction opens: the fetch's pin, once its walk found the want.
    const sql: Sql = {
      execute: (q, ...p) => inner.execute(q, ...p),
      transaction: async (fn) => {
        const f = before;

        before = null;
        await f?.();

        return inner.transaction(fn);
      },
    };

    const repo = await newRepo(sql);
    const call = () => callBudget(repo.limits);

    await repo.commit({ changes: { a: "main" }, message: "main" }, call());

    const x = (await repo.commit({ branch: "x", expect: null, changes: { x: "1" }, message: "x" }, call())).commit;
    const y = (await repo.commit({ branch: "x", changes: { x: "2" }, message: "y" }, call())).commit;

    before = async () => {
      await repo.updateRefs([{ name: "refs/heads/x", expect: y, to: null }], call());
      assert.ok("deleted" in (await repo.gc()));
    };

    await assert.rejects(repo.send([x], [], { ofs: true, thin: false }, fetchBudget()), /not our ref/);
  });
});
