// git's formats, checked against real git: hashes, trees, commits and packs made or read by git.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { applyDelta } from "../src/format/delta.js";
import { encodeCommit, encodeTree, hashObject, parseCommit, parseRawTree, parseTree, tagTarget } from "../src/format/objects.js";
import type { PackEntry, StoredDelta, StoredObject } from "../src/format/pack.js";
import { ingestPack } from "../src/format/switch.js";
import { packStream } from "../src/format/pack-write.js";
import { DELIM, FLUSH, pkt, readPktLines, sideband } from "../src/format/pktline.js";
import { LimitError } from "../src/errors.js";
import { Git, type GitObject } from "./oracle.js";
import { meterOf } from "./repos.js";

describe("pkt-line", () => {
  it("encodes a line with its 4-hex-digit length", () => {
    assert.equal(pkt("a\n").toString(), "0006a\n");
    assert.equal(pkt("").toString(), "0004");
    assert.equal(pkt(Buffer.from([0, 1])).toString("hex"), "303030360001");
  });

  it("reads lines up to the flush, a delim-pkt as DELIM", () => {
    const buf = Buffer.from("0006a\n0005b00010000rest");
    const r = readPktLines(buf, 0, meterOf());

    assert.deepEqual(r.lines.map((l) => (l === DELIM ? "DELIM" : l.toString())), ["a\n", "b", "DELIM"]);
    assert.equal(r.flushed, true);
    assert.equal(buf.subarray(r.end).toString(), "rest");
  });

  it("stops at the end without a flush", () => {
    const r = readPktLines(Buffer.from("0006a\n"), 0, meterOf());

    assert.equal(r.flushed, false);
    assert.equal(r.lines.length, 1);
  });

  it("refuses a bad length and a truncated line", () => {
    assert.throws(() => readPktLines(Buffer.from("zzzz"), 0, meterOf()), /bad pkt-line length/);
    assert.throws(() => readPktLines(Buffer.from("0009ab"), 0, meterOf()), /truncated/);
    assert.throws(() => readPktLines(Buffer.from("0003"), 0, meterOf()), /truncated/);
  });

  it("splits side-band data into packets of at most 65520 bytes", () => {
    const data = Buffer.alloc(150_000, 7);
    const packets = [...sideband(1, data)];
    const { lines } = readPktLines(Buffer.concat([...packets, FLUSH]), 0, meterOf());

    assert.equal(packets.length, 3);
    assert.ok(packets.every((p) => p.length <= 65520));
    assert.ok(lines.every((l) => l[0] === 1));
    assert.deepEqual(Buffer.concat(lines.map((l) => l.subarray(1))), data);
  });
});

describe("objects", () => {
  let git: Git;
  let objects: Map<string, GitObject>;
  let merge: string;

  before(() => {
    git = new Git();
    // Names chosen for git's tree order: "a" is a directory, sorted as "a/" after "a.b" and "a-b".
    git.write("a/inner.txt", "inner\n");
    git.write("a.b", "dot\n");
    git.write("a-b", "dash\n");
    git.write("a0", "zero\n");
    git.write("bin", Buffer.from([0, 255, 1, 254]));
    git.write("run.sh", "#!/bin/sh\n");
    chmodSync(join(git.dir, "run.sh"), 0o755);
    git.commit("first\n\nwith a body");
    git.run("checkout", "-q", "-b", "side");
    git.write("side.txt", "side\n");
    const side = git.commit("side");

    git.run("checkout", "-q", "main");
    git.write("main.txt", "main\n");
    git.commit("main");
    git.run("merge", "-q", "--no-ff", "-m", "merge", side);
    merge = git.run("rev-parse", "HEAD");
    git.run("tag", "-a", "v1", "-m", "a tag");
    objects = git.objects();
  });

  after(() => git.remove());

  it("hashes every object as git does", () => {
    for (const [oid, o] of objects) assert.equal(hashObject(o.type, o.data), oid);
  });

  it("hashes blobs like git hash-object", () => {
    for (const content of ["", "hello\n", "é中", "x".repeat(100_000)]) {
      assert.equal(hashObject("blob", Buffer.from(content)), git.bytes(Buffer.from(content), "hash-object", "--stdin").toString().trim());
    }
  });

  it("parses and re-encodes every tree byte for byte, in git's order", () => {
    const trees = [...objects.values()].filter((o) => o.type === "tree");

    assert.ok(trees.length >= 3);

    for (const t of trees) {
      const entries = parseRawTree(t.data);

      assert.deepEqual(encodeTree(entries.toReversed()), t.data);
    }
  });

  it("reads modes as git writes them", () => {
    const root = objects.get(git.run("rev-parse", "HEAD^{tree}"));

    assert.ok(root);

    const modes = new Map(parseTree(root.data).map((e) => [e.name, e.mode]));

    assert.equal(modes.get("a"), "40000");
    assert.equal(modes.get("run.sh"), "100755");
    assert.equal(modes.get("bin"), "100644");
  });

  it("parses and re-encodes commits, merges included, byte for byte", () => {
    const commits = [...objects.values()].filter((o) => o.type === "commit");

    for (const c of commits) assert.deepEqual(encodeCommit(parseCommit(c.data)), c.data);

    const m = objects.get(merge);

    assert.ok(m);
    assert.equal(parseCommit(m.data).parents.length, 2);
  });

  it("finds an annotated tag's target", () => {
    const tag = objects.get(git.run("rev-parse", "v1"));

    assert.ok(tag);
    assert.equal(tagTarget(tag.data), merge);
  });
});

