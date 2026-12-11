import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Admission, type Limits, Repository, type Sql, worstCase } from "grove-store";
import { Git, UNSTORED, memorySql } from "grove-store/testing";
import { FLUSH, pkt } from "grove-store/transport";
import { gitHttp } from "../src/git-http.js";

const LIMITS: Limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

const RW = { read: true, write: true };

function commands(to: string, ref = "refs/heads/main"): Buffer {
  return Buffer.concat([pkt(`${"0".repeat(40)} ${to} ${ref}\0report-status\n`), FLUSH]);
}

function bodyThatStops(body: Buffer, after: number, how: "stalls" | "ends"): ReadableStream<Uint8Array> {
  let at = 0;

  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (at >= after) {
        if (how === "ends") ctl.close();
        else await new Promise<never>(() => {});

        return;
      }

      ctl.enqueue(new Uint8Array(body.subarray(at, Math.min(after, at + (64 << 10)))));
      at += 64 << 10;
    },
  });
}

async function repoOn(sql: Sql, opts: { admission?: Admission; limits?: Limits } = {}): Promise<Repository> {
  const repo = opts.admission ? new Repository(sql, { limits: opts.limits ?? LIMITS, admission: opts.admission }) : new Repository(sql, { limits: opts.limits ?? LIMITS });

  await repo.init({ defaultBranch: "main" });

  return repo;
}

async function left(sql: Sql) {
  const fresh = await repoOn(sql);

  const [rows] = await sql.execute<{ packs: number; chunks: number; located: number }>(
    "SELECT (SELECT count(*) FROM packs) AS packs, (SELECT count(*) FROM pack_chunks) AS chunks, (SELECT count(*) FROM located) AS located");

  return { refs: (await fresh.refs()).size, needsGc: await fresh.needsGc(), ...rows };
}

const NOTHING = { refs: 0, needsGc: false, packs: 0, chunks: 0, located: 0 };

function bigHistory(git: Git): string {
  git.write("big.bin", randomBytes(12 << 20));
  git.write("small.txt", "small\n");

  return git.commit("12 MiB that doesn't compress");
}

describe("a push read as it arrives", () => {
  for (const how of ["stalls", "ends"] as const) {
    it(`whose body ${how} after 10 MiB of a pack is refused, its written chunks deleted, and a fresh repository finds nothing of it`, async () => {
      const git = new Git();
      const sql = memorySql();
      const admission = new Admission(worstCase("push", LIMITS), { pushIdleMs: 50 });
      const repo = await repoOn(sql, { admission });

      try {
        const tip = bigHistory(git);
        const body = Buffer.concat([commands(tip), git.pack(["main"], "--delta-base-offset")]);
        // SAFETY: Node supports duplex: "half" for streaming request bodies.
        const request = new Request("http://x/r.git/git-receive-pack", { method: "POST", body: bodyThatStops(body, 10 << 20, how), duplex: "half" } as RequestInit);
        const { response, push } = await gitHttp(repo, request, RW);

        assert.deepEqual([response.status, push?.unpack], how === "stalls" ? [408, undefined] : [200, UNSTORED]);
        assert.deepEqual(await left(sql), NOTHING);
        assert.equal(admission.used, 0);
      } finally {
        git.remove();
      }
    });
  }
});
