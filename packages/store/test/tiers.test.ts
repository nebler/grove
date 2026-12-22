import assert from "node:assert/strict";
import v8 from "node:v8";
import vm from "node:vm";
import { deflateSync } from "node:zlib";
import { describe, it } from "node:test";
import { Admission } from "../src/admission.js";
import type { CommitInput } from "../src/commit.js";
import { BusyError } from "../src/errors.js";
import { hashObject } from "../src/format/addon.js";
import { encodeCommit, encodeTree } from "../src/format/objects.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { blobEntry, entryHead, pack } from "./packs.js";
import { text } from "./repos.js";
import { memorySql, spied } from "./sqlite.js";

const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
const BLOB = Buffer.from("b\n");
const ONE = Buffer.from("1");

class Watched extends Admission {
  readonly asked: number[] = [];
  readonly heldAsAsked: number[] = [];

  override tryEnter(bytes: number) {
    const granted = super.tryEnter(bytes);

    if (granted === null) return null;

    this.asked.push(bytes);

    return granted;
  }

  override enter(bytes: number, waitMs: number) {
    this.asked.push(bytes);
    collect();
    this.heldAsAsked.push(process.memoryUsage().heapUsed);

    return super.enter(bytes, waitMs);
  }
}

v8.setFlagsFromString("--expose_gc");

// SAFETY: --expose_gc exposes V8's global gc() function inside a new VM context.
const collect = vm.runInNewContext("gc") as () => void;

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
  const { commit } = await repo.commit({ expect: "any", changes: { a: ONE }, message: "one file" });

  return { asked: admission.asked, tree: (await repo.readCommit(commit))?.tree };
}

class Gated extends Admission {
  readonly asked: number[] = [];
  readonly waiting: (() => void | Promise<void>)[];

  constructor(budget: number, waiting: (() => void | Promise<void>)[]) {
    super(budget, { requestWaitMs: 5_000 });
    this.waiting = waiting;
  }

  override tryEnter(bytes: number) {
    this.asked.push(bytes);

    return this.waiting[this.asked.length - 1] ? null : super.tryEnter(bytes);
  }

  override async enter(bytes: number, waitMs: number) {
    await this.waiting[this.asked.length - 1]?.();

    return super.enter(bytes, waitMs);
  }
}

const ATTEMPTS = { first: 0, second: 1 } as const;

describe("a commit's snapshot, held only under a reservation that covers it", () => {
  for (const [when, attempt] of Object.entries(ATTEMPTS)) {
    it(`while it waits for its ${when} admission, keys added are not seen and a value replaced is what lands; a key removed refuses it, nothing landing`, async () => {
      const outcomes = [];

      for (const removing of [false, true]) {
        const changes: CommitInput["changes"] = { f: "before", h: "kept", big: Buffer.alloc(9 << 20) };
        const waiting: (() => void)[] = [];

        waiting[attempt] = () => {
          for (let i = 0; i < 100_000; i++) changes[`added${i}`] = "x";

          changes.f = "replaced";

          if (removing) delete changes.h;
        };

        const admission = new Gated(3 * 2 ** 30, waiting);
        const repo = new Repository(memorySql(), { limits: LIMITS, admission });

        await repo.init({ defaultBranch: "main" });

        const landed = await repo.commit({ expect: "any", changes, message: "waits" }).then(() => "landed", (e: Error) => e.message);
        const files = await Promise.all(["f", "h", "added0"].map(async (p) => text(await repo.read("main", p))));

        outcomes.push({ landed, files, attempts: admission.asked.length });
      }

      assert.deepEqual(outcomes, [
        { landed: "landed", files: ["replaced", "kept", null], attempts: 2 },
        { landed: "h: a path the commit was called with is no longer in its changes", files: [null, null, null], attempts: attempt + 1 },
      ]);
    });
  }

  it("while it waits for its second admission it holds no snapshot: the bytes its first attempt staged are collected, after a turn of the event loop and a full collection", async () => {
    const changes: CommitInput["changes"] = { big: Buffer.alloc(9 << 20) };
    const staged: WeakRef<ArrayBuffer>[] = [];
    const held: boolean[] = [];

    Object.defineProperty(changes, "read", {
      enumerable: true,
      get: () => {
        const bytes = new ArrayBuffer(64);

        staged.push(new WeakRef(bytes));

        return new Uint8Array(bytes);
      },
    });

    const waiting = [];

    waiting[1] = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      collect();
      held.push(...staged.map((r) => r.deref() !== undefined));
    };

    const admission = new Gated(3 * 2 ** 30, waiting);
    const repo = new Repository(memorySql(), { limits: LIMITS, admission });

    await repo.init({ defaultBranch: "main" });
    await repo.commit({ expect: "any", changes, message: "read twice" });

    assert.deepEqual({ asked: admission.asked.length, read: staged.length, heldWhileWaiting: held }, { asked: 2, read: 2, heldWhileWaiting: [false] });
  });

  const SEPARATES = process.platform === "linux" && process.arch === "arm64" && process.versions.node.startsWith("22.");

  it("on Linux arm64 with Node 22, while it waits for its second admission it holds no snapshot: 50,000 more paths keep under 42 bytes each more, their key list's share, where a snapshot keeps over 50", {
    skip: SEPARATES ? false : "a held snapshot and none keep amounts of heap that separate only on Linux arm64 with Node 22; the test of the staged bytes' collection shows the release everywhere",
  }, async () => {
    const heldBetween = async (paths: number) => {
      const changes: CommitInput["changes"] = Object.fromEntries(Array.from({ length: paths }, (_, i) => [`p${i}`, null]));
      const waiting: (() => void)[] = [];
      let [between, before] = [Infinity, 0];

      waiting[1] = () => {
        collect();
        between = process.memoryUsage().heapUsed - before;
      };

      const admission = new Gated(3 * 2 ** 30, waiting);
      const repo = new Repository(memorySql(), { limits: LIMITS, admission });

      changes.big = Buffer.alloc(9 << 20);
      await repo.init({ defaultBranch: "main" });
      collect();
      before = process.memoryUsage().heapUsed;
      await repo.commit({ expect: "any", changes, message: "many" });
      assert.equal(admission.asked.length, 2);

      return between;
    };

    const [fewer, more] = [await heldBetween(50_000), await heldBetween(100_000)];

    assert.ok(more - fewer < 50_000 * 42, `${more - fewer} bytes for 50,000 more paths`);
  });
});

