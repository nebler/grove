// Every number read from what a caller sends is refused before it is used unless it is a safe
// whole number within its bound: NaN, Infinity, negative, fractional and over-long ones included
// (review 2026-11-17e, Opus B1). Also pack, delta and date edge cases judged against git.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { InputError } from "../src/errors.js";
import { hashObject } from "../src/format/addon.js";
import { ingestPack } from "../src/format/ingest.js";
import { readFetchV2, validRefName } from "../src/format/requests.js";
import type { Meter } from "../src/meter.js";
import { Repository } from "../src/repository.js";
import { type Limits, unlimited } from "../src/seams.js";
import { type Base, base, gitAccepts, objectProblem, pushAccepts, raw } from "./fsck-oracle.js";
import { Git } from "./oracle.js";
import { blobEntry, entryHead, ofsBytes, pack } from "./packs.js";
import { meterOf, newRepo } from "./repos.js";
import { memorySql } from "./sqlite.js";

const ingest = (p: Buffer) => ingestPack(p, async () => null, async () => {}, { maxObjectBytes: 32 << 20, maxObjects: 1000 }, meterOf());

/** A parse to try: what it returns doesn't matter, only whether it throws. */
type Attempt = () => Promise<void>;

const tried = <T>(parse: () => T | Promise<T>): Attempt => async () => {
  await parse();
};

// 149 bytes that summed as git's varint would overflow JS numbers: 0x80 until 2^shift is Infinity, then 0.
const NAN_VARINT = [...Array.from({ length: 148 }, () => 0x80), 0];

describe("numbers read from what callers send", () => {
  it("each parser refuses NaN, Infinity, negative, fractional and over-long numbers before using them", async () => {
    const repo = await newRepo();
    const zeros = deflateSync(Buffer.alloc(32 << 20));

    const refused: [string, Attempt, RegExp | typeof InputError][] = [
      ["an ofs-delta's offset over 8 bytes", tried(() => ingest(pack([[entryHead(6, 1), Buffer.from([...Array.from({ length: 8 }, () => 0xff), 1])]]))), /a distance over 8/],
      // Git index-pack accepts padding that adds no bits, but Git cannot read a padded delta
      // size past the delta's first 20 bytes. Refuse the 149-byte size before inflating the zeros.
      ["a NaN delta first, then 1.25 GiB of zeros", tried(() => ingest(pack([[entryHead(7, NAN_VARINT.length + 1), Buffer.alloc(20, 1), deflateSync(Buffer.from([0, ...NAN_VARINT]))], ...Array.from({ length: 40 }, () => [entryHead(3, 32 << 20), zeros])]))), /delta at 12: delta size over 10 bytes/],
      ...["00zz", "-001", "+004", " 0x4", "1e3 "].map((h): [string, Attempt, typeof InputError] => [`a pkt-line length ${JSON.stringify(h)}`, tried(() => readFetchV2(Buffer.from(`${h}abcdefgh`), meterOf())), InputError]),
      ...[Number.NaN, Infinity, -1, 0, 1.5, 1001, 1e300].map((n): [string, Attempt, typeof InputError] => [`log's limit ${n}`, tried(() => repo.log("main", { limit: n })), InputError]),
      ...[Number.NaN, -Infinity, -1, 0.5, 2 ** 53].map((n): [string, Attempt, typeof InputError] => [`log's offset ${n}`, tried(() => repo.log("main", { offset: n })), InputError]),
    ];

    for (const [what, parse, error] of refused) await assert.rejects(parse, error, what);

    // Verdicts, not errors: a commit's date (bounds.test.ts has one of 16 million digits) and a ref's name.
    const dated = (date: string) => objectProblem("commit", Buffer.from(`tree ${"1".repeat(40)}\nauthor a <a> ${date} +0000\ncommitter a <a> 0 +0000\n`));

    assert.equal(dated("9".repeat(1e6)), "date out of range");
    assert.equal(dated("9223372036854775806"), null);
    assert.equal(validRefName(`refs/heads/${"a".repeat(4086)}`), false, "4,097 bytes");
    assert.equal(validRefName(`refs/heads/${"a".repeat(4085)}`), true);
  });
});

/**
 * What a push of `p` through Repository.receive, moving refs/tags/x onto `id`, does: "moved", or
 * why the pack was refused (what grove logs; the pusher is told only that it was not stored), or
 * "over a limit" and what the pusher is told of it. And whether git indexes `p` and reads `id` back.
 */
async function verdicts(p: Buffer, id: string, limits: Limits = unlimited, meter?: Meter): Promise<{ grove: string; git: boolean }> {
  const refusals: string[] = [];
  const repo = new Repository(memorySql(), { log: { info: () => {}, warn: (_, fields) => void refusals.push(String(fields?.reason)) }, limits });

  await repo.init({ defaultBranch: "main" });

  const pushed = await repo.receive(p, [{ name: "refs/tags/x", expect: null, to: id }], meter);
  const unstored = refusals.length > 0 ? refusals.join("; ") : `over a limit: ${pushed.unpack}`;
  const grove = pushed.results[0]?.ok === true ? "moved" : `refused: ${pushed.unpack === "ok" ? pushed.results[0]?.reason : unstored}`;

  const git = new Git();

  try {
    const indexed = (await git.exitAsync(p, "index-pack", "--stdin")).status === 0;

    return { grove, git: indexed && (await git.exitAsync(Buffer.alloc(0), "cat-file", "-p", id)).status === 0 };
  } finally {
    git.remove();
  }
}

