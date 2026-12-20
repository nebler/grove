import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import type { Sql } from "../src/sql.js";
import { failAtEach, killable } from "./batch-failures.js";
import { Git } from "./oracle.js";
import { fetchInto, newRepo, push } from "./repos.js";
import { memorySql } from "./sqlite.js";

function dying() {
  const disk = memorySql();
  let left = 0;
  let dead = false;

  const die = () => {
    dead = true;

    return Promise.reject(new Error("killed"));
  };

  const sql: Sql = {
    execute: (q, ...p) => (dead ? die() : disk.execute(q, ...p)),
    transaction: (fn) => (dead || (left > 0 && --left === 0) ? die() : disk.transaction(fn)),
  };

  return { sql, disk, arm: (n: number) => (left = n), dead: () => dead };
}

async function* inPieces(bytes: Buffer, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

describe("multi-batch steps resume after a failure between any two batches", () => {
  it("a push of several object batches: git's retry lands it whichever transaction failed, and gc then deletes the abandoned copy alone", async () => {
    const git = new Git();

    try {
      for (const f of ["a", "b", "c"]) git.write(f, randomBytes(5 << 20));

      const tip = git.commit("15 MiB that doesn't compress");

      const failed = await failAtEach(async () => {
        const { sql, arm } = killable();

        await newRepo(sql);

        return {
          sql,
          arm,
          run: async (repo) => {
            if ((await repo.refs()).get("refs/heads/main") === tip) return;

            const r = await push(git, repo, ["main"]);

            if (r.unpack !== "ok") throw new Error(`killed: ${r.unpack}`);
          },
          whole: async (repo) => {
            if ((await repo.refs()).get("refs/heads/main") === tip) git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
          },
          check: async (repo) => {
            const [abandoned] = await sql.execute<{ n: number }>("SELECT count(*) AS n FROM located l JOIN packs p ON p.id = l.pack WHERE p.state <> 'live'");
            const gc = await repo.gc();

            assert.ok("deleted" in gc && gc.deleted === abandoned?.n, JSON.stringify(gc));
            assert.deepEqual((await sql.execute<{ state: string }>("SELECT state FROM packs")).map((p) => p.state), ["live"]);
            assert.equal((await repo.metrics()).objects, 5);
            git.verifyPack((await fetchInto(repo, [tip])).pack, tip);
          },
        };
      });

      assert.ok(failed >= 3, `${failed} boundaries`);
    } finally {
      git.remove();
    }
  });

  it("a streamed push whose process dies at each of its transactions leaves no ref moved and a pack gc deletes whole, and git's retry lands", async () => {
    const git = new Git();

    try {
      for (const f of ["a", "b", "c"]) git.write(f, randomBytes(5 << 20));

      const tip = git.commit("15 MiB that doesn't compress");
      const sent = git.pack(["main"], "--delta-base-offset");
      const moves = [{ name: "refs/heads/main", expect: null, to: tip }];
      let boundaries = 0;

      for (let n = 1; ; n++) {
        const { sql, disk, arm, dead } = dying();
        const repo = await newRepo(sql);

        arm(n);

        const landed = await repo.receive(inPieces(sent, 64 << 10), moves).then((r) => r.unpack === "ok", () => false);

        if (!dead()) {
          assert.ok(landed);
          break;
        }

        boundaries++;

        const after = await newRepo(disk);
        const states = (await disk.execute<{ state: string }>("SELECT state FROM packs")).map((p) => p.state);

        assert.deepEqual([(await after.refs()).size, states.every((s) => s === "quarantine"), await after.needsGc()], [0, true, states.length > 0], `died at ${n}`);
        await after.gc();

        const [rows] = await disk.execute<{ n: number }>("SELECT (SELECT count(*) FROM packs) + (SELECT count(*) FROM pack_chunks) + (SELECT count(*) FROM located) AS n");

        assert.equal(rows?.n, 0, `died at ${n}`);
        assert.equal((await (await newRepo(disk)).receive(inPieces(sent, 64 << 10), moves)).unpack, "ok", `died at ${n}`);
        git.verifyPack((await fetchInto(await newRepo(disk), [tip])).pack, tip);
      }

      assert.ok(boundaries >= 4, `${boundaries} boundaries`);
    } finally {
      git.remove();
    }
  });
});
