import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { describe, it } from "node:test";
import { Admission } from "../src/admission.js";
import { BusyError } from "../src/errors.js";
import { hashObject } from "../src/format/addon.js";
import { encodeCommit, encodeTree } from "../src/format/objects.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { blobEntry, entryHead, pack } from "./packs.js";
import { memorySql, spied } from "./sqlite.js";

const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
const BLOB = Buffer.from("b\n");
const ONE = Buffer.from("1");

class Watched extends Admission {
  readonly asked: number[] = [];

  override enter(bytes: number, waitMs: number) {
    this.asked.push(bytes);

    return super.enter(bytes, waitMs);
  }
}

const nameOf = (i: number, bytes: number) => `n${i}`.padEnd(bytes, "x");

async function wide(sql: Sql, names: number, nameBytes: number): Promise<void> {
  const tree = encodeTree(Array.from({ length: names }, (_, i) => ({ mode: "100644", name: Buffer.from(nameOf(i, nameBytes)), oid: hashObject("blob", BLOB) })));
  const person = "t <t@t> 1 +0000";
  const first = encodeCommit({ tree: hashObject("tree", tree), parents: [], author: person, committer: person, message: "wide\n" });
  const tip = encodeCommit({ tree: hashObject("tree", tree), parents: [hashObject("commit", first)], author: person, committer: person, message: "tip\n" });
  const repo = new Repository(sql, { limits: LIMITS });

  await repo.init({ defaultBranch: "main" });

  const pushes = [
    { entries: [blobEntry(BLOB), [entryHead(2, tree.length), deflateSync(tree)], [entryHead(1, first.length), deflateSync(first)]], expect: null, to: hashObject("commit", first) },
    { entries: [[entryHead(1, tip.length), deflateSync(tip)]], expect: hashObject("commit", first), to: hashObject("commit", tip) },
  ];

  for (const { entries, expect, to } of pushes) assert.ok((await repo.receive(pack(entries), [{ name: "refs/heads/main", expect, to }])).results.every((r) => r.ok));
}

function gitTree(names: number, nameBytes: number): string {
  const git = new Git();

  try {
    const listing = Array.from({ length: names }, (_, i) => `100644 blob ${hashObject("blob", BLOB)}\t${nameOf(i, nameBytes)}`);

    return git.bytes(Buffer.from(`${[...listing, `100644 blob ${hashObject("blob", ONE)}\ta`].join("\n")}\n`), "mktree", "--missing").toString().trim();
  } finally {
    git.remove();
  }
}

async function committedOn(names: number, nameBytes: number, budget: number): Promise<{ asked: number[]; tree: string | undefined }> {
  const sql = memorySql();

  await wide(sql, names, nameBytes);

  const admission = new Watched(budget, { requestWaitMs: 25 });
  const repo = new Repository(sql, { limits: LIMITS, admission });
  const { commit } = await repo.commit({ changes: { a: ONE }, message: "one file" });

  return { asked: admission.asked, tree: (await repo.readCommit(commit))?.tree };
}

describe("a commit's two tiers of admission", () => {
  it("a one-file commit on each wide root tree main accepts lands, in tier two, with the tree git makes", async () => {
    const outcomes = [];

    for (const [names, nameBytes] of [[19_000, 200], [100_000, 10], [200_000, 10]] as const) outcomes.push(await committedOn(names, nameBytes, 3 * 2 ** 30));

    assert.deepEqual(outcomes, [
      { asked: [67_112_600, 671_092_376], tree: gitTree(19_000, 200) },
      { asked: [67_112_600, 671_092_376], tree: gitTree(100_000, 10) },
      { asked: [67_112_600, 671_092_376], tree: gitTree(200_000, 10) },
    ]);
  });

  it("a 3-file commit on a small tree is admitted once, in tier one, at its small reservation", async () => {
    const admission = new Watched(3 * 2 ** 30);
    const repo = new Repository(memorySql(), { limits: LIMITS, admission });

    await repo.init({ defaultBranch: "main" });
    await repo.commit({ changes: { x: "small tree" }, message: "first" });
    admission.asked.length = 0;
    await repo.commit({ changes: { a: "1", b: "2", c: "3" }, message: "m" });

    assert.deepEqual(admission.asked, [67_116_977]);
  });

  it("with room for tier one and not tier two, a small commit lands and a wide tree's is busy, reading nothing past its lookup and writing nothing", async () => {
    const results: number[] = [];
    const writes: string[] = [];

    const sql = spied(memorySql(), (q, rows) => {
      if (/^(INSERT|UPDATE|DELETE)/.test(q)) writes.push(q);

      results.push(rows.reduce((n, r) => n + Object.values(r).reduce((m: number, v) => m + String(v).length, 0), 0));
    });

    await wide(sql, 200_000, 10);

    results.length = 0;
    writes.length = 0;

    const repo = new Repository(sql, { limits: LIMITS, admission: new Admission(100 << 20, { requestWaitMs: 25 }) });
    const refused = await repo.commit({ changes: { a: ONE }, message: "one file" }).then(() => "landed", (e: Error) => (e instanceof BusyError ? e.message : `${e.message}`));

    assert.deepEqual([refused, writes, Math.max(...results) < 64 << 10], ["the trees on this commit's paths need 671092376 bytes of the memory budget: try again", [], true]);

    const fresh = new Repository(memorySql(), { limits: LIMITS, admission: new Admission(100 << 20, { requestWaitMs: 25 }) });

    await fresh.init({ defaultBranch: "main" });
    await fresh.commit({ changes: { a: "1", b: "2", c: "3" }, message: "m" });
  });

  it("a root tree at tier one's bound, 24,673 names of 10 bytes, stays in tier one and one name more moves to tier two, each with the tree git makes", async () => {
    const outcomes = [];

    for (const names of [24_673, 24_674]) outcomes.push(await committedOn(names, 10, 3 * 2 ** 30));

    assert.deepEqual(outcomes, [
      { asked: [67_112_600], tree: gitTree(24_673, 10) },
      { asked: [67_112_600, 671_092_376], tree: gitTree(24_674, 10) },
    ]);
  });
});