describe("a commit's two tiers of admission", () => {
  it("11 one-byte files in 11 folders of a root of 25,000 names land, the folders new or there already, reserving for the trees that are there, with the trees git makes", async () => {
    const sql = memorySql();
    const git = new Git();
    const admission = new Watched(1 << 30, { requestWaitMs: 25 });
    const repo = new Repository(sql, { limits: LIMITS, admission });
    const outcomes = [];

    try {
      await wide(sql, 25_000, 10);
      git.bytes(Buffer.from(Array.from({ length: 25_000 }, (_, i) => `100644 ${hashObject("blob", BLOB)}\t${nameOf(i, 10)}\n`).join("")), "update-index", "--index-info");

      for (const file of ["f", "g"]) {
        const paths = Array.from({ length: 11 }, (_, i) => `d${i}/${file}`);
        const { commit } = await repo.commit({ expect: "any", changes: Object.fromEntries(paths.map((path) => [path, "1"])), message: file });

        git.bytes(Buffer.from(paths.map((path) => `100644 ${hashObject("blob", ONE)}\t${path}\n`).join("")), "update-index", "--index-info");
        outcomes.push([(await repo.readCommit(commit))?.tree, git.run("write-tree", "--missing-ok")]);
      }
    } finally {
      git.remove();
    }

    assert.deepEqual(outcomes.map(([ours, theirs]) => ours === theirs), [true, true]);
    assert.deepEqual(admission.asked, [75_548_963, 110_424_611, 75_548_963, 250_557_863]);
  });

  it("a commit on a root of 25,000 names and two folders of 15,000 names of 200 bytes, whose trees come to over tier one's 4 MiB once the root has filled its edit, lands", async () => {
    const sql = memorySql();
    const plain = new Repository(sql, { limits: LIMITS });

    await wide(sql, 25_000, 10);

    for (const dir of ["d", "e"]) await plain.commit({ expect: "any", changes: Object.fromEntries(Array.from({ length: 15_000 }, (_, i) => [`${dir}/${nameOf(i, 200)}`, "b\n"])), message: dir });

    const admission = new Watched(3 * 2 ** 30, { requestWaitMs: 25 });
    const repo = new Repository(sql, { limits: LIMITS, admission });

    await repo.commit({ expect: "any", changes: { "d/f": ONE, "e/f": ONE }, message: "both" });
    assert.deepEqual([text(await repo.read("main", "d/f")), text(await repo.read("main", "e/f")), admission.asked.length], ["1", "1", 2]);
  });

  it("a commit whose branch moves to a wider tree than it reserved for, while it waits for its second admission, is busy and lands nothing", async () => {
    const sql = memorySql();
    const wider = Object.fromEntries(Array.from({ length: 15_000 }, (_, i) => [`w${i}`.padEnd(200, "x"), "b\n"]));
    let moved: string | undefined;

    await wide(sql, 25_000, 10);

    const waiting: (() => void | Promise<void>)[] = [];

    waiting[1] = async () => {
      moved = (await new Repository(sql, { limits: LIMITS }).commit({ expect: "any", changes: wider, message: "wider" })).commit;
    };

    const repo = new Repository(sql, { limits: LIMITS, admission: new Gated(3 * 2 ** 30, waiting) });

    await assert.rejects(repo.commit({ expect: "any", changes: { "d/f": ONE }, message: "waits" }), (e) => e instanceof BusyError && /changed while it waited for admission/.test(e.message));
    assert.equal(await repo.resolve("main"), moved);
  });

  it("a one-file commit on each wide root tree main accepts lands, in tier two, with the tree git makes", async () => {
    const outcomes = [];

    for (const [names, nameBytes] of [[19_000, 200], [100_000, 10], [200_000, 10]] as const) outcomes.push(await committedOn(names, nameBytes, 3 * 2 ** 30));

    assert.deepEqual(outcomes, [
      { asked: [75_501_199, 395_601_816], tree: gitTree(19_000, 200) },
      { asked: [75_501_199, 372_774_040], tree: gitTree(100_000, 10) },
      { asked: [75_501_199, 471_845_528], tree: gitTree(200_000, 10) },
    ]);
  });

  it("a million paths against a budget of nothing are busy before the snapshot: what the heap keeps as admission is asked is under three times the key list, and no value is read", async () => {
    const changes: CommitInput["changes"] = Object.fromEntries(Array.from({ length: 1_000_000 }, (_, i) => [`p${i}`, null]));
    let read = 0;

    Object.defineProperty(changes, "watched", { enumerable: true, get: () => (read++, "x") });
    collect();

    const before = process.memoryUsage().heapUsed;
    const admission = new Watched(0, { requestWaitMs: 25 });
    const repo = new Repository(memorySql(), { limits: LIMITS, admission });
    const refused = await repo.commit({ expect: "any", changes, message: "a million" }).then(() => "landed", (e: Error) => e instanceof BusyError);
    const grown = (admission.heldAsAsked[0] ?? Infinity) - before;

    assert.deepEqual([refused, read, admission.asked.length, grown < 3 * 8 * 1_000_001], [true, 0, 1, true]);
  });

  it("a change its caller makes while the commit waits for admission is the one that lands, taken once", async () => {
    const admission = new Admission(80 << 20, { requestWaitMs: 5_000 });
    const repo = new Repository(memorySql(), { limits: LIMITS, admission });

    await repo.init({ defaultBranch: "main" });

    const holder = await admission.enter(80 << 20, 0);
    const changes: CommitInput["changes"] = { f: "before" };
    const c = { expect: "any", changes, message: "before" };
    const pending = repo.commit(c);

    changes.f = Buffer.from("while waiting");
    c.message = "while waiting";
    holder?.();

    const { commit } = await pending;

    assert.deepEqual([text(await repo.read("main", "f")), (await repo.readCommit(commit))?.message], ["while waiting", "while waiting\n"]);
  });

  it("a 3-file commit on a small tree is admitted once, in tier one, at its small reservation", async () => {
    const admission = new Watched(3 * 2 ** 30);
    const repo = new Repository(memorySql(), { limits: LIMITS, admission });

    await repo.init({ defaultBranch: "main" });
    await repo.commit({ expect: "any", changes: { x: "small tree" }, message: "first" });
    admission.asked.length = 0;
    await repo.commit({ expect: "any", changes: { a: "1", b: "2", c: "3" }, message: "m" });

    assert.deepEqual(admission.asked, [75_505_581]);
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
    const refused = await repo.commit({ expect: "any", changes: { a: ONE }, message: "one file" }).then(() => "landed", (e: Error) => (e instanceof BusyError ? e.message : `${e.message}`));

    assert.deepEqual([refused, writes, Math.max(...results) < 64 << 10], ["the commit's trees and contents need 471845528 bytes of the memory budget: try again", [], true]);

    const fresh = new Repository(memorySql(), { limits: LIMITS, admission: new Admission(100 << 20, { requestWaitMs: 25 }) });

    await fresh.init({ defaultBranch: "main" });
    await fresh.commit({ expect: "any", changes: { a: "1", b: "2", c: "3" }, message: "m" });
  });

  it("a root tree at tier one's bound, 24,673 names of 10 bytes, stays in tier one and one name more moves to tier two, each with the tree git makes", async () => {
    const outcomes = [];

    for (const names of [24_673, 24_674]) outcomes.push(await committedOn(names, 10, 3 * 2 ** 30));

    assert.deepEqual(outcomes, [
      { asked: [75_501_199], tree: gitTree(24_673, 10) },
      { asked: [75_501_199, 108_978_464], tree: gitTree(24_674, 10) },
    ]);
  });
});
