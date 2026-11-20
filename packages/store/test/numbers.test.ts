// Every number read from what a caller sends is refused before it is used unless it is a safe
// whole number within its bound: NaN, Infinity, negative, fractional and over-long ones included
// (review 2026-11-17e, Opus B1: a delta size of NaN turned off the pack's inflate bound).
// And the pushes the TypeScript reads otherwise than git, each pushed through Repository.receive
// beside git's verdict: under GROVE_FORMAT=both each is one of the differences docs/development.md
// lists in its table.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { InputError } from "../src/errors.js";
import { applyDelta, readVarint } from "../src/format/delta.js";
import { hashObject } from "../src/format/objects.js";
import { fsckObject, inForce, ingestPack, validRefName } from "../src/format/switch.js";
import { readPktLines } from "../src/format/pktline.js";
import type { Meter } from "../src/meter.js";
import { Repository } from "../src/repository.js";
import { type Limits, unlimited } from "../src/seams.js";
import { type Base, base, gitAccepts, pushAccepts, raw } from "./fsck-oracle.js";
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

// Where the Rust follows git and the TypeScript does not, what a test expects depends on which runs.
const RUST = inForce.mode !== "ts";

// 149 bytes that summed as git's varint make NaN: 0x80 a byte until 2^shift is Infinity, then a zero.
const NAN_VARINT = [...Array.from({ length: 148 }, () => 0x80), 0];

