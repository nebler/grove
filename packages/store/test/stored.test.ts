import assert from "node:assert/strict";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";
import { describe, it } from "node:test";
import { hashObject } from "../src/format/addon.js";
import { ingestPack } from "../src/format/ingest.js";
import { gitHttp } from "../src/git-http.js";
import { UNSTORED } from "../src/receive.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { blobEntry, entryHead, pack } from "./packs.js";
import { fetchInto, meterOf, newRepo, text } from "./repos.js";
import { memorySql } from "./sqlite.js";

const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

async function served(repo: Repository): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];

    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const headers = new Headers();

      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);

      const init: RequestInit = req.method === "POST" ? { method: "POST", headers, body: Buffer.concat(parts) } : { method: req.method ?? "GET", headers };

      void gitHttp(repo, new Request(`http://localhost${req.url ?? "/"}`, init), { read: true, write: true }).then(async ({ response }) => {
        res.writeHead(response.status, Object.fromEntries(response.headers));

        if (response.body) for await (const chunk of response.body) res.write(chunk);

        res.end();
      });
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  // SAFETY: a TCP server's address is an AddressInfo once it listens.
  const { port } = server.address() as AddressInfo;

  return { url: `http://127.0.0.1:${port}/ns/repo.git`, server };
}

async function storedPacks(sql: Sql): Promise<{ state: string; bytes: Buffer }[]> {
  const packs = await sql.execute<{ id: number; state: string }>("SELECT id, state FROM packs ORDER BY id");
  const out: { state: string; bytes: Buffer }[] = [];

  for (const p of packs) {
    const chunks = await sql.execute<{ hex: string }>("SELECT hex(z) AS hex FROM pack_chunks WHERE pack = ? ORDER BY seq", p.id);

    out.push({ state: p.state, bytes: Buffer.concat(chunks.map((c) => Buffer.from(c.hex, "hex"))) });
  }

  return out;
}

function judged(git: Git, packs: { bytes: Buffer }[]): void {
  for (const p of packs) git.bytes(p.bytes, "index-pack", "--strict", "--stdin", "--fix-thin");
}

const lines = (n: number, last: string) => `${Array.from({ length: n }, (_, i) => `line ${i} of a file that grows a little each commit`).join("\n")}\n${last}\n`;

function version(i: number): string {
  const text = Array.from({ length: 3000 + 40 * i }, (_, k) => `line ${k} of a file whose lines are edited one at a time`);

  for (let j = 0; j <= i; j++) text[j * 250] = `edited in version ${j}`;

  return `${text.join("\n")}\n`;
}

function chains(git: Git, packed: Buffer): Map<string, string> {
  const other = new Git();

  try {
    other.write("p.pack", packed);
    other.run("index-pack", `${other.dir}/p.pack`);

    const bases = new Map<string, string>();

    for (const l of other.run("verify-pack", "-v", `${other.dir}/p.idx`).split("\n")) {
      const [id, , , , , , base] = l.split(/\s+/);

      if (id && base && /^[0-9a-f]{40}$/.test(base)) bases.set(id, base);
    }

    return bases;
  } finally {
    other.remove();
  }
}

