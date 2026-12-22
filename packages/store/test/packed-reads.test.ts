import assert from "node:assert/strict";
import { gateOf } from "../src/sql.js";
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { CACHED_OBJECT_BYTES, CHAIN_ROW_BYTES } from "../src/limits.js";
import { hashObject } from "../src/format/addon.js";
import { type NewChecks } from "../src/format/checked.js";
import { collectGarbage } from "../src/gc.js";
import { moveRefs } from "../src/refs.js";
import { Db } from "../src/db.js";
import { PackCache, PackReader } from "../src/packs.js";
import { Repository } from "../src/repository.js";
import { silent } from "../src/seams.js";
import { Git } from "./oracle.js";
import { appendDelta, blobEntry, entryHead, ofsBytes, pack, varint } from "./packs.js";
import { dbOf, editedVersions, fetchInto, meterOf, newRepo, push, smallPushes, stored, text } from "./repos.js";
import { memorySql, spied } from "./sqlite.js";

function chainOfAppends(deltas: number) {
  const entries: Buffer[][] = [blobEntry(Buffer.from("a"))];
  let data = Buffer.from("a");

  for (let i = 0; i < deltas; i++) {
    const delta = appendDelta(data.length, Buffer.from("b"));
    const before = entries.at(-1)?.reduce((n, b) => n + b.length, 0) ?? 0;

    entries.push([entryHead(6, delta.length), ofsBytes(before), deflateSync(delta)]);
    data = Buffer.concat([data, Buffer.from("b")]);
  }

  const oid = hashObject("blob", data);
  const tree = Buffer.concat([Buffer.from("100644 f\0"), Buffer.from(oid, "hex")]);
  const commit = Buffer.from(`tree ${hashObject("tree", tree)}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nchain\n`);

  entries.push([entryHead(2, tree.length), deflateSync(tree)], [entryHead(1, commit.length), deflateSync(commit)]);

  return { packed: pack(entries), oid, data, commit: hashObject("commit", commit) };
}

function replacingDelta(base: Buffer, data: Buffer): Buffer {
  return Buffer.concat([Buffer.from([...varint(base.length), ...varint(data.length), data.length]), data]);
}

function commitOf(files: [string, Buffer][], parent?: string) {
  const tree = Buffer.concat(files.flatMap(([name, data]) => [Buffer.from(`100644 ${name}\0`), Buffer.from(hashObject("blob", data), "hex")]));
  const parents = parent === undefined ? "" : `parent ${parent}\n`;
  const commit = Buffer.from(`tree ${hashObject("tree", tree)}\n${parents}author t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nc\n`);

  return { id: hashObject("commit", commit), entries: [[entryHead(2, tree.length), deflateSync(tree)], [entryHead(1, commit.length), deflateSync(commit)]] };
}

const lengthOf = (entry: Buffer[]) => entry.reduce((n, b) => n + b.length, 0);

const onEntryBefore = (before: Buffer[], base: Buffer, data: Buffer) => {
  const delta = replacingDelta(base, data);

  return [entryHead(6, delta.length), ofsBytes(lengthOf(before)), deflateSync(delta)];
};

const onObject = (base: Buffer, data: Buffer) => {
  const delta = replacingDelta(base, data);

  return [entryHead(7, delta.length), Buffer.from(hashObject("blob", base), "hex"), deflateSync(delta)];
};