/** A repository whose packs have deltas: one large file edited in place, commit after commit. */
function historyWithDeltas(): Git {
  const git = new Git();
  const lines = Array.from({ length: 4000 }, (_, i) => `line ${i}`);

  for (let i = 0; i < 6; i++) {
    lines[i * 500] = `edited in commit ${i}`;
    git.write("big.txt", `${lines.join("\n")}\n`);
    git.write(`f${i}.txt`, `file ${i}\n`);
    git.commit(`commit ${i}`);
  }

  git.run("tag", "-a", "v1", "-m", "tag");

  return git;
}

interface Ingested {
  objects: Map<string, StoredObject>;
  deltas: Map<string, StoredDelta>;
  lookups: string[];
}

async function ingest(pack: Buffer, outside = new Map<string, GitObject>()): Promise<Ingested> {
  const got: Ingested = { objects: new Map(), deltas: new Map(), lookups: [] };

  await ingestPack(pack, async (oid) => {
    got.lookups.push(oid);

    return outside.get(oid) ?? null;
  }, async (o, delta) => {
    got.objects.set(o.oid, o);

    if (delta) got.deltas.set(o.oid, delta);
  }, { maxObjectBytes: Infinity, maxObjects: Infinity }, meterOf());

  return got;
}

/** How many objects of `pack` git stores as deltas, from `git verify-pack -v`'s chain lengths. */
function deltasIn(pack: Buffer): number {
  const other = new Git();

  try {
    const file = `${other.dir}/test.pack`;

    other.write("test.pack", pack);
    other.run("index-pack", file);

    const stats = other.run("verify-pack", "-v", file.replace(/\.pack$/, ".idx"));

    return [...stats.matchAll(/^chain length = \d+: (\d+) objects?$/gm)].reduce((n, m) => n + Number(m[1]), 0);
  } finally {
    other.remove();
  }
}

