import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateRawSync, deflateSync } from "node:zlib";
import { Admission } from "../src/admission.js";
import { hashObject } from "../src/format/addon.js";
import { encodeCommit, encodeTree } from "../src/format/objects.js";
import { Repository } from "../src/repository.js";
import { entryHead, ofsBytes, pack, varint } from "./packs.js";
import { memorySql } from "./sqlite.js";

const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
const TREE = encodeTree([]);
const PERSON = "t <t@t> 1 +0000";
const EMPTY_STORED_BLOCK = Buffer.from([0, 0, 0, 0xff, 0xff]);

interface Tip {
  oid: string;
  entries: Buffer[][];
}

const commitOf = (message: string) => encodeCommit({ tree: hashObject("tree", TREE), parents: [], author: PERSON, committer: PERSON, message });
const treeEntry = () => [entryHead(2, TREE.length), deflateSync(TREE)];

function adler32(data: Buffer): Buffer {
  let [a, b] = [1, 0];

  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }

  const out = Buffer.alloc(4);

  out.writeUInt32BE(b * 65536 + a);

  return out;
}

function padded(message: string, pads: number): Tip {
  const body = commitOf(message);
  const line = Buffer.concat([Buffer.from([0, 46, 0, 46 ^ 0xff, 0xff]), body.subarray(0, 46)]);
  const z = Buffer.concat([Buffer.from([0x78, 0x01]), ...Array.from({ length: pads }, () => EMPTY_STORED_BLOCK), line, deflateRawSync(body.subarray(46)), adler32(body)]);

  return { oid: hashObject("commit", body), entries: [treeEntry(), [entryHead(1, body.length), z]] };
}

function delta(message: string): Tip {
  const base = commitOf(message);
  const extra = Buffer.from("more\n");
  const body = Buffer.concat([base, extra]);
  const copyAll = [0x80 | 0x10 | 0x20 | 0x40, base.length & 0xff, (base.length >> 8) & 0xff, (base.length >> 16) & 0xff];
  const instructions = Buffer.from([...varint(base.length), ...varint(body.length), ...copyAll, extra.length, ...extra]);
  const [tree, full] = [treeEntry(), [entryHead(1, base.length), deflateSync(base)]];

  return { oid: hashObject("commit", body), entries: [tree, full, [entryHead(6, instructions.length), ofsBytes(Buffer.concat(full).length), deflateSync(instructions)]] };
}

async function admissionsOn(tip: Tip): Promise<{ admissions: number; parents: string[] | undefined }> {
  const sql = memorySql();
  const pusher = new Repository(sql, { limits: LIMITS });

  await pusher.init({ defaultBranch: "main" });
  assert.ok((await pusher.receive(pack(tip.entries), [{ name: "refs/heads/main", expect: null, to: tip.oid }])).results.every((r) => r.ok));

  const admission = new Admission(3 * 2 ** 30);
  const [tryEnter, enter] = [admission.tryEnter.bind(admission), admission.enter.bind(admission)];
  let admissions = 0;

  admission.tryEnter = (bytes) => (admissions++, tryEnter(bytes));
  admission.enter = (bytes, waitMs) => (admissions++, enter(bytes, waitMs));

  const repo = new Repository(sql, { limits: LIMITS, admission });
  const { commit } = await repo.commit({ expect: "any", changes: { a: "1" }, message: "on it" });

  return { admissions, parents: (await repo.readCommit(commit))?.parents };
}

const big = `${"m".repeat(2 << 20)}\n`;

describe("a commit's read of its branch's tip", () => {
  it("finds the tree's line in the first 1 KiB of a pushed entry: a 2 MiB tip padded with 193 empty blocks stays in tier one, with 194 it is read whole and takes tier two", async () => {
    const tips = [padded(big, 193), padded(big, 194)];
    const outcomes = await Promise.all(tips.map(admissionsOn));

    assert.deepEqual(outcomes, tips.map((t, i) => ({ admissions: i + 1, parents: [t.oid] })));
  });

  it("reads a padded tip whole within tier one's 1 MiB: a commit of exactly 1 MiB stays in tier one, one byte more takes tier two", async () => {
    const tips = [padded(`${"m".repeat(1_048_479)}\n`, 400), padded(`${"m".repeat(1_048_480)}\n`, 400)];
    const outcomes = await Promise.all(tips.map(admissionsOn));

    assert.deepEqual(outcomes, tips.map((t, i) => ({ admissions: i + 1, parents: [t.oid] })));
  });

  it("reads a tip stored as a delta whole, its base and itself charged: with a message of 524,052 bytes it stays in tier one, with one more it takes tier two", async () => {
    const tips = [delta(`${"m".repeat(524_052)}\n`), delta(`${"m".repeat(524_053)}\n`)];
    const outcomes = await Promise.all(tips.map(admissionsOn));

    assert.deepEqual(outcomes, tips.map((t, i) => ({ admissions: i + 1, parents: [t.oid] })));
  });
});