describe("reads of packed objects", () => {
  it("two packs' deltas on one base read whole when a delta between it and the first is in the cache and the base is too large to be", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const [base, cached, middle, first, other, second] = [Buffer.alloc(CACHED_OBJECT_BYTES + 1, "a"), Buffer.from("cached"), Buffer.from("middle"), Buffer.from("first"), Buffer.from("other"), Buffer.from("second")];
    const baseEntry = blobEntry(base);
    const cachedEntry = onEntryBefore(baseEntry, base, cached);
    const middleEntry = onEntryBefore(cachedEntry, cached, middle);
    const one = commitOf([["a", base], ["b", cached], ["c", middle], ["d", first]]);
    const otherEntry = onObject(base, other);
    const two = commitOf([["a", base], ["e", other], ["f", second]], one.id);

    await repo.receive(pack([baseEntry, cachedEntry, middleEntry, onEntryBefore(middleEntry, middle, first), ...one.entries]), [{ name: "refs/heads/main", expect: null, to: one.id }]);
    await repo.receive(pack([otherEntry, onEntryBefore(otherEntry, other, second), ...two.entries]), [{ name: "refs/heads/main", expect: one.id, to: two.id }]);

    const db = new Db(gateOf(sql), meterOf(), new PackCache());

    assert.deepEqual((await db.object(hashObject("blob", cached)))?.data, cached);

    const read: string[] = [];

    for await (const { data } of db.bodies(await db.lookUp([hashObject("blob", first), hashObject("blob", second)]))) read.push(data.toString());

    assert.deepEqual(read.sort(), ["first", "second"]);
  });

  it("a read that cannot admit a delta chain's index rows refuses before it holds them: none for no allowance, at most what 64 KiB pays for", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { packed, oid, data, commit } = chainOfAppends(1000);
    const git = new Git();
    let rows = 0;

    try {
      git.bytes(packed, "index-pack", "--strict", "--stdin");
    } finally {
      git.remove();
    }

    assert.deepEqual((await repo.receive(packed, [{ name: "refs/heads/main", expect: null, to: commit }])).results.map((r) => r.ok), [true]);
    assert.deepEqual((await dbOf(sql).object(oid))?.data, data);

    const counting = spied(sql, (q, answer) => (rows += q.includes("WITH RECURSIVE chain") ? answer.length : 0));

    await assert.rejects(dbOf(counting, meterOf({ bytes: 0 })).object(oid), LimitError);
    assert.equal(rows, 0);
    await assert.rejects(dbOf(counting, meterOf({ bytes: 64 << 10 })).object(oid), LimitError);
    assert.ok(rows <= (64 << 10) / CHAIN_ROW_BYTES, `${rows} rows`);
  });

  it("a chunk is charged what it stores: a cold read through 300 small pushes, a delta in each, reads as git does before any gc", async () => {
    const git = new Git();
    const sql = memorySql();

    try {
      await smallPushes(git, await newRepo(sql), 300);

      const cold = new Repository(sql);

      const files = ["f0", "f3", "f6"];

      assert.deepEqual(await Promise.all(files.map(async (f) => text(await cold.read("main", f)))), files.map((f) => `${git.run("show", `main:${f}`)}\n`));
    } finally {
      git.remove();
    }
  });

  it("a whole chunk is reserved before it is read and charged what it stores: 256 KiB less a byte refuses with no statement run, 256 KiB reads a small pack and keeps its length's worth", async () => {
    const git = new Git();
    const sql = memorySql();
    const statements: string[] = [];
    const watched = spied(sql, (q) => void statements.push(q));

    try {
      git.write("f", "small\n");
      await push(git, await newRepo(sql), [git.commit("c")]);

      const [packed] = await sql.execute<{ pack: number; at: number; len: number }>("SELECT pack, at, len FROM located WHERE type = 'blob'");
      const entry = { pack: packed?.pack ?? 0, at: packed?.at ?? 0, len: packed?.len ?? 0, baseAt: null, base: null };
      const packBytes = git.pack([git.run("rev-parse", "HEAD")], "--delta-base-offset").length;

      await assert.rejects(dbOf(watched, meterOf({ bytes: (256 << 10) - 1 })).storedEntries([entry]), LimitError);
      assert.deepEqual(statements, []);

      const meter = meterOf({ bytes: 256 << 10 });
      const [read] = await dbOf(watched, meter).storedEntries([entry]);

      assert.deepEqual([read?.length, statements.length, meter.left("bytes")], [entry.len, 1, (256 << 10) - packBytes]);
    } finally {
      git.remove();
    }
  });

  it("a clean clone's stream reserves each chunk before it reads it and is charged what it stores: 256 KiB less a byte reads nothing, 256 KiB streams a small pack", async () => {
    const git = new Git();
    const sql = memorySql();

    try {
      git.write("f", "small\n");
      await push(git, await newRepo(sql), [git.commit("c")]);

      const sent = git.pack([git.run("rev-parse", "HEAD")], "--delta-base-offset");
      const [{ id = 0 } = {}] = await sql.execute<{ id: number }>("SELECT id FROM packs");

      const streamed = async (bytes: number) => {
        const meter = meterOf({ bytes });
        const parts: Buffer[] = [];

        try {
          for await (const b of dbOf(sql, meter).storedBytes(id, 0, sent.length)) parts.push(b);
        } catch (e) {
          if (!(e instanceof LimitError)) throw e;
        }

        return { equal: Buffer.concat(parts).equals(sent), parts: parts.length, left: meter.left("bytes") };
      };

      assert.deepEqual([await streamed((256 << 10) - 1), await streamed(256 << 10)], [
        { equal: false, parts: 0, left: (256 << 10) - 1 },
        { equal: true, parts: 1, left: (256 << 10) - sent.length },
      ]);
    } finally {
      git.remove();
    }
  });

  it("fetches streaming one stored pack at once read each run of four chunks once, each is charged the pack's bytes, and a piece one of them overwrites is whole for the others", async () => {
    const git = new Git();
    const sql = memorySql();
    const reads: string[] = [];
    const watched = spied(sql, (q) => void (q.includes("FROM pack_chunks") && reads.push(q)));

    try {
      git.write("f", randomBytes(1280 << 10));
      await push(git, await newRepo(sql), [git.commit("c")]);

      const sent = git.pack([git.run("rev-parse", "HEAD")], "--delta-base-offset");
      const [{ id = 0 } = {}] = await sql.execute<{ id: number }>("SELECT id FROM packs");
      const cache = new PackCache();
      const meters = [meterOf({ bytes: 8 << 20 }), meterOf({ bytes: 8 << 20 }), meterOf({ bytes: 8 << 20 })];
      const [first, second, later] = meters.map((meter) => new Db(gateOf(watched), meter, cache).storedBytes(id, 0, sent.length));
      const got: Buffer[][] = [[], [], []];

      if (!first || !second || !later) throw new Error("three streams were made");

      for (;;) {
        const [a, b] = await Promise.all([first.next(), second.next()]);

        if (a.done || b.done) break;

        got[0]?.push(Buffer.from(a.value));
        a.value.fill(0);
        got[1]?.push(b.value);
      }

      for await (const piece of later) got[2]?.push(piece);

      assert.deepEqual({ whole: got.map((pieces) => Buffer.concat(pieces).equals(sent)), chunks: Math.ceil(sent.length / (256 << 10)), reads: reads.length, left: meters.map((m) => m.left("bytes") + sent.length) }, {
        whole: [true, true, true],
        chunks: 6,
        reads: 2,
        left: [8 << 20, 8 << 20, 8 << 20],
      });
    } finally {
      git.remove();
    }
  });

  it("a fetch streaming a stored pack of 12 MiB after another streamed it reads no chunk again, and is charged the pack's bytes as the first was", async () => {
    const git = new Git();
    const sql = memorySql();
    const reads: string[] = [];
    const watched = spied(sql, (q) => void (q.includes("FROM pack_chunks") && reads.push(q)));

    try {
      git.write("f", randomBytes(12 << 20));
      await push(git, await newRepo(sql), [git.commit("c")]);

      const sent = git.pack([git.run("rev-parse", "HEAD")], "--delta-base-offset");
      const [{ id = 0 } = {}] = await sql.execute<{ id: number }>("SELECT id FROM packs");
      const cache = new PackCache();
      const streamed: { whole: boolean; reads: number; left: number }[] = [];

      for (let fetch = 0; fetch < 2; fetch++) {
        const meter = meterOf({ bytes: 16 << 20 });
        const pieces: Buffer[] = [];
        const before = reads.length;

        for await (const piece of new Db(gateOf(watched), meter, cache).storedBytes(id, 0, sent.length)) pieces.push(piece);

        streamed.push({ whole: Buffer.concat(pieces).equals(sent), reads: reads.length - before, left: meter.left("bytes") + sent.length });
      }

      assert.deepEqual({ chunks: Math.ceil(sent.length / (256 << 10)), streamed }, {
        chunks: 49,
        streamed: [{ whole: true, reads: 13, left: 16 << 20 }, { whole: true, reads: 0, left: 16 << 20 }],
      });
    } finally {
      git.remove();
    }
  });

  it("a repository keeps no more than 16 MiB of the runs its fetches streamed: of a stored pack of 20 MiB, the last sixteen of its twenty-one runs", async () => {
    const git = new Git();
    const sql = memorySql();

    try {
      git.write("f", randomBytes(20 << 20));
      await push(git, await newRepo(sql), [git.commit("c")]);

      const sent = git.pack([git.run("rev-parse", "HEAD")], "--delta-base-offset");
      const [{ id = 0 } = {}] = await sql.execute<{ id: number }>("SELECT id FROM packs");
      const cache = new PackCache();
      const chunks = Math.ceil(sent.length / (256 << 10));
      const pieces: Buffer[] = [];

      for await (const piece of new Db(gateOf(sql), meterOf({ bytes: 32 << 20 }), cache).storedBytes(id, 0, sent.length)) pieces.push(piece);

      const kept = Array.from({ length: Math.ceil(chunks / 4) }, (_, run) => cache.streamed.get(`${id}:${run * 4}:${Math.min(chunks - 1, run * 4 + 3)}`)?.length ?? 0);

      assert.deepEqual({ chunks, whole: Buffer.concat(pieces).equals(sent), kept }, {
        chunks: 81,
        whole: true,
        kept: [0, 0, 0, 0, 0, ...Array.from({ length: 15 }, () => 1 << 20), sent.length - (20 << 20)],
      });
    } finally {
      git.remove();
    }
  });

  it("a caller can edit a file it was given without changing what the next read gives", async () => {
    const git = new Git();
    const repo = await newRepo();

    try {
      git.write("f", "original\n");
      git.commit("c");
      assert.equal((await push(git, repo, ["main"])).unpack, "ok");

      const first = await repo.read("main", "f");

      first?.fill(120);
      assert.equal(text(await repo.read("main", "f")), "original\n");
      (await repo.readBlob(hashObject("blob", Buffer.from("original\n"))))?.fill(120);
      assert.equal(text(await repo.readBlob(hashObject("blob", Buffer.from("original\n")))), "original\n");
    } finally {
      git.remove();
    }
  });

  it("an internal read of a packed object hands out the cached bytes themselves, with no copy", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      git.write("f", "original\n");
      git.commit("c");
      assert.equal((await push(git, repo, ["main"])).unpack, "ok");

      const d = dbOf(sql);
      const oid = hashObject("blob", Buffer.from("original\n"));

      assert.equal((await d.publishedObject(oid))?.data, (await d.publishedObject(oid))?.data);
    } finally {
      git.remove();
    }
  });

  it("an object every one of 20 full pushes stored again comes back from each query as one row, read, fetched and collected", async () => {
    const git = new Git();
    const blob = hashObject("blob", Buffer.from("same content\n"));
    let most = 0;
    const sql = spied(memorySql(), (_q, rows) => void (most = Math.max(most, rows.filter((r) => r.oid === blob || r.base === blob).length)));
    const repo = await newRepo(sql);
    let tip: string | null = null;

    try {
      git.write("f", "same content\n");

      for (let i = 0; i < 20; i++) {
        git.write("g", String(i));

        const next = git.commit(`c${i}`);

        assert.deepEqual((await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: tip, to: next }])).results.map((r) => r.ok), [true]);
        tip = next;
      }

      most = 0;
      assert.equal(text(await repo.read("main", "f")), "same content\n");
      git.verifyPack((await fetchInto(repo, [tip ?? ""])).pack, tip ?? "");
      assert.ok("deleted" in (await repo.gc()));
      assert.equal(most, 1);
    } finally {
      git.remove();
    }
  });

  it("gc refuses before it writes when the packs no push published are more than its plan may hold", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      for (let i = 0; i < 50; i++) {
        git.write("f", String(i));

        const stale = await repo.receive(git.pack([git.commit(`c${i}`)]), [{ name: "refs/heads/main", expect: "1".repeat(40), to: git.run("rev-parse", "HEAD") }]);

        assert.deepEqual(stale.results.map((r) => r.ok), [false]);
      }

      await assert.rejects(collectGarbage(gateOf(sql), silent, undefined, 1000), LimitError);
      assert.deepEqual((await sql.execute<{ n: number }>("SELECT count(*) AS n FROM packs")).map((r) => r.n), [50]);
    } finally {
      git.remove();
    }
  });

  it("a delta's loose base is charged before its bytes are read: a meter without room for it refuses with no base bytes selected", async () => {
    let largest = 0;

    const sql = spied(memorySql(), (_q, rows) => {
      for (const r of rows) largest = Math.max(largest, ...Object.values(r).map((v) => String(v ?? "").length));
    });

    const repo = await newRepo(sql);
    const base = randomBytes(2 << 20);
    const made = Buffer.concat([base, Buffer.from("y")]);
    const baseId = await stored(sql, "blob", base);
    const madeId = hashObject("blob", made);
    const delta = Buffer.from([...varint(base.length), ...varint(made.length), 0x80 | 0x10 | 0x20 | 0x40, base.length & 0xff, (base.length >> 8) & 0xff, base.length >> 16, 1, 0x79]);
    const tree = Buffer.concat([Buffer.from("100644 y\0"), Buffer.from(madeId, "hex")]);
    const commit = Buffer.from(`tree ${hashObject("tree", tree)}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nm\n`);
    const entry = (kind: number, data: Buffer) => [entryHead(kind, data.length), deflateSync(data)];
    const thin = pack([entry(1, commit), entry(2, tree), [entryHead(7, delta.length), Buffer.from(baseId, "hex"), deflateSync(delta)]]);

    await sql.execute("DELETE FROM quarantine");
    assert.deepEqual((await repo.receive(thin, [{ name: "refs/heads/main", expect: null, to: hashObject("commit", commit) }])).results.map((r) => r.ok), [true]);

    largest = 0;
    await assert.rejects(dbOf(sql, meterOf({ bytes: 1 << 20 })).object(madeId), LimitError);
    assert.ok(largest < 1 << 20, `a row of ${largest} characters was selected`);
  });

  it("a file of 6 MiB edited by one push after another reads as git has it after 11 pushes, before and after gc", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);
    const lines = Array.from({ length: (6 << 20) / 64 }, () => randomBytes(47).toString("base64").slice(0, 63));
    let had: string | null = null;

    try {
      for (let push = 0; push < 11; push++) {
        lines[push * 97] = `edited by push ${push}`;
        git.write("f", lines.join("\n"));

        const tip = git.commit(`push ${push}`);

        await repo.receive(git.pack(had === null ? [tip] : [tip, `^${had}`], "--delta-base-offset", "--thin"), [{ name: "refs/heads/main", expect: had, to: tip }]);
        had = tip;
      }

      assert.equal(hashObject("blob", (await repo.read("main", "f")) ?? Buffer.alloc(0)), git.run("rev-parse", "main:f"));
      assert.deepEqual(await sql.execute("SELECT count(*) AS n FROM located WHERE type = 'blob' AND base IS NOT NULL").then((rows) => rows.map((r) => r.n)), [10]);
      await repo.gc();
      assert.equal(hashObject("blob", (await repo.read("main", "f")) ?? Buffer.alloc(0)), git.run("rev-parse", "main:f"));
    } finally {
      git.remove();
    }
  });

  it("the largest file a push may carry, 32 MiB that do not compress, reads as git has it, and so does the version a second push makes of it", async () => {
    const git = new Git();
    const repo = await newRepo();
    const largest = randomBytes(32 << 20);
    let had: string | null = null;

    try {
      for (const edit of ["first", "second"]) {
        largest.write(edit, 1 << 20);
        git.write("f", largest);

        const tip = git.commit(edit);

        assert.deepEqual((await repo.receive(git.pack(had === null ? [tip] : [tip, `^${had}`], "--delta-base-offset", "--thin"), [{ name: "refs/heads/main", expect: had, to: tip }])).results.map((r) => r.ok), [true]);
        had = tip;
        assert.equal(hashObject("blob", (await repo.read("main", "f")) ?? Buffer.alloc(0)), git.run("rev-parse", "main:f"), edit);
      }
    } finally {
      git.remove();
    }
  });

  it("a read is charged what it returns, whether its delta chain is cold or its versions are in the object cache", async () => {
    const git = new Git();
    const sql = memorySql();

    try {
      editedVersions(git, "f.txt", 12);
      await push(git, await newRepo(sql), ["main"]);

      const oid = git.run("rev-parse", "main~11:f.txt");
      const cache = new PackCache();
      const charged: number[] = [];

      for (let read = 0; read < 2; read++) {
        const meter = meterOf({ bytes: 1 << 20 });

        assert.deepEqual((await new Db(gateOf(sql), meter, cache).object(oid))?.data, git.bytes(Buffer.alloc(0), "cat-file", "blob", oid));
        charged.push((1 << 20) - meter.left("bytes"));
      }

      const size = Number(git.run("cat-file", "-s", oid));

      assert.equal(charged[1], size);
      assert.ok((charged[0] ?? 0) - size <= 12 * CHAIN_ROW_BYTES, `${charged[0]} charged cold for ${size} bytes`);
    } finally {
      git.remove();
    }
  });

  it("a delta chain whose versions pass the work a read may do is refused from its index rows, with no byte of a pack read", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { packed, oid, data, commit } = chainOfAppends(1000);
    let chunks = 0;

    await repo.receive(packed, [{ name: "refs/heads/main", expect: null, to: commit }]);

    const watched = spied(sql, (q) => (chunks += Number(q.includes("FROM pack_chunks") || q.includes("JOIN pack_chunks"))));

    await assert.rejects(dbOf(watched, meterOf({ rebuilt: 400_000 })).object(oid), LimitError);
    assert.equal(chunks, 0);
    assert.deepEqual((await dbOf(watched, meterOf({ rebuilt: 600_000 })).object(oid))?.data, data);
  });

  it("a delta whose instructions inflate past the work a read may do is refused before they are inflated", async () => {
    const instructions = Buffer.concat([Buffer.from([...varint(1), ...varint(1 << 20)]), ...Array.from({ length: Math.ceil((1 << 20) / 127) }, (_, i) => Buffer.concat([Buffer.from([Math.min(127, (1 << 20) - i * 127)]), Buffer.alloc(Math.min(127, (1 << 20) - i * 127), 98)]))]);
    const base = blobEntry(Buffer.from("a"));
    const made = Buffer.alloc(1 << 20, 98);
    const oid = hashObject("blob", made);
    const tree = Buffer.concat([Buffer.from("100644 f\0"), Buffer.from(oid, "hex")]);
    const commit = Buffer.from(`tree ${hashObject("tree", tree)}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nm\n`);
    const sql = memorySql();
    const repo = await newRepo(sql);

    const packed = pack([base, [entryHead(6, instructions.length), ofsBytes(base.reduce((n, b) => n + b.length, 0)), deflateSync(instructions)], [entryHead(2, tree.length), deflateSync(tree)], [entryHead(1, commit.length), deflateSync(commit)]]);

    assert.deepEqual((await repo.receive(packed, [{ name: "refs/heads/main", expect: null, to: hashObject("commit", commit) }])).results.map((r) => r.ok), [true]);
    await assert.rejects(dbOf(sql, meterOf({ rebuilt: (3 << 20) / 2 })).object(oid), LimitError);
    assert.deepEqual((await dbOf(sql, meterOf({ rebuilt: 3 << 20 })).object(oid))?.data, made);
  });

  it("a read of the oldest of 41 versions, 16 deltas down git's chain, asks for the chain's index rows in one query, where one a level made 16", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);
    let asked = 0;

    try {
      editedVersions(git, "f.txt", 41);
      assert.equal((await push(git, repo, ["main"])).unpack, "ok");

      const oldest = git.run("rev-parse", "main~40");
      const cold = await newRepo(spied(sql, (q) => (asked += Number(q.includes("JOIN located l ON l.pack")))));

      assert.deepEqual(await cold.read(oldest, "f.txt"), git.bytes(Buffer.alloc(0), "show", `${oldest}:f.txt`));
      assert.equal(asked, 1);
    } finally {
      git.remove();
    }
  });

  it("a read of a delta whose base an earlier read left in the object cache asks for no index rows of its chain", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);
    let asked = 0;

    try {
      editedVersions(git, "f.txt", 41);
      assert.equal((await push(git, repo, ["main"])).unpack, "ok");

      const cold = await newRepo(spied(sql, (q) => (asked += Number(q.includes("JOIN located l ON l.pack")))));
      const [newer, older] = [git.run("rev-parse", "main~39"), git.run("rev-parse", "main~40")];

      await cold.read(newer, "f.txt");
      asked = 0;
      assert.deepEqual(await cold.read(older, "f.txt"), git.bytes(Buffer.alloc(0), "show", `${older}:f.txt`));
      assert.equal(asked, 0);
    } finally {
      git.remove();
    }
  });

  it("one read of a thin pack's delta and of another pack's ofs-delta, both cold, resolves both", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);

    const pushed = async (to: string, from: string | null) =>
      repo.receive(git.pack(from === null ? [to] : [to, `^${from}`], "--delta-base-offset", "--thin"), [{ name: "refs/heads/main", expect: from, to }]);

    try {
      editedVersions(git, "x", 1);
      const first = git.run("rev-parse", "HEAD");
      await pushed(first, null);
      editedVersions(git, "x", 2);

      for (const v of ["one", "two"]) {
        git.write("y", Array.from({ length: 3000 }, (_, k) => `line ${k} of y, version ${k === 7 ? v : "any"}`).join("\n"));
        git.commit(`y ${v}`);
      }

      await pushed(git.run("rev-parse", "HEAD"), first);

      const deltas = await sql.execute<{ oid: string }>("SELECT lower(hex(oid)) AS oid FROM located WHERE type = 'blob' AND (base IS NOT NULL OR base_at IS NOT NULL) ORDER BY base IS NULL");
      const cold = dbOf(sql);
      const read = new Map<string, Buffer>();

      for await (const o of cold.bodies(await cold.lookUp(deltas.map((d) => d.oid)))) read.set(o.oid, o.data);

      assert.equal(deltas.length, 2);
      assert.deepEqual(read, new Map(deltas.map((d) => [d.oid, git.bytes(Buffer.alloc(0), "cat-file", "blob", d.oid)])));
    } finally {
      git.remove();
    }
  });

  it("a fetch that walks reads each of its pack's 81 chunks once, in the order they are stored, though the pack holds its blobs far from the walk's order", async () => {
    const git = new Git();
    const sql = memorySql();
    const repo = await newRepo(sql);
    let read = 0;

    try {
      for (let i = 0; i < 1280; i++) git.write(`f${String(i).padStart(4, "0")}`, randomBytes(16 << 10));

      const tip = git.commit("files");
      const [commit = "", tree = "", ...blobs] = git.run("rev-list", "--objects", tip).split("\n").map((l) => l.slice(0, 40));
      const scattered = blobs.map((_, i) => blobs[(i * 37) % blobs.length] ?? "");
      const packed = git.bytes(Buffer.from(`${[commit, tree, ...scattered].join("\n")}\n`), "pack-objects", "--stdout", "-q");

      assert.equal((await repo.receive(packed, ["main", "other"].map((b) => ({ name: `refs/heads/${b}`, expect: null, to: tip })))).unpack, "ok");

      const cold = await newRepo(spied(sql, (q, rows) => (read += q.includes("pack_chunks") ? rows.filter((r) => "hex" in r).length : 0)));
      const { pack } = await fetchInto(cold, [tip]);

      git.bytes(pack, "index-pack", "--strict", "--stdin");
      assert.equal((await sql.execute<{ n: number }>("SELECT count(*) AS n FROM pack_chunks"))[0]?.n, 81);
      assert.equal(read, 81);
    } finally {
      git.remove();
    }
  });

  it("a fetch of large packed blobs reads at most one run of 8 MiB ahead of what it has sent", async () => {
    const git = new Git();
    const repo = await newRepo();
    const original = PackReader.prototype.entries;
    let ahead = 0;
    let most = 0;

    try {
      for (let i = 0; i < 12; i++) git.write(`f${i}`, randomBytes(1 << 20));

      const tip = git.commit("files");

      assert.equal((await push(git, repo, ["main"])).unpack, "ok");

      const stream = await repo.send([tip], [], { ofs: true, thin: false });

      PackReader.prototype.entries = async function (...args) {
        const out = await original.apply(this, args);

        ahead += out.reduce((n, b) => n + b.length, 0);

        return out;
      };

      for await (const _ of stream.chunks) {
        most = Math.max(most, ahead);
        ahead = 0;
      }

      assert.ok(most <= 9 << 20, `${most} bytes read before the first of them was sent`);
    } finally {
      PackReader.prototype.entries = original;
      git.remove();
    }
  });

  it("a ref move whose check publishes 200,000 objects lands, as one of the largest pushes does", async () => {
    const sql = memorySql();

    await newRepo(sql);

    const checked = Array.from({ length: 200_000 }, (_, i) => i.toString(16).padStart(40, "0"));
    const tip = checked[0] ?? "";
    const checks: NewChecks = () => ({ offer: () => false, check: async () => ({ ok: true, checked, parents: [], oldReached: true }), forget: () => {}, close: () => {} });

    const results = await dbOf(sql).transaction((tx) => moveRefs(tx, [{ name: "refs/heads/main", expect: null, to: tip }], { check: { make: checks } }));

    assert.deepEqual(results.map((r) => r.ok), [true]);
  });

  it("gc plans a live pack of 200,000 dead entries and deletes them all", async () => {
    const sql = memorySql();

    await newRepo(sql);
    await sql.execute("INSERT INTO packs (state, bytes) VALUES ('live', 0)");
    await sql.execute(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000)
      INSERT INTO located (pack, at, oid, type, size, len) SELECT 1, 12 + 10 * i, unhex(printf('%040x', i)), 'blob', 1, 10 FROM n`);
    await sql.execute("DELETE FROM meta WHERE k = 'clean'");

    const gc = await collectGarbage(gateOf(sql), silent);

    assert.deepEqual([gc.reachable, gc.deleted, (await sql.execute<{ n: number }>("SELECT count(*) AS n FROM located")).map((r) => r.n)], [0, 200_000, [0]]);
  });

  it("a live pack is preferred to a dead one however far the pack sequence has run", async () => {
    const sql = memorySql();
    const oid = "1".repeat(40);
    const farPack = 2 ** 32 + 2;

    await newRepo(sql);
    await sql.execute("INSERT INTO packs(id, state, bytes) VALUES (1, 'dead', 0), (?, 'live', 0)", farPack);

    for (const id of [1, farPack]) await sql.execute("INSERT INTO located(pack, at, oid, type, size, len) VALUES (?, 12, unhex(?), 'blob', 3, 10)", id, oid);

    assert.deepEqual(await dbOf(sql).lookUpForCheck([oid]), [{ oid, type: "blob", quarantined: false }]);
  });
});
