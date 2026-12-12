import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Admission, type Limits, Repository, type Sql, worstCase } from "grove-store";
import { Git, UNSTORED, memorySql, meterOf, newRepo, push, spied } from "grove-store/testing";
import { DELIM, FLUSH, pkt } from "grove-store/transport";
import { gitHttp, uploadPack } from "../src/git-http.js";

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

const lostBody = (): never => {
  throw new Error("the fetch answered without a body");
};

function packOf(answer: Buffer): Buffer {
  const parts: Buffer[] = [];

  for (let at = 0; at < answer.length;) {
    const length = Number.parseInt(answer.subarray(at, at + 4).toString("latin1"), 16);

    if (length > 4 && answer[at + 4] === 1) parts.push(answer.subarray(at + 5, at + length));

    at += Math.max(length, 4);
  }

  return Buffer.concat(parts);
}

describe("a fetch of a stored pack", () => {
  it("fetches cloning one stored pack at once through side-band read each run once, and the packets one of them overwrites are whole for the others", async () => {
    const git = new Git();
    const sql = memorySql();
    const reads: string[] = [];
    const watched = spied(sql, (q) => void (q.includes("FROM pack_chunks WHERE") && reads.push(q)));

    try {
      git.write("f", randomBytes(1280 << 10));

      const repo = await newRepo(watched);

      await push(git, repo, [git.commit("c")]);

      const sent = git.pack([git.run("rev-parse", "HEAD")], "--delta-base-offset");
      const request = Buffer.concat([pkt("command=fetch\n"), DELIM, pkt("ofs-delta\n"), pkt(`want ${git.run("rev-parse", "HEAD")}\n`), pkt("done\n"), FLUSH]);
      const clone = async () => (await uploadPack(repo, request, "main", true, meterOf({ bytes: 8 << 20 }))).body?.getReader() ?? lostBody();
      const [first, second] = [await clone(), await clone()];
      const got: Buffer[][] = [[], [], []];

      reads.length = 0;

      for (;;) {
        const [a, b] = await Promise.all([first.read(), second.read()]);

        if (a.done || b.done) break;

        got[0]?.push(Buffer.from(a.value));
        a.value.fill(0);
        got[1]?.push(Buffer.from(b.value));
      }

      const later = await clone();

      for (let piece = await later.read(); !piece.done; piece = await later.read()) got[2]?.push(Buffer.from(piece.value));

      assert.deepEqual({ whole: got.map((pieces) => packOf(Buffer.concat(pieces)).equals(sent)), chunks: Math.ceil(sent.length / (256 << 10)), reads: reads.length }, {
        whole: [true, true, true],
        chunks: 6,
        reads: 2,
      });
    } finally {
      git.remove();
    }
  });
});