describe("a pack entry's size padded with zero-value continuation bytes", () => {
  it("padded to 9 bytes with bytes that add nothing: git reads it (its object reader stops at 9), as grove does", async () => {
    // The blob "x": type 3 and size 1, then seven bytes that add nothing and a last that ends it.
    const p = pack([[Buffer.from([0xb1, ...Array.from({ length: 7 }, () => 0x80), 0]), deflateSync("x")]]);

    assert.deepEqual(await verdicts(p, hashObject("blob", Buffer.from("x"))), { grove: "moved", git: true });
  });
});

describe("a commit's date at 2^63 - 1", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  it("2^63 - 1: git takes it (date_overflows allows up to it), as grove does", async () => {
    const o = { type: "commit" as const, data: raw(`tree ${b.tree}\nauthor t <t@t> 9223372036854775807 +0000\ncommitter t <t@t> 0 +0000\n\nm\n`) };

    assert.deepEqual({ git: await gitAccepts(template, o), grove: await pushAccepts(b, o) }, { git: true, grove: true });
  });
});

describe("delta edge cases judged by git", () => {
  const x = Buffer.from("x");
  const base = blobEntry(x);
  const baseLength = base.reduce((n, b) => n + b.length, 0);

  it("a delta of 2 bytes, under the 4 git requires: git refuses it (index-pack: failed to apply delta), as grove does", async () => {
    // On the blob "x": its size 1, then a result of 0 bytes, and nothing else.
    const delta = Buffer.from([1, 0]);
    const p = pack([base, [entryHead(6, delta.length), ofsBytes(baseLength), deflateSync(delta)]]);
    const empty = hashObject("blob", Buffer.alloc(0));

    assert.deepEqual(await verdicts(p, empty), {
      grove: `refused: delta at ${12 + baseLength}: delta of 2 bytes, under the 4 git reads`,
      git: false,
    });
  });

  it("a delta whose base's size is padded to 10 bytes with bytes that add nothing: git reads it, as grove does", async () => {
    // On the blob "x": its size 1 in 10 bytes, a result of 2, copy the 1 byte, insert "y".
    const delta = Buffer.from([0x81, ...Array.from({ length: 8 }, () => 0x80), 0, 2, 0x90, 1, 1, 0x79]);
    const p = pack([base, [entryHead(6, delta.length), ofsBytes(baseLength), deflateSync(delta)]]);
    const xy = hashObject("blob", Buffer.from("xy"));

    assert.deepEqual(await verdicts(p, xy), { grove: "moved", git: true });
  });
});

describe("a pack's signature with a high bit set", () => {
  it("\\xd0ACK: git refuses it (index-pack: pack signature mismatch), as grove does", async () => {
    const p = pack([blobEntry(Buffer.from("x"))]);

    p[0] = 0xd0;
    p.set(createHash("sha1").update(p.subarray(0, p.length - 20)).digest(), p.length - 20);

    assert.deepEqual(await verdicts(p, hashObject("blob", Buffer.from("x"))), { grove: "refused: not a packfile", git: false });
  });
});

describe("a pack whose header counts one more entry than it holds", () => {
  // A blob "blob2\n", then a checksum whose first bytes (b9 c0 02) read as the header of a blob of
  // 5,129 bytes; the count is 2.
  const p = Buffer.from("5041434b000000020000000238789c4bcac94f523032e502000c1a0231b9c002d95b6521f9c6574a58797de5c908154354", "hex");
  const id = hashObject("blob", Buffer.from("blob2\n"));

  it("stops before the checksum and calls it cut short, even under a small per-file limit", async () => {
    assert.deepEqual(await verdicts(p, id, { ...unlimited, maxFileBytes: 100 }), {
      grove: "refused: pack entry at 29 is cut short",
      git: false,
    });
  });

  it("stops before the checksum and calls it cut short, even under a small meter", async () => {
    assert.deepEqual(await verdicts(p, id, unlimited, meterOf({ bytes: 1024 })), {
      grove: "refused: pack entry at 29 is cut short",
      git: false,
    });
  });
});

describe("a ref-delta whose base id the pack cuts short", () => {
  // One entry: a ref-delta of 101 bytes (f5 06), one byte of its base's id, then the checksum.
  const p = Buffer.from("5041434b0000000200000001f5060172eb71f63cbd2089c7f80fdedd32e74c36aef617", "hex");

  it("calls it cut short even under a small per-file limit", async () => {
    assert.deepEqual(await verdicts(p, hashObject("blob", Buffer.from("x")), { ...unlimited, maxFileBytes: 100 }), {
      grove: "refused: pack entry at 12 is cut short",
      git: false,
    });
  });
});