describe("numbers read from what callers send", () => {
  it("each parser refuses NaN, Infinity, negative, fractional and over-long numbers before using them", async () => {
    const repo = await newRepo();
    const zeros = deflateSync(Buffer.alloc(32 << 20));

    const refused: [string, Attempt, RegExp | typeof InputError][] = [
      ["a delta's size: 149 bytes making NaN", tried(() => readVarint(Buffer.from(NAN_VARINT), 0)), /over 8 bytes/],
      ["a delta's size: 8 bytes past 2^53", tried(() => readVarint(Buffer.from([...Array.from({ length: 7 }, () => 0xff), 0x7f]), 0)), /past 2\^53/],
      ["a delta's result size, when applied", tried(() => applyDelta(Buffer.alloc(0), Buffer.from([0, ...NAN_VARINT]))), /over 8 bytes/],
      ["an ofs-delta's offset over 8 bytes", tried(() => ingest(pack([[entryHead(6, 1), Buffer.from([...Array.from({ length: 8 }, () => 0xff), 1])]]))), /a number over 8 bytes|a distance over 8/],
      // A NaN size, charged, would pass every limit: the 40 entries of zeros after it must never be inflated.
      // git's index-pack reads a delta's size padded with bytes that add no bits (this one is 0),
      // but git cannot read it back past the delta's first 20 bytes: the Rust refuses a size over
      // 10 bytes, the TypeScript one over 8.
      ["a NaN delta first, then 1.25 GiB of zeros", tried(() => ingest(pack([[entryHead(7, NAN_VARINT.length + 1), Buffer.alloc(20, 1), deflateSync(Buffer.from([0, ...NAN_VARINT]))], ...Array.from({ length: 40 }, () => [entryHead(3, 32 << 20), zeros])]))), RUST ? /delta at 12: delta size over 10 bytes/ : /over 8 bytes/],
      ...["00zz", "-001", "+004", " 0x4", "1e3 "].map((h): [string, Attempt, typeof InputError] => [`a pkt-line length ${JSON.stringify(h)}`, tried(() => readPktLines(Buffer.from(`${h}abcdefgh`), 0, meterOf())), InputError]),
      ...[Number.NaN, Infinity, -1, 0, 1.5, 1001, 1e300].map((n): [string, Attempt, typeof InputError] => [`log's limit ${n}`, tried(() => repo.log("main", { limit: n })), InputError]),
      ...[Number.NaN, -Infinity, -1, 0.5, 2 ** 53].map((n): [string, Attempt, typeof InputError] => [`log's offset ${n}`, tried(() => repo.log("main", { offset: n })), InputError]),
    ];

    for (const [what, parse, error] of refused) await assert.rejects(parse, error, what);

    // Verdicts, not errors: a commit's date (bounds.test.ts has one of 16 million digits) and a ref's name.
    const dated = (date: string) => fsckObject("commit", Buffer.from(`tree ${"1".repeat(40)}\nauthor a <a> ${date} +0000\ncommitter a <a> 0 +0000\n`));

    assert.equal(dated("9".repeat(1e6)), "date out of range");
    // 2^63 - 1, which the TypeScript and the Rust judge differently, is pushed below.
    assert.equal(dated("9223372036854775806"), null);
    assert.equal(validRefName(`refs/heads/${"a".repeat(4086)}`), false, "4,097 bytes");
    assert.equal(validRefName(`refs/heads/${"a".repeat(4085)}`), true);
    assert.deepEqual(readVarint(Buffer.from([0x80, 0x01]), 0), { value: 128, next: 2 });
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

// Where the Rust follows git and the TypeScript does not: under GROVE_FORMAT=both each of these is
// one of the differences the suite ends with (docs/development.md lists them).
describe("a pack entry's size the TypeScript reads otherwise than git", () => {
  it("padded to 9 bytes with bytes that add nothing: git reads it (its object reader stops at 9), as the Rust does; the TypeScript refuses it", async () => {
    // The blob "x": type 3 and size 1, then seven bytes that add nothing and a last that ends it.
    const p = pack([[Buffer.from([0xb1, ...Array.from({ length: 7 }, () => 0x80), 0]), deflateSync("x")]]);

    assert.deepEqual(await verdicts(p, hashObject("blob", Buffer.from("x"))), {
      grove: RUST ? "moved" : "refused: pack entry at 12: a number over 8 bytes",
      git: true,
    });
  });
});

describe("a commit's date the TypeScript reads otherwise than git", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  it("2^63 - 1: git takes it (date_overflows allows up to it), as the Rust does; the TypeScript refuses it", async () => {
    const o = { type: "commit" as const, data: raw(`tree ${b.tree}\nauthor t <t@t> 9223372036854775807 +0000\ncommitter t <t@t> 0 +0000\n\nm\n`) };

    // Under both a ref moves only where both say ok: the TypeScript refuses it.
    assert.deepEqual({ git: await gitAccepts(template, o), grove: await pushAccepts(b, o) }, { git: true, grove: inForce.mode === "rust" });
  });
});

describe("deltas the TypeScript reads otherwise than git", () => {
  const x = Buffer.from("x");
  const base = blobEntry(x);
  const baseLength = base.reduce((n, b) => n + b.length, 0);

  it("a delta of 2 bytes, under the 4 git requires: git refuses it (index-pack: failed to apply delta), as the Rust does; the TypeScript reads it", async () => {
    // On the blob "x": its size 1, then a result of 0 bytes, and nothing else.
    const delta = Buffer.from([1, 0]);
    const p = pack([base, [entryHead(6, delta.length), ofsBytes(baseLength), deflateSync(delta)]]);
    const empty = hashObject("blob", Buffer.alloc(0));

    assert.deepEqual(await verdicts(p, empty), {
      grove: RUST ? `refused: delta at ${12 + baseLength}: delta of 2 bytes, under the 4 git reads` : "moved",
      git: false,
    });
  });

  it("a delta whose base's size is padded to 10 bytes with bytes that add nothing: git reads it, as the Rust does; the TypeScript refuses it", async () => {
    // On the blob "x": its size 1 in 10 bytes, a result of 2, copy the 1 byte, insert "y".
    const delta = Buffer.from([0x81, ...Array.from({ length: 8 }, () => 0x80), 0, 2, 0x90, 1, 1, 0x79]);
    const p = pack([base, [entryHead(6, delta.length), ofsBytes(baseLength), deflateSync(delta)]]);
    const xy = hashObject("blob", Buffer.from("xy"));

    assert.deepEqual(await verdicts(p, xy), {
      grove: RUST ? "moved" : "refused: delta size varint over 8 bytes",
      git: true,
    });
  });
});

// Node's "ascii" decoding clears each byte's high bit, so the TypeScript reads a signature of
// \xd0ACK (or P\xc1CK, and so on) as PACK.
describe("a pack's signature the TypeScript reads otherwise than git", () => {
  it("\\xd0ACK: git refuses it (index-pack: pack signature mismatch), as the Rust does; the TypeScript reads it", async () => {
    const p = pack([blobEntry(Buffer.from("x"))]);

    p[0] = 0xd0;
    p.set(createHash("sha1").update(p.subarray(0, p.length - 20)).digest(), p.length - 20);

    assert.deepEqual(await verdicts(p, hashObject("blob", Buffer.from("x"))), {
      grove: RUST ? "refused: not a packfile" : "moved",
      git: false,
    });
  });
});

// The TypeScript reads entries until it has read as many as the header counts, so where the
// header counts one more than the pack holds it reads the 20-byte checksum as an entry, and its
// bytes as a size; the Rust stops at the checksum. Both refuse, as git does, but where those bytes
// make a size over the per-file limit, or over what the request's meter has left, the TypeScript
// calls it a limit and the Rust the pusher's input. Whether they do depends on the checksum.
describe("a pack's count the TypeScript reads otherwise than git", () => {
  // A blob "blob2\n", then a checksum whose first bytes (b9 c0 02) read as the header of a blob of
  // 5,129 bytes; the count is 2.
  const p = Buffer.from("5041434b000000020000000238789c4bcac94f523032e502000c1a0231b9c002d95b6521f9c6574a58797de5c908154354", "hex");
  const id = hashObject("blob", Buffer.from("blob2\n"));

  it("one more entry than it holds, the checksum a size over the per-file limit: git refuses it (index-pack: inflate returned -3), as both do; the Rust calls it cut short, the TypeScript a limit", async () => {
    assert.deepEqual(await verdicts(p, id, { ...unlimited, maxFileBytes: 100 }), {
      grove: RUST ? "refused: pack entry at 29 is cut short" : "refused: over a limit: an object of 0.0 MiB, over the limit of 0.000095367431640625 MiB per file",
      git: false,
    });
  });

  it("one more entry than it holds, the checksum a size over what the request's meter has left: as above, the TypeScript calls it the meter running out", async () => {
    assert.deepEqual(await verdicts(p, id, unlimited, meterOf({ bytes: 1024 })), {
      grove: RUST ? "refused: pack entry at 29 is cut short" : "refused: over a limit: the request inflates to over 0.0009765625 MiB",
      git: false,
    });
  });
});

// The same reading past the pack's end, with a right count: a ref-delta's 20-byte base id that the
// pack cuts short. The TypeScript takes the id from the checksum's bytes and goes on to the
// entry's size; the Rust sees that the id does not fit before the checksum. Both refuse, as git does.
describe("a ref-delta whose base id the pack cuts short", () => {
  // One entry: a ref-delta of 101 bytes (f5 06), one byte of its base's id, then the checksum.
  const p = Buffer.from("5041434b0000000200000001f5060172eb71f63cbd2089c7f80fdedd32e74c36aef617", "hex");

  it("a size over the per-file limit: git refuses it, as both do; the Rust calls it cut short, the TypeScript a limit", async () => {
    assert.deepEqual(await verdicts(p, hashObject("blob", Buffer.from("x")), { ...unlimited, maxFileBytes: 100 }), {
      grove: RUST ? "refused: pack entry at 12 is cut short" : "refused: over a limit: an object of 0.0 MiB, over the limit of 0.000095367431640625 MiB per file",
      git: false,
    });
  });
});
