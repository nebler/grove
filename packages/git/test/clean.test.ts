import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Hooks, type Log, Repository, type Sql } from "grove-store";
import { Git, fetchInto, memorySql, push } from "grove-store/testing";
import { clonesWhole } from "./served.js";

const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

interface Watched {
  repo: Repository;
  sql: Sql;
  paths: string[];
}

async function watched(sql: Sql = memorySql(), hooks: Hooks = {}): Promise<Watched> {
  const paths: string[] = [];
  const log: Log = { info: (m, f) => (m === "fetch planned" ? void paths.push(f?.stored === true ? "stored" : "walk") : undefined), warn: () => {} };
  const repo = new Repository(sql, { log, hooks, limits: LIMITS });

  await repo.init({ defaultBranch: "main" });

  return { repo, sql, paths };
}

const reach = (git: Git, ...tips: string[]) => git.run("rev-list", "--objects", ...tips).split("\n").length;

function history(git: Git, commits: number, from = 0) {
  for (let i = from; i < from + commits; i++) {
    git.write("notes.txt", Array.from({ length: 200 + 20 * i }, (_, k) => `note ${k} of commit ${i}\n`).join(""));
    git.write(`dir${i % 3}/f${i}.txt`, `${i}\n`);
    git.commit(`c${i}`);
  }
}

async function storedBodies(sql: Sql): Promise<Buffer> {
  const packs = await sql.execute<{ id: number }>("SELECT id FROM packs WHERE state = 'live' ORDER BY id");
  const bodies: Buffer[] = [];

  for (const p of packs) {
    const chunks = await sql.execute<{ hex: string }>("SELECT hex(z) AS hex FROM pack_chunks WHERE pack = ? ORDER BY seq", p.id);

    bodies.push(Buffer.concat(chunks.map((c) => Buffer.from(c.hex, "hex"))).subarray(12, -20));
  }

  return Buffer.concat(bodies);
}

describe("a clean clone: the stored packs as they are", () => {
  it("a clone of what two pushes stored is their packs' entries byte for byte under a new header, and git clones it over HTTP whole", async () => {
    const git = new Git();
    const w = await watched();

    try {
      history(git, 6);

      const first = git.run("rev-parse", "HEAD");

      assert.equal((await push(git, w.repo, ["main"])).unpack, "ok");
      history(git, 4, 6);

      const tip = git.run("rev-parse", "HEAD");
      const thin = git.pack([tip, `^${first}`], "--thin", "--delta-base-offset");

      assert.equal((await w.repo.receive(thin, [{ name: "refs/heads/main", expect: first, to: tip }])).unpack, "ok");

      const { objects, pack } = await fetchInto(w.repo, [tip]);

      assert.deepEqual({ path: w.paths.at(-1), objects, count: pack.readUInt32BE(8), body: pack.subarray(12, -20).equals(await storedBodies(w.sql)) },
        { path: "stored", objects: reach(git, tip), count: reach(git, tip), body: true });
      await clonesWhole(w.repo, tip);
      assert.equal(w.paths.at(-1), "stored");
    } finally {
      git.remove();
    }
  });
});
