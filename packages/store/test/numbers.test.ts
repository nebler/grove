// Every number read from what a caller sends is refused before it is used unless it is a safe
// whole number within its bound: NaN, Infinity, negative, fractional and over-long ones included
// (review 2026-11-17e, Opus B1: a delta size of NaN turned off the pack's inflate bound).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { callBudget, pushBudget } from "../src/budget.js";
import { decodeCaptured, decodePage, decodeRows, encodeCaptured, encodeRow } from "../src/copy-pages.js";
import { InputError } from "../src/errors.js";
import { applyDelta, readVarint } from "../src/format/delta.js";
import { fsckObject } from "../src/format/fsck.js";
import { ingestPack } from "../src/format/pack-read.js";
import { readPktLines } from "../src/format/pktline.js";
import { validRefName } from "../src/refs.js";
import { unlimited } from "../src/seams.js";
import { entryHead, pack } from "./packs.js";
import { budgetOf, newRepo } from "./repos.js";

const ingest = (p: Buffer) => ingestPack(p, async () => null, async () => {}, { maxObjectBytes: 32 << 20 }, pushBudget({ ...unlimited, maxObjects: 1000 }));

/** A parse to try: what it returns doesn't matter, only whether it throws. */
type Attempt = () => Promise<void>;

const tried = <T>(parse: () => T | Promise<T>): Attempt => async () => {
  await parse();
};

// 149 bytes that summed as git's varint make NaN: 0x80 a byte until 2^shift is Infinity, then a zero.
const NAN_VARINT = [...Array.from({ length: 148 }, () => 0x80), 0];

describe("numbers read from what callers send", () => {
  it("each parser refuses NaN, Infinity, negative, fractional and over-long numbers before using them", async () => {
    const repo = await newRepo();
    const page = Buffer.concat(encodeRow({ oid: "1".repeat(40), type: "blob", size: 0xffffffff, z: Buffer.alloc(4) }));
    const refs = encodeCaptured({ refs: [["refs/heads/main", "1".repeat(40)]], defaultBranch: "main", version: "1", last: true });
    const zeros = deflateSync(Buffer.alloc(32 << 20));

    const refused: [string, Attempt, RegExp | typeof InputError][] = [
      ["a delta's size: 149 bytes making NaN", tried(() => readVarint(Buffer.from(NAN_VARINT), 0)), /over 8 bytes/],
      ["a delta's size: 8 bytes past 2^53", tried(() => readVarint(Buffer.from([...Array.from({ length: 7 }, () => 0xff), 0x7f]), 0)), /past 2\^53/],
      ["a delta's result size, when applied", tried(() => applyDelta(Buffer.alloc(0), Buffer.from([0, ...NAN_VARINT]))), /over 8 bytes/],
      ["a pack entry's size over 8 bytes", tried(() => ingest(pack([[Buffer.from([0xb0, ...Array.from({ length: 7 }, () => 0x80), 1])]]))), /a number over 8 bytes/],
      ["an ofs-delta's offset over 8 bytes", tried(() => ingest(pack([[entryHead(6, 1), Buffer.from([...Array.from({ length: 8 }, () => 0xff), 1])]]))), /a number over 8 bytes/],
      // The NaN made `inflated` NaN, so 40 entries of 32 MiB of zeros were all inflated, twice.
      ["a NaN delta first, then 1.25 GiB of zeros", tried(() => ingest(pack([[entryHead(7, NAN_VARINT.length + 1), Buffer.alloc(20, 1), deflateSync(Buffer.from([0, ...NAN_VARINT]))], ...Array.from({ length: 40 }, () => [entryHead(3, 32 << 20), zeros])]))), /over 8 bytes/],
      ...["00zz", "-001", "+004", " 0x4", "1e3 "].map((h): [string, Attempt, typeof InputError] => [`a pkt-line length ${JSON.stringify(h)}`, tried(() => readPktLines(Buffer.from(`${h}abcdefgh`), 0, budgetOf())), InputError]),
      ["a copy row's size over the copy's file limit", tried(() => decodeRows(page, 32 << 20)), /over the limit/],
      ["a copy row's length past the page", tried(() => decodeRows(page.subarray(0, -1))), /truncated/],
      ["a refs page's name length past the page", tried(() => decodeCaptured(refs.subarray(0, -3))), /truncated/],
      ["a page shorter than its head", tried(() => decodePage(Buffer.alloc(5))), /truncated/],
      ...[Number.NaN, Infinity, -1, 0, 1.5, 1001, 1e300].map((n): [string, Attempt, typeof InputError] => [`log's limit ${n}`, tried(() => repo.log("main", { limit: n }, callBudget(repo.limits))), InputError]),
      ...[Number.NaN, -Infinity, -1, 0.5, 2 ** 53].map((n): [string, Attempt, typeof InputError] => [`log's offset ${n}`, tried(() => repo.log("main", { offset: n }, callBudget(repo.limits))), InputError]),
    ];

    for (const [what, parse, error] of refused) {
      const t = performance.now();

      await assert.rejects(parse, error, what);
      assert.ok(performance.now() - t < 1000, `${what}: refused in ${Math.round(performance.now() - t)} ms`);
    }

    // Verdicts, not errors: a commit's date (bounds.test.ts times one of 16 million digits) and a ref's name.
    const dated = (date: string) => fsckObject("commit", Buffer.from(`tree ${"1".repeat(40)}\nauthor a <a> ${date} +0000\ncommitter a <a> 0 +0000\n`));

    assert.equal(dated("9".repeat(1e6)), "date out of range");
    assert.equal(dated("9223372036854775807"), "date out of range");
    assert.equal(dated("9223372036854775806"), null);
    assert.equal(validRefName(`refs/heads/${"a".repeat(4086)}`), false, "4,097 bytes");
    assert.equal(validRefName(`refs/heads/${"a".repeat(4085)}`), true);
    assert.deepEqual(readVarint(Buffer.from([0x80, 0x01]), 0), { value: 128, next: 2 });
  });
});
