// What a request reads is bounded by the request, whatever the repository holds (guarantees.md
// §2): its body, its negotiation, a fetch's planning and pack, and a diff.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { type Commit, TREE_MODE, encodeCommit, encodeTree } from "../src/format/objects.js";
import { NEGOTIATION_BYTES, gitHttp } from "../src/git-http.js";
import { RUN_BYTES } from "../src/reads.js";
import { Repository } from "../src/repository.js";
import { unreachable } from "../src/negotiation.js";
import type { Sql } from "../src/sql.js";
import { putObject } from "../src/storage.js";
import { budgetOf, newRepo } from "./repos.js";
import { counted, memorySql } from "./sqlite.js";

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

    assert.ok((await repo.updateRefs([{ name: "refs/heads/main", expect: null, to: merge }, ...tags])).results.every((r) => r.ok));

    const stored = (await sql.execute<{ n: number }>("SELECT sum(length(z)) AS n FROM objects"))[0]?.n ?? 0;

    reads.most = 0;
    assert.deepEqual(await repo.have([parents[0] ?? ""]), [parents[0]]);

    const pack = await repo.send([merge], [], { ofs: true, thin: false, includeTag: true });

    assert.ok(reads.most <= RUN_BYTES, `planning read ${reads.most} bytes in one query, of ${stored} stored`);

    for await (const c of pack.chunks) void c;

    assert.equal(pack.objects, 62);
    assert.ok("deleted" in (await repo.gc()));
    assert.ok(stored > 2 * RUN_BYTES && reads.most <= RUN_BYTES, `${reads.most} bytes in one query, of ${stored} stored`);
  });

  it("a want or have is looked for in at most REACH_BYTES of commits below the refs (one no ref reaches cost a walk of the whole history)", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    let tip = (await repo.commit({ changes: { a: "0" }, message: "0" })).commit;
    const first = tip;

    for (let i = 1; i < 200; i++) tip = (await repo.commit({ changes: { a: String(i) }, message: String(i) })).commit;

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

    await repo.updateRefs([{ name: "refs/heads/dag", expect: null, to: dag }]);

    const t = performance.now();
    const { commit } = await repo.commit({ branch: "dag", changes: { "note.txt": "x" }, message: "beside it" });
    const plain = (await repo.commit({ branch: "plain", changes: { f: "x" }, message: "plain" })).commit;

    assert.deepEqual(await repo.diff(dag, commit), [{ path: "note.txt", status: "added" }]);
    await assert.rejects(repo.diff(plain, commit), /over 250000 tree entries or commits to visit/);
    assert.ok(performance.now() - t < 5000, `${performance.now() - t} ms`);
  });

  it("a fetch's negotiation looks at its first 256 distinct haves: a real commit after them is ignored", async () => {
    const repo = await newRepo();
    const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" });
    const others = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(40, "0"));

    assert.deepEqual(await repo.have([...others, ...others, commit]), []);
    assert.deepEqual(await repo.have([...others.slice(1), commit]), [commit]);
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
});