describe("reading packs git made", () => {
  let git: Git;
  let objects: Map<string, GitObject>;

  before(() => {
    git = historyWithDeltas();
    objects = git.objects();
  });

  after(() => git.remove());

  const assertAllObjects = (got: Ingested, expected: Map<string, GitObject>) => {
    assert.deepEqual([...got.objects.keys()].toSorted(), [...expected.keys()].toSorted());

    for (const [oid, o] of got.objects) {
      const want = expected.get(oid);

      assert.ok(want);
      assert.equal(o.type, want.type);
      assert.equal(o.size, want.data.length);
    }
  };

  it("reads a pack of whole objects", async () => {
    const got = await ingest(git.pack(["main", "v1"], "--window=0"));

    assertAllObjects(got, objects);
    assert.equal(got.deltas.size, 0);
  });

  it("reads ofs-deltas and keeps each delta with its base", async () => {
    const pack = git.pack(["main", "v1"], "--delta-base-offset");
    const got = await ingest(pack);

    assertAllObjects(got, objects);
    assert.equal(got.deltas.size, deltasIn(pack));
    assert.ok(got.deltas.size >= 4, `deltas: ${got.deltas.size}`);

    for (const d of got.deltas.values()) assert.ok(objects.has(d.base));
  });

  it("reads ref-deltas", async () => {
    const got = await ingest(git.pack(["main", "v1"]));

    assertAllObjects(got, objects);
    assert.ok(got.deltas.size >= 4);
    assert.deepEqual(got.lookups, []);
  });

  it("reads a thin pack, finding bases outside it", async () => {
    const pack = git.pack(["main", "^main~1"], "--thin");
    const got = await ingest(pack, objects);

    assert.ok(got.lookups.length > 0, "the thin pack names a base it doesn't hold");
    assert.ok(got.deltas.size > 0);

    for (const [oid, o] of got.objects) assert.equal(o.type, objects.get(oid)?.type);
  });

  it("refuses a thin pack whose bases it can't find", async () => {
    // The TypeScript says "unresolvable deltas: bases of n never resolved", the Rust
    // "unresolvable delta: no base <id>", naming the first base it lacked.
    await assert.rejects(ingest(git.pack(["main", "^main~1"], "--thin")), /unresolvable delta/);
  });

  it("refuses a bad checksum, something that isn't a pack, and a pack version git doesn't write", async () => {
    const pack = git.pack(["main"]);

    pack.writeUInt8(pack.readUInt8(40) ^ 1, 40);
    await assert.rejects(ingest(pack), /checksum/);
    await assert.rejects(ingest(Buffer.from("not a pack at all, not at all, no")), /not a packfile/);

    const future = git.pack(["main"]);

    future.writeUInt32BE(4, 4);
    await assert.rejects(ingest(future), /pack version 4 is not supported/);
  });

  it("checks the limits before handing over any object", async () => {
    const pack = git.pack(["main"]);
    let handed = 0;

    const sink = async () => {
      handed++;
    };

    await assert.rejects(ingestPack(pack, async () => null, sink, { maxObjectBytes: 1 << 20, maxObjects: 3 }, meterOf()), LimitError);
    await assert.rejects(ingestPack(pack, async () => null, sink, { maxObjectBytes: 1000, maxObjects: 1000 }, meterOf()), /per file/);
    assert.equal(handed, 0);
  });
});

/** Entries in an order where every in-pack delta base comes before its deltas. */
function entriesBasesFirst(got: Ingested, useDeltas: boolean): PackEntry[] {
  const out: PackEntry[] = [];
  const placed = new Set<string>();

  const place = (oid: string) => {
    if (placed.has(oid)) return;

    const d = useDeltas ? got.deltas.get(oid) : undefined;

    // A thin pack's base is on the client, not in the pack.
    if (d && got.objects.has(d.base)) place(d.base);

    placed.add(oid);

    const o = got.objects.get(oid);

    assert.ok(o);
    out.push(d ? { oid, ...d } : o);
  };

  for (const oid of got.objects.keys()) place(oid);

  return out;
}

async function collect(count: number, entries: PackEntry[], ofs: boolean): Promise<Buffer> {
  const parts: Buffer[] = [];

  async function* each() {
    yield* entries;
  }

  for await (const chunk of packStream(count, each(), ofs)) parts.push(chunk);

  return Buffer.concat(parts);
}

/** A pack of one blob entry whose header says `size`, holding `content`. */
function lyingPack(size: number, content: string): Buffer {
  const head: number[] = [];
  let c = (3 << 4) | (size & 15);

  for (let rest = Math.floor(size / 16); rest; rest = Math.floor(rest / 128)) {
    head.push(c | 0x80);
    c = rest & 0x7f;
  }

  head.push(c);

  const header = Buffer.alloc(12);

  header.write("PACK");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(1, 8);

  return resign(Buffer.concat([header, Buffer.from(head), deflateSync(Buffer.from(content)), Buffer.alloc(20)]));
}

describe("entries that lie about their size", () => {
  const limits = { maxObjectBytes: 32 << 20, maxObjects: 10 };

  it("refuses an entry whose content isn't the size its header says, as git index-pack does", async () => {
    // In the TypeScript's words, then the Rust's.
    await assert.rejects(ingestPack(lyingPack(1000, "hi"), async () => null, async () => {}, limits, meterOf()), /inflates to 2 bytes, its header says 1000|zlib stream makes 2 bytes, expected 1000/);

    const git = new Git();

    try {
      assert.throws(() => git.bytes(lyingPack(1000, "hi"), "index-pack", "--stdin"));
    } finally {
      git.remove();
    }
  });

  it("refuses a header over the per-file limit before inflating anything", async () => {
    await assert.rejects(ingestPack(lyingPack(4_000_000_000, "hi"), async () => null, async () => {}, limits, meterOf()), LimitError);
  });
});

