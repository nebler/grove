import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { describe, it } from "node:test";
import { hashObject, translated } from "../src/format/addon.js";
import { UNSTORED } from "../src/receive.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { blobEntry, entryHead, ingestBuffer, pack } from "./packs.js";
import { fetchInto, meterOf, newRepo, text } from "./repos.js";
import { memorySql } from "./sqlite.js";

const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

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

async function stoppingBeforeItsRefs(sql: Sql): Promise<{ repo: Repository; held: Promise<void> }> {
  const held = Promise.withResolvers<void>();
  let pause = true;

  const repo = new Repository(sql, { limits: LIMITS, hooks: { beforeRefUpdate: async () => {
    if (!pause) return;

    pause = false;
    held.resolve();
    await new Promise<never>(() => {});
  } } });

  await repo.init({ defaultBranch: "main" });

  return { repo, held: held.promise };
}

function thinOnFirst(git: Git, content: string) {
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

  return { first, other, thin };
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
    const { repo, held } = await stoppingBeforeItsRefs(sql);

    try {
      const content = lines(400, "first");
      const { first, other, thin } = thinOnFirst(git, content);

      void repo.receive(git.pack([first], "--delta-base-offset"), [{ name: "refs/heads/first", expect: null, to: first }]);
      await held;
      judged(git, await storedPacks(sql));

      const leaning = await repo.receive(thin, [{ name: "refs/heads/other", expect: null, to: other }]);

      assert.equal(leaning.results[0]?.ok, false);

      const { commit } = await repo.commit({ branch: "file", expect: null, changes: { "big.txt": content }, message: "the same file" });
      const restarted = await newRepo(sql);

      assert.equal(await restarted.needsGc(), true);
      assert.ok("deleted" in (await restarted.gc()));

      const cold = await newRepo(sql);

      assert.deepEqual([...(await cold.refs()).keys()], ["refs/heads/file"]);
      assert.equal(text(await cold.read("file", "big.txt")), content);
      git.verifyPack((await fetchInto(cold, [commit])).pack, commit);
    } finally {
      git.remove();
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
      await assert.rejects(ingestBuffer(twice, async () => null, async () => {}, { maxObjectBytes: 1 << 20, maxObjects: 10 }, meterOf()), new RegExp(`the object ${blobId} appears twice in the pack`));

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

  const thrownWhileStored = async (error: Error) => {
    const git = new Git();

    try {
      git.write("a.txt", "a\n");

      const tip = git.commit("c");
      const repo = await newRepo(memorySql(), { afterObjectBatch: async () => { throw error; } });
      const told = await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: null, to: tip }]).catch((e: Error) => e);

      return { told, refs: await repo.refs() };
    } finally {
      git.remove();
    }
  };

  const addonError = (blame: string, code: string) => translated(Object.assign(new Error(`${code} on purpose`), { code, blame }));

  for (const [what, make] of [
    ["a TypeError", () => new TypeError("hooks.after is not a function")],
    ["an addon error blamed on the host", () => addonError("host", "pack.invariant")],
    ["the addon's panic", () => addonError("host", "napi.panic")],
    ["a broken invariant", () => new Error("a new pack got no id")],
  ] as const) {
    it(`${what} while a push is stored is thrown to the host unchanged, not told to the pusher as unpack failed, and no ref moves`, async () => {
      const error = make();

      assert.deepEqual(await thrownWhileStored(error), { told: error, refs: new Map() });
    });
  }

  it("an addon error blamed on the input while a push is stored is refused as unpack failed, and no ref moves", async () => {
    assert.deepEqual(await thrownWhileStored(addonError("input", "pack.bad_header")), {
      told: { unpack: UNSTORED, results: [{ name: "refs/heads/main", ok: false, reason: "unpack failed" }], moved: [] },
      refs: new Map(),
    });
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