describe("pushes stored as packs", () => {
  it("every pack a push stores is the pack git sent, byte for byte, and git index-pack --strict accepts it", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      for (let i = 0; i < 5; i++) {
        git.write("big.txt", lines(200 + i, `v${i}`));
        git.commit(`c${i}`);
      }

      const sent = git.pack(["main"], "--delta-base-offset");
      const r = await repo.receive(sent, [{ name: "refs/heads/main", expect: null, to: git.run("rev-parse", "main") }]);

      assert.equal(r.unpack, "ok");

      const packs = await storedPacks(sql);

      assert.deepEqual(packs.map((p) => p.state), ["live"]);
      assert.ok(packs[0]?.bytes.equals(sent));
      judged(git, packs);
    } finally {
      git.remove();
    }
  });

  it("an object only an unfinished push holds is seen by nobody else: a thin push leaning on it is refused, a file-API commit of it stores its own copy, and once that push has died and gc has run every ref is whole", async () => {
    const git = new Git();
    const sql = memorySql();
    const held = Promise.withResolvers<void>();
    let pause = true;

    const repo = new Repository(sql, { limits: LIMITS, hooks: { beforeRefUpdate: async () => {
      if (!pause) return;

      pause = false;
      held.resolve();
      await new Promise<never>(() => {});
    } } });

    await repo.init({ defaultBranch: "main" });

    try {
      const content = lines(400, "first");

      git.write("big.txt", content);

      const first = git.commit("first");

      git.write("big.txt", lines(401, "other"));

      const other = git.commit("other");
      const thin = git.pack([other, `^${first}`], "--thin", "--delta-base-offset");
      const fresh = new Git();

      try {
        assert.throws(() => fresh.bytes(thin, "index-pack", "--stdin"), "the pack leans on a base outside it");
      } finally {
        fresh.remove();
      }

      void repo.receive(git.pack([first], "--delta-base-offset"), [{ name: "refs/heads/first", expect: null, to: first }]);
      await held.promise;
      judged(git, await storedPacks(sql));

      const leaning = await repo.receive(thin, [{ name: "refs/heads/other", expect: null, to: other }]);

      assert.equal(leaning.results[0]?.ok, false);

      const { commit } = await repo.commit({ branch: "file", expect: null, changes: { "big.txt": content }, message: "the same file" });
      const restarted = new Repository(sql, { limits: LIMITS });

      assert.equal(await restarted.needsGc(), true);
      assert.ok("deleted" in (await restarted.gc()));
      assert.deepEqual([...(await restarted.refs()).keys()], ["refs/heads/file"]);
      assert.equal(text(await restarted.read("file", "big.txt")), content);

      const clone = new Git();

      try {
        clone.bytes((await fetchInto(restarted, [commit])).pack, "index-pack", "--strict", "--stdin");
        clone.run("update-ref", "refs/heads/main", commit);
        clone.run("fsck", "--full", "--strict", "--no-dangling");
      } finally {
        clone.remove();
      }
    } finally {
      git.remove();
    }
  });

  it("amended, force-pushed and collected: every live object whose delta chain passes a dead one, however far down, is stored whole first, and git clones and reads all of history", async () => {
    const work = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { url, server } = await served(repo);

    try {
      for (let i = 0; i < 12; i++) {
        work.write("big.txt", version(i));
        work.commit(`c${i}`);
      }

      await work.runAsync("push", "-q", url, "main");

      const dead = work.run("rev-parse", "main:big.txt");

      work.write("big.txt", version(0));
      work.run("commit", "-q", "-a", "--amend", "-m", "amended");
      await work.runAsync("push", "-q", "--force", url, "main");

      const [firstPack] = await storedPacks(sql);
      const bases = chains(work, firstPack?.bytes ?? Buffer.alloc(0));

      const throughDead = [...bases.keys()].filter((id) => {
        let steps = 0;

        for (let at = bases.get(id); at !== undefined; at = bases.get(at)) {
          steps++;

          if (at === dead) return steps >= 2;
        }

        return false;
      });

      assert.ok(throughDead.length > 0, "git deltified an older version two steps below the amended one");

      const gc = await repo.gc();

      assert.ok("deleted" in gc && gc.deleted > 0, JSON.stringify(gc));
      judged(work, await storedPacks(sql));

      for (let k = 0; k < 12; k++) {
        const commit = work.run("rev-parse", `main~${k}`);

        assert.equal(text(await repo.read(commit, "big.txt")), work.bytes(Buffer.alloc(0), "show", `${commit}:big.txt`).toString(), `main~${k}`);
      }

      const clone = new Git();

      try {
        await clone.runAsync("clone", "-q", "--bare", url, `${clone.dir}/c.git`);
        await clone.runAsync("-C", `${clone.dir}/c.git`, "fsck", "--full", "--strict", "--no-dangling");
        assert.equal(await clone.runAsync("-C", `${clone.dir}/c.git`, "rev-parse", "main"), work.run("rev-parse", "main"));
      } finally {
        clone.remove();
      }
    } finally {
      work.remove();
      await new Promise((r) => server.close(r));
    }
  });

  it("a pack that holds an object twice is refused, as git index-pack --strict refuses it, and leaves nothing a clone sends twice", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const blob = Buffer.from("twice\n");
    const blobId = hashObject("blob", blob);
    const tree = Buffer.concat([Buffer.from("100644 f\0"), Buffer.from(blobId, "hex")]);
    const treeId = hashObject("tree", tree);
    const commit = Buffer.from(`tree ${treeId}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\ntwice\n`);
    const commitId = hashObject("commit", commit);
    const entry = (kind: number, data: Buffer) => [entryHead(kind, data.length), deflateSync(data)];
    const twice = pack([entry(1, commit), entry(2, tree), blobEntry(blob), blobEntry(blob)]);
    const once = pack([entry(1, commit), entry(2, tree), blobEntry(blob)]);
    const git = new Git();

    try {
      assert.throws(() => git.bytes(twice, "index-pack", "--strict", "--stdin"), /appears twice/);

      const refused = await repo.receive(twice, [{ name: "refs/heads/main", expect: null, to: commitId }]);

      assert.deepEqual(refused, { unpack: UNSTORED, results: [{ name: "refs/heads/main", ok: false, reason: "unpack failed" }], moved: [] });
      await assert.rejects(ingestPack(twice, async () => null, async () => {}, { maxObjectBytes: 1 << 20, maxObjects: 10 }, meterOf()), new RegExp(`the object ${blobId} appears twice in the pack`));

      const landed = await repo.receive(once, [{ name: "refs/heads/main", expect: null, to: commitId }]);

      assert.deepEqual(landed.results.map((r) => r.ok), [true]);
      git.verifyPack((await fetchInto(repo, [commitId])).pack, commitId);
      assert.ok("deleted" in (await repo.gc()));
      git.verifyPack((await fetchInto(repo, [commitId])).pack, commitId);
      judged(git, await storedPacks(sql));
    } finally {
      git.remove();
    }
  });

  it("a commit refused for lacking its tree waits in its dead pack, and a later push of the tree alone moves a branch to it", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      git.write("a.txt", "a\n");

      const commit = git.commit("c");
      const tree = git.run("rev-parse", "HEAD^{tree}");
      const blob = git.run("rev-parse", "HEAD:a.txt");
      const commitAlone = git.bytes(Buffer.from(`${commit}\n`), "pack-objects", "--stdout", "-q");
      const treeAlone = git.bytes(Buffer.from(`${tree}\n${blob}\n`), "pack-objects", "--stdout", "-q");

      const refused = await repo.receive(commitAlone, [{ name: "refs/heads/main", expect: null, to: commit }]);

      assert.deepEqual(refused.results.map((r) => r.ok), [false]);
      assert.deepEqual((await storedPacks(sql)).map((p) => p.state), ["dead"]);

      const landed = await repo.receive(treeAlone, [{ name: "refs/heads/main", expect: null, to: commit }]);

      assert.deepEqual(landed.results.map((r) => r.ok), [true]);
      assert.deepEqual((await storedPacks(sql)).map((p) => p.state), ["live", "live"]);
      assert.ok("deleted" in (await repo.gc()));
      git.verifyPack((await fetchInto(repo, [commit])).pack, commit);
      judged(git, await storedPacks(sql));
    } finally {
      git.remove();
    }
  });
});
