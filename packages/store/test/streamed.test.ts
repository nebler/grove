import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { Admission, worstCase } from "../src/admission.js";
import { hashObject } from "../src/format/addon.js";
import { FLUSH, pkt } from "../src/format/requests.js";
import { gitHttp } from "../src/git-http.js";
import { Meter } from "../src/meter.js";
import { UNSTORED } from "../src/receive.js";
import { Repository } from "../src/repository.js";
import type { Limits } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { blobEntry, entryHead, ofsBytes, pack, varint } from "./packs.js";
import { fetchInto, newRepo, storedPack } from "./repos.js";
import { memorySql } from "./sqlite.js";

const LIMITS: Limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

const RW = { read: true, write: true };

async function* inPieces(bytes: Buffer, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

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
  it("bytes its caller changes after they were read are stored as they were read: a piece written across a flush is copied whole before it", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      for (const f of ["a", "b", "c"]) git.write(f, randomBytes(4 << 20));

      const tip = git.commit("large");
      const sent = git.pack([tip], "--delta-base-offset");
      const head = Buffer.from(sent.subarray(0, 1000));
      const rest = Buffer.from(sent.subarray(1000));

      const changing = (s: Sql): Sql => ({
        execute: (q, ...p) => {
          if (q.startsWith("INSERT INTO pack_chunks")) rest.fill(0, (8 << 20) - 1000, 8 << 20);

          return s.execute(q, ...p);
        },
        transaction: (fn) => s.transaction((tx) => fn(changing(tx))),
      });

      const pushed = await new Repository(changing(sql)).receive((async function* () {
        yield head;
        yield rest;
      })(), [{ name: "refs/heads/main", expect: null, to: tip }]);

      const [{ id = 0 } = {}] = await sql.execute<{ id: number }>("SELECT id FROM packs");

      assert.deepEqual([pushed.unpack, (await storedPack(sql, id)).equals(sent)], ["ok", true]);
    } finally {
      git.remove();
    }
  });

  it("fed 1 KiB at a time, stores the pack git sent byte for byte, its bases before it or in the repository, and git index-pack --strict takes it", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await repoOn(sql);

    try {
      git.write("f.txt", `${Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n")}\n`);

      const first = git.commit("first");

      git.write("f.txt", `${Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n")}\nmore\n`);

      const second = git.commit("second");
      const whole = git.pack([first], "--delta-base-offset");
      const thin = git.pack([second, `^${first}`], "--delta-base-offset", "--thin");

      assert.equal((await repo.receive(inPieces(whole, 1024), [{ name: "refs/heads/main", expect: null, to: first }])).unpack, "ok");
      assert.equal((await repo.receive(inPieces(thin, 1024), [{ name: "refs/heads/main", expect: first, to: second }])).unpack, "ok");

      const stored = await sql.execute<{ hex: string }>("SELECT group_concat(hex(z), '') AS hex FROM (SELECT pack, z FROM pack_chunks ORDER BY pack, seq) GROUP BY pack ORDER BY pack");

      assert.deepEqual(stored.map((p) => Buffer.from(p.hex, "hex")), [whole, thin]);

      for (const p of stored) git.bytes(Buffer.from(p.hex, "hex"), "index-pack", "--strict", "--stdin", "--fix-thin");

      git.verifyPack((await fetchInto(await repoOn(sql), [second])).pack, second);
    } finally {
      git.remove();
    }
  });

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

  it("refused at a limit as its bytes arrive: a count over the limit before anything is stored, a file, the inflated total and the body after 10 MiB, and none leaves anything", async () => {
    const git = new Git();

    try {
      const tip = bigHistory(git);
      const sent = git.pack(["main"], "--delta-base-offset");
      const last = Buffer.from("last");
      const early = Array.from({ length: 20 }, () => blobEntry(randomBytes(512 << 10)));
      const late = pack([...early, [entryHead(3, 2 << 20), deflateSync(Buffer.alloc(2 << 20))], blobEntry(last)]);

      const cases: [string, Buffer, Partial<Limits>, Meter | undefined, RegExp][] = [
        ["count", sent, { maxObjects: 2 }, undefined, /objects, over the limit of 2 in one push/],
        ["file", late, { maxFileBytes: 1 << 20 }, undefined, /per file/],
        ["inflated", late, {}, new Meter({ bytes: 11 << 20, items: 1 << 20, reach: 0 }), /inflates to over 11 MiB/],
        ["body", sent, { maxPushBytes: 11 << 20 }, undefined, /push is over the limit of 11 MiB/],
      ];

      for (const [what, bytes, limits, meter, reason] of cases) {
        const inserted: string[] = [];
        const sql = memorySql();

        const spied: Sql = {
          execute: (q, ...p) => sql.execute(q, ...p),
          transaction: (fn) => sql.transaction((tx) => fn({ ...tx, execute: (q, ...p) => {
            if (/INSERT INTO pack_chunks/.test(q)) inserted.push(what);

            return tx.execute(q, ...p);
          } })),
        };

        const repo = await repoOn(spied, { limits: { ...LIMITS, ...limits } });
        const to = bytes === late ? hashObject("blob", last) : tip;
        const r = await repo.receive(inPieces(bytes, 64 << 10), [{ name: "refs/tags/t", expect: null, to }], meter);

        assert.match(r.unpack, reason, what);
        assert.deepEqual(await left(sql), NOTHING, what);
        assert.equal(inserted.length > 0, what !== "count", `${what}: chunks written before the refusal`);
      }
    } finally {
      git.remove();
    }
  });

  it("charges a read-back before it reads the stored bytes: a meter with no room for one refuses with none read", async () => {
    const zeros = randomBytes(9 << 20);
    const base = blobEntry(zeros);
    const filler = blobEntry(randomBytes(9 << 20));
    const at = 12 + base.reduce((n, b) => n + b.length, 0) + filler.reduce((n, b) => n + b.length, 0);
    const delta = Buffer.from([...varint(zeros.length), ...varint(1), 1, 0x79]);
    const p = pack([base, filler, [entryHead(6, delta.length), ofsBytes(at - 12), deflateSync(delta)]]);
    const firstPass = 2 * (9 << 20) + delta.length;
    const readBack = (9 << 20) + (base[1]?.length ?? 0);

    const tried = async (bytes: number) => {
      const sql = memorySql();
      let reads = 0;

      const spied: Sql = {
        execute: (q, ...v) => {
          if (/^SELECT .*pack_chunks/s.test(q)) reads++;

          return sql.execute(q, ...v);
        },
        transaction: (fn) => sql.transaction(fn),
      };

      const repo = await repoOn(spied);
      const r = await repo.receive(inPieces(p, 64 << 10), [{ name: "refs/tags/y", expect: null, to: hashObject("blob", Buffer.from("y")) }], new Meter({ bytes, items: 1 << 20, reach: 0 }));

      return { unpack: r.unpack, reads };
    };

    assert.deepEqual(await tried(firstPass + readBack - 1), { unpack: `the request inflates to over ${(firstPass + readBack - 1) / 2 ** 20} MiB`, reads: 0 });
    assert.deepEqual(await tried(64 << 20), { unpack: "ok", reads: 10 });
  });

  it("lands a pack of exactly 64 MiB, git-valid, whose eleven deltas read a 20 MiB base back again and again, with the default limits and meter", async () => {
    const base = randomBytes(20 << 20);
    const entries = [blobEntry(base)];
    let at = 12 + (entries[0] ?? []).reduce((n, b) => n + b.length, 0);

    for (let i = 0; i < 11; i++) {
      const copies = Array.from({ length: base.length / 65536 }, (_, n) => [0x8c, (n * 65536 >>> 16) & 255, (n * 65536 >>> 24) & 255]).flat();
      const delta = Buffer.from([...varint(base.length), ...varint(base.length + 1), ...copies, 1, i]);
      const entry = [entryHead(6, delta.length), ofsBytes(at - 12), deflateSync(delta)];

      entries.push(entry);
      at += entry.reduce((n, b) => n + b.length, 0);
    }

    entries.push(blobEntry(randomBytes(32 << 20)));

    const filler = (n: number) => [entryHead(3, n), deflateSync(Buffer.alloc(n, 77), { level: 0 })];
    const room = (64 << 20) - pack(entries).length;
    let size = room - 1000;

    for (let tries = 0; tries < 10; tries++) size += room - filler(size).reduce((n, b) => n + b.length, 0);

    const last = Buffer.alloc(size, 77);
    const sent = pack([...entries, filler(size)]);
    const git = new Git();

    try {
      git.bytes(sent, "index-pack", "--strict", "--stdin");

      const sql = memorySql();
      const repo = await repoOn(sql);
      const r = await repo.receive(inPieces(sent, 64 << 10), [{ name: "refs/tags/t", expect: null, to: hashObject("blob", last) }]);
      const [stored] = await sql.execute<{ bytes: number }>("SELECT sum(length(z)) AS bytes FROM pack_chunks");

      assert.deepEqual([sent.length, r.unpack, stored?.bytes], [64 << 20, "ok", 64 << 20]);
    } finally {
      git.remove();
    }
  });
});
