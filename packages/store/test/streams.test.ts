// A fetch's pack stream (`Repository.send`) and a bundle's (`Repository.bundle`) free what they
// hold on every way they end: returned unread, returned after the first chunk, read to the end,
// failing as they stream, left unread past the idle limit, and a failure between the plan and the
// stream's handoff. Each frees the repository's share of its lock (gc then runs at once, not
// deferred) and, under the Rust, its plan, whose work is counted only when it is closed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inForce, selectWork } from "../src/format/switch.js";
import { Repository } from "../src/repository.js";
import type { Log } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { memorySql } from "./sqlite.js";

// The Rust's plan's work is counted when it is closed; under ts there is none to count.
const RUST = inForce.mode !== "ts";

const IDLE_MS = 20;

async function filled(sql: Sql, log?: Log): Promise<{ repo: Repository; main: string }> {
  const repo = new Repository(sql, { streamIdleMs: IDLE_MS, ...(log ? { log } : {}) });

  await repo.init({ defaultBranch: "main" });

  for (let i = 0; i < 5; i++) await repo.commit({ changes: { [`f${i}`]: String(i) }, message: String(i) });

  return { repo, main: (await repo.refs()).get("refs/heads/main") ?? "" };
}

/** What `use` does with a stream, by how it ends. */
const uses: [string, (chunks: AsyncGenerator<Buffer>, sql: Sql) => Promise<void>][] = [
  ["returned unread", async (chunks) => void (await chunks.return(undefined))],
  [
    "returned after its first chunk",
    async (chunks) => {
      await chunks.next();
      await chunks.return(undefined);
    },
  ],
  [
    "read to its end",
    async (chunks) => {
      for await (const c of chunks) void c;
    },
  ],
  [
    "failing as it streams",
    async (chunks, sql) => {
      await sql.execute("DELETE FROM objects WHERE type = 'blob'");

      await assert.rejects(async () => {
        for await (const c of chunks) void c;
      });
    },
  ],
  ["left unread past the idle limit", () => new Promise((resolve) => setTimeout(resolve, 10 * IDLE_MS))],
];

/** Whether the share was freed (gc runs, not deferred) and, under the Rust, the plan closed. */
async function freed(repo: Repository, before: number) {
  const gc = await repo.gc();

  return { lock: !("deferred" in gc), plan: RUST ? selectWork() > before : true };
}

describe("a pack's stream frees its share and its plan however it ends", () => {
  for (const [what, use] of uses) {
    for (const kind of ["send", "bundle"] as const) {
      it(`${kind}, ${what}`, { timeout: 30_000 }, async () => {
        const sql = memorySql();
        const { repo, main } = await filled(sql);
        const before = selectWork();
        const chunks = kind === "send" ? (await repo.send([main], [], { ofs: true, thin: false })).chunks : await repo.bundle();

        await use(chunks, sql);
        assert.deepEqual(await freed(repo, before), { lock: true, plan: true });
      });
    }
  }

  it("a failure between the plan and the stream's handoff (a log that throws) frees both", { timeout: 30_000 }, async () => {
    let failing = false;

    const throwing: Log = {
      info: () => {
        if (failing) throw new Error("the log failed");
      },
      warn: () => {},
    };
    const { repo, main } = await filled(memorySql(), throwing);
    const before = selectWork();

    failing = true;

    await assert.rejects(repo.send([main], [], { ofs: true, thin: false }), /the log failed/);
    failing = false;
    assert.deepEqual(await freed(repo, before), { lock: true, plan: true });
  });
});
