import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Sql } from "grove-store";
import { Git, editedVersions, memorySql, newRepo, readsAsGitDoes } from "grove-store/testing";
import { clonesWhole, served } from "./served.js";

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

function deepestChainTo(bases: Map<string, string>, dead: string): number {
  let deepest = 0;

  for (const id of bases.keys()) {
    let steps = 0;

    for (let at = bases.get(id); at !== undefined; at = bases.get(at)) {
      steps++;

      if (at === dead) deepest = Math.max(deepest, steps);
    }
  }

  return deepest;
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
  it("amended, force-pushed and collected: every live object whose delta chain passes a dead one, however far down, is stored whole first, and git clones and reads all of history", async () => {
    const work = new Git();
    const sql = memorySql();
    const pushed = await served(await newRepo(sql));

    try {
      editedVersions(work, "big.txt", 12);
      await work.runAsync("push", "-q", pushed.url, "main");

      const dead = work.run("rev-parse", "main:big.txt");

      work.write("big.txt", "amended\n");
      work.run("commit", "-q", "-a", "--amend", "-m", "amended");
      await work.runAsync("push", "-q", "--force", pushed.url, "main");

      const [firstPack] = await storedPacks(sql);

      assert.ok(deepestChainTo(chains(work, firstPack?.bytes ?? Buffer.alloc(0)), dead) >= 2, "git deltified an older version two steps below the amended one");

      const gc = await (await newRepo(sql)).gc();

      assert.ok("deleted" in gc && gc.deleted > 0, JSON.stringify(gc));
      judged(work, await storedPacks(sql));
      await readsAsGitDoes(await newRepo(sql), work, "big.txt", 12);
      await clonesWhole(await newRepo(sql), work.run("rev-parse", "main"));
    } finally {
      work.remove();
      await new Promise((r) => pushed.server.close(r));
    }
  });
});