describe("writing packs git accepts", () => {
  let git: Git;
  let got: Ingested;
  let tip: string;

  before(async () => {
    git = historyWithDeltas();
    tip = git.run("rev-parse", "main");
    got = await ingest(git.pack(["main"], "--delta-base-offset"));
  });

  after(() => git.remove());

  it("writes whole objects", async () => {
    const entries = entriesBasesFirst(got, false);

    git.verifyPack(await collect(entries.length, entries, true), tip);
  });

  it("writes the deltas pushes brought as ofs-deltas", async () => {
    const entries = entriesBasesFirst(got, true);
    const pack = await collect(entries.length, entries, true);

    git.verifyPack(pack, tip);
    assert.equal(deltasIn(pack), got.deltas.size);
  });

  it("writes them as ref-deltas when the client takes no ofs-delta", async () => {
    const entries = entriesBasesFirst(got, true);

    git.verifyPack(await collect(entries.length, entries, false), tip);
  });

  it("writes a thin pack that git completes from what it has", async () => {
    const base = await ingest(git.pack(["main~1"]));
    const thin = await ingest(git.pack(["main", "^main~1"], "--thin"), git.objects());
    const entries = entriesBasesFirst(thin, true);
    const pack = await collect(entries.length, entries, true);
    const other = new Git();

    try {
      const baseEntries = entriesBasesFirst(base, false);

      other.bytes(await collect(baseEntries.length, baseEntries, true), "index-pack", "--stdin");
      other.bytes(pack, "index-pack", "--stdin", "--fix-thin");
      other.run("update-ref", "refs/heads/main", tip);
      other.run("fsck", "--full", "--strict", "--no-dangling");
    } finally {
      other.remove();
    }
  });

  it("refuses to write fewer entries than it promised", async () => {
    const entries = entriesBasesFirst(got, false);

    await assert.rejects(collect(entries.length + 1, entries, true), /promised/);
  });
});

describe("deltas", () => {
  // A delta: base size, result size, then copy (0x80 | which offset/size bytes follow) and insert ops.
  const base = Buffer.from("hello, world");

  it("copies from the base and inserts new bytes", () => {
    const delta = Buffer.from([12, 12, 0x90, 7, 5, ...Buffer.from("there")]);

    assert.equal(applyDelta(base, delta).toString(), "hello, there");
  });

  it("applies a real delta git made", async () => {
    const git = historyWithDeltas();

    try {
      const objects = git.objects();
      const got = await ingest(git.pack(["main"], "--delta-base-offset"));

      for (const [oid, o] of got.objects) assert.equal(o.size, objects.get(oid)?.data.length);
    } finally {
      git.remove();
    }
  });

  it("refuses a delta for another base, and copies out of range", () => {
    assert.throws(() => applyDelta(base, Buffer.from([5, 1, 1, 0x41])), /base size mismatch/);
    assert.throws(() => applyDelta(base, Buffer.from([12, 20, 0x90, 20])), /out of range/);
    assert.throws(() => applyDelta(base, Buffer.from([12, 1, 0])), /bad delta op/);
    assert.throws(() => applyDelta(base, Buffer.from([12, 5, 0x90, 2])), /result size mismatch/);
  });
});

/** A small deterministic PRNG (mulberry32), so a failing fuzz case can be replayed from its seed. */
function random(seed: number) {
  let a = seed;

  return () => {
    a = (a + 0x6d2b79f5) | 0;

    let t = Math.imul(a ^ (a >>> 15), 1 | a);

    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Rewrites a pack's trailer so a mutated pack gets past the checksum into the parser. */
function resign(pack: Buffer): Buffer {
  const body = pack.subarray(0, pack.length - 20);

  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

describe("fuzzing pack parsing", () => {
  const runs = Number(process.env.FUZZ_RUNS ?? 300);

  it(`${runs} mutated packs: each is read or refused with an Error, under the limits`, async () => {
    const git = historyWithDeltas();
    const original = git.pack(["main~3"], "--delta-base-offset");
    const objects = git.objects();

    git.remove();

    for (let run = 0; run < runs; run++) {
      const rand = random(run + 1);
      const pack = Buffer.from(original);
      const flips = 1 + Math.floor(rand() * 4);

      for (let i = 0; i < flips; i++) {
        // Half the mutations hit the header and first entries, where the lengths and types are.
        const at = rand() < 0.5 ? 8 + Math.floor(rand() * 64) : Math.floor(rand() * (pack.length - 20));

        pack.writeUInt8(Math.floor(rand() * 256), at);
      }

      try {
        await ingestPack(resign(pack), async (oid) => objects.get(oid) ?? null, async () => {}, { maxObjectBytes: 32 << 20, maxObjects: 50_000 }, meterOf());
      } catch (e) {
        assert.ok(e instanceof Error, `run ${run}: threw a non-Error ${String(e)}`);
      }
    }
  });
});
