// A push's check before its refs move (format/checked.ts): every kind of push (a clone-sized first
// push, an incremental one on published history, a missing object at each depth, a wrong type, an
// object fsck refuses, several moves good and bad in each order, special files good, bad and
// judged already, a push in two steps, a spent meter, bodies past what a push keeps in memory, and
// more than 400 stored objects to look up in one step); invalidation of stale special-file verdicts
// written by older versions (`verdictsBy`); and every way the check can fail, each failing closed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PushedObjects } from "../src/connected.js";
import { Db } from "../src/db.js";
import { addon, checksOf, hashObject } from "../src/format/addon.js";
import { CHECK_BYTES, type Check, type NewCheck, type NewChecks, rustChecks } from "../src/format/checked.js";
import { type ObjectType, encodeCommit, encodeTree } from "../src/format/objects.js";
import { compress } from "../src/format/zlib.js";
import type { Allowance } from "../src/meter.js";
import { type RefMove, type RefResult, moveRefs } from "../src/refs.js";
import type { Row, Sql, SqlValue } from "../src/sql.js";
import { migrate } from "../src/storage.js";
import { Git } from "./oracle.js";
import { meterOf } from "./repos.js";
import { forkSql, memorySql, spied } from "./sqlite.js";

const WHO = "t <t@t> 0 +0000";

type At = "pushed" | "quarantined" | "out";

/** The objects of a database to check, each the push's own, stored in quarantine, or out of it; the verdicts kept, and the `verdictsBy` record; the refs there before. */
class Objects {
  readonly all = new Map<string, { type: ObjectType; data: Buffer; at: At }>();
  readonly kept: [string, "gitmodules" | "gitattributes", string | null][] = [];
  keptBy: string | null = null;
  readonly refs: [string, string][] = [];

  put(type: ObjectType, data: Buffer, at: At = "pushed"): string {
    const oid = hashObject(type, data);

    this.all.set(oid, { type, data, at });

    return oid;
  }

  blob(text: string, at: At = "pushed") {
    return this.put("blob", Buffer.from(text, "latin1"), at);
  }

  tree(entries: [string, string, string][], at: At = "pushed") {
    return this.put("tree", encodeTree(entries.map(([mode, name, oid]) => ({ mode, name: Buffer.from(name), oid }))), at);
  }

  /** A tree of `entries` in the order given, as git's own commands would not write it. */
  rawTree(entries: [string, string, string][], at: At = "pushed") {
    return this.put("tree", Buffer.concat(entries.map(([mode, name, oid]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, "hex")]))), at);
  }

  commit(tree: string, parents: string[] = [], at: At = "pushed", message = "m\n") {
    return this.put("commit", encodeCommit({ tree, parents, author: WHO, committer: WHO, message }), at);
  }
}

/** An id no object has. */
const nothing = (n: number) => n.toString(16).padStart(2, "0").repeat(20);

/** The database `o` describes, and the push's own objects, of which it keeps at most `most` bytes of bodies in memory. */
async function database(o: Objects, most?: number): Promise<{ sql: Sql; pushed: PushedObjects }> {
  const sql = memorySql();
  const d = new Db(sql, meterOf());
  const pushed = new PushedObjects(most);

  await migrate(d);
  await d.transaction((tx) => tx.putObjects([...o.all].map(([oid, x]) => ({ o: { oid, type: x.type, size: x.data.length, z: compress(x.data) } }))));

  for (const [oid, x] of o.all) {
    if (x.at === "out") await d.run("DELETE FROM quarantine WHERE oid = ?", oid);

    if (x.at === "pushed") pushed.add(oid, x.type, x.data);
  }

  for (const [oid, kind, problem] of o.kept) await d.run("INSERT INTO special (oid, kind, problem) VALUES (?, ?, ?)", oid, kind, problem);

  if (o.keptBy !== null) await d.run(SET_META, BY, o.keptBy);

  for (const [name, oid] of o.refs) await d.run("INSERT INTO refs (name, oid) VALUES (?, ?)", name, oid);

  return { sql, pushed };
}

/** A statement as it was run: its text, then its arguments. */
type Statement = [string, ...SqlValue[]];

/** `sql`, writing each statement it runs, its text and its arguments, into `log`. */
const logging = (sql: Sql, log: Statement[]): Sql => ({
  execute: <R extends Row = Row>(query: string, ...params: SqlValue[]) => {
    log.push([query, ...params]);

    return sql.execute<R>(query, ...params);
  },
  transaction: (fn) => sql.transaction((tx) => fn(logging(tx, log))),
});

/** What a run of one push's moves came to. */
interface Run {
  results: RefResult[];
  /** What the call threw, or null. */
  threw: string | null;
  quarantine: string[];
  special: [string, string, string | null][];
  refs: [string, string][];
  left: Allowance;
  /** Every statement but the verdicts kept, in order. */
  reads: Statement[];
  /** The verdicts kept on special files, in order. */
  keeps: Statement[];
}

const KEEP = "INSERT OR REPLACE INTO special";

// The first special-file lookup invalidates verdicts left by an older store.
const BY = "verdictsBy";
const READ_BY = "SELECT v FROM meta WHERE k = ?";
const FORGET = "DELETE FROM special";
const SET_META = "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v";

/** Identifies which older store wrote the cached verdicts, if the record exists. */
const keptByOf = async (sql: Sql) => (await sql.execute<{ v: string }>(READ_BY, BY))[0]?.v ?? null;

/** Isolates the SQL that reads and invalidates cached verdicts. */
const modeStatements = (r: Run) => r.reads.filter(([q, k]) => q === FORGET || ((q === READ_BY || q === SET_META) && k === BY));

/** Checks one push on a copy of the database so its writes stay local to this run. */
async function run(base: { sql: Sql; pushed: PushedObjects }, moves: RefMove[], checks: NewChecks, allowance: Partial<Allowance> = {}): Promise<Run> {
  return runOn(await forkSql(base.sql), base.pushed, moves, checks, allowance);
}

/** Runs the moves on the given store and records the resulting rows, statements and meter. */
async function runOn(sql: Sql, pushed: PushedObjects, moves: RefMove[], checks: NewChecks, allowance: Partial<Allowance> = {}): Promise<Run> {
  const log: Statement[] = [];
  const meter = meterOf(allowance);
  const d = new Db(logging(sql, log), meter);
  let results: RefResult[] = [];
  let threw: string | null = null;

  try {
    results = await d.transaction((tx) => moveRefs(tx, moves, pushed, checks));
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e);
  }

  const column = async (query: string) => (await sql.execute<Row>(query)).map((r) => Object.values(r).map((v) => (v === null ? null : String(v))));

  return {
    results,
    threw,
    quarantine: (await column("SELECT oid FROM quarantine ORDER BY oid")).map(([oid]) => oid ?? ""),
    special: (await column("SELECT oid, kind, problem FROM special ORDER BY oid, kind")).map(([oid, kind, problem]): [string, string, string | null] => [oid ?? "", kind ?? "", problem ?? null]),
    refs: (await column("SELECT name, oid FROM refs ORDER BY name")).map(([name, oid]): [string, string] => [name ?? "", oid ?? ""]),
    left: { bytes: meter.left("bytes"), items: meter.left("items"), reach: meter.left("reach") },
    reads: log.filter(([q]) => !q.startsWith(KEEP) && !q.startsWith("INSERT OR IGNORE INTO parents")),
    keeps: log.filter(([q]) => q.startsWith(KEEP)),
  };
}

/** Counts the work of addon checks into the supplied counter. */
function rustOf(into: { work: number }): NewChecks {
  return rustChecks(checksOf(addon), (w) => {
    into.work += w;
  });
}

async function checked(o: Objects, moves: RefMove[], options: { allowance?: Partial<Allowance>; most?: number } = {}) {
  const work = { work: 0 };
  const base = await database(o, options.most);
  const sql = await forkSql(base.sql);

  if (o.kept.length > 0 && o.keptBy === null) await sql.execute(SET_META, BY, "rust");

  const r = await runOn(sql, base.pushed, moves, rustOf(work), options.allowance);

  return { r, work: work.work };
}

/** What each move came to, as a pusher is told it: `ok`, or the reason, ids written `<id>`; or what the call threw. */
const told = (r: Run) => r.threw ?? r.results.map((m) => `${m.name} ${m.ok ? "ok" : m.reason.replace(/[0-9a-f]{40}/g, "<id>")}`);

const GOOD_MODULES = '[submodule "lib"]\n\tpath = lib\n\turl = https://example.com/lib\n';
const BAD_MODULES = '[submodule "lib"]\n\tpath = lib\n\turl = -x\n';

const branch = (name: string, to: string, expect: string | null = null): RefMove => ({ name: `refs/heads/${name}`, expect, to });

it("keeps each pushed body once without copying it", () => {
  const first = Buffer.from("first");
  const second = Buffer.from("second");
  const pushed = new PushedObjects(first.length + second.length);

  pushed.add(nothing(1), "commit", first);
  pushed.add(nothing(1), "commit", first);
  pushed.add(nothing(2), "tree", second);

  assert.equal(pushed.get(nothing(1))?.data, first);
  assert.equal(pushed.get(nothing(2))?.data, second);
});

describe("a push's check", () => {
  it("a clone-sized first push, from git: every move whole, every object reached out of quarantine", { timeout: 60_000 }, async () => {
    const git = new Git();

    try {
      git.write(".gitmodules", GOOD_MODULES);

      for (let i = 0; i < 40; i++) {
        git.write(`src/d${i % 5}/f${i}.txt`, `${i}\n`);
        git.write("README", `r ${i}\n`);
        git.commit(`c ${i}`);
      }

      git.run("tag", "-a", "v1", "-m", "v1", "HEAD~10");

      const o = new Objects();

      for (const [oid, x] of git.objects()) o.all.set(oid, { type: x.type, data: x.data, at: "pushed" });

      const { r, work } = await checked(o, [branch("main", git.run("rev-parse", "HEAD")), { name: "refs/tags/v1", expect: null, to: git.run("rev-parse", "v1") }]);

      assert.deepEqual(told(r), ["refs/heads/main ok", "refs/tags/v1 ok"]);
      // Every object in the fixture is reachable, so publishing the refs empties quarantine.
      assert.deepEqual(r.quarantine, []);
      assert.equal(r.reads.length, 13);
      assert.ok(work > o.all.size, String(work));
    } finally {
      git.remove();
    }
  });

  it("an incremental push on published history: the walk stops at what is out of quarantine", async () => {
    const o = new Objects();
    const old = o.commit(o.tree([["100644", "a", o.blob("a\n", "out")]], "out"), [], "out");
    const tip = o.commit(o.tree([["100644", "a", o.blob("a\n", "out")], ["100644", "b", o.blob("b\n")]]), [old]);

    o.refs.push(["refs/heads/main", old]);

    const { r } = await checked(o, [branch("main", tip, old)]);

    assert.deepEqual([told(r), r.quarantine, r.reads.length], [["refs/heads/main ok"], [], 4]);
  });

  it("a missing object at each depth: a tree, a parent, a blob, a subtree two below, a tag's object", async () => {
    const o = new Objects();
    const deep = o.tree([["40000", "d", o.tree([["40000", "e", o.tree([["100644", "f", nothing(1)]])]])]]);

    const moves = [
      branch("tree", o.commit(nothing(2))),
      branch("parent", o.commit(o.tree([]), [nothing(3)])),
      branch("blob", o.commit(o.tree([["100644", "a", nothing(4)]]))),
      branch("deep", o.commit(deep)),
      { name: "refs/tags/t", expect: null, to: o.put("tag", Buffer.from(`object ${nothing(5)}\ntype commit\ntag t\ntagger ${WHO}\n\nm\n`)) },
    ];

    const { r } = await checked(o, moves);

    assert.deepEqual(told(r), ["refs/heads/tree missing tree <id>", "refs/heads/parent missing commit <id>", "refs/heads/blob missing blob <id>", "refs/heads/deep missing blob <id>", "refs/tags/t missing commit <id>"]);
    assert.equal(r.reads.length, 15);
  });

  it("a wrong type, and an object git's fsck refuses", async () => {
    const o = new Objects();
    const blob = o.blob("x\n");
    const moves = [branch("dir", o.commit(o.tree([["40000", "d", blob]]))), branch("mode", o.commit(o.rawTree([["100645", "a", blob]]))), branch("twice", o.commit(o.rawTree([["100644", "a", blob], ["100644", "a", blob]])))];
    const { r } = await checked(o, moves);

    assert.deepEqual(told(r), ["refs/heads/dir <id> is a blob, not a tree", "refs/heads/mode tree <id>: bad mode", "refs/heads/twice tree <id>: duplicate entry"]);
    assert.equal(r.reads.length, 6);
  });

  it("refuses non-blob special files for their type and caches no verdict", async () => {
    const o = new Objects();
    const wrong = o.tree([["100644", "a", o.blob("a")]]);
    const tip = o.commit(o.tree([["100644", ".gitattributes", wrong], ["100644", ".gitmodules", wrong]]));
    const { r } = await checked(o, [branch("main", tip)]);

    assert.deepEqual([told(r), r.special, r.keeps], [["refs/heads/main <id> is a tree, not a blob"], [], []]);
  });

  for (const { order, reads } of [
    { order: ["good", "bad", "good2"], reads: 11 },
    { order: ["bad", "good", "good2"], reads: 11 },
    { order: ["good2", "bad", "good"], reads: 10 },
  ]) {
    it(`several moves in one push, ${order.join(" then ")}: each judged on its own, on one graph`, async () => {
      const o = new Objects();
      const tree = o.tree([["100644", "x", o.blob("x\n")]]);
      const good = o.commit(tree, [], "pushed", "good\n");

      const tips = new Map([
        ["good", good],
        ["bad", o.commit(tree, [nothing(6)], "pushed", "bad\n")],
        ["good2", o.commit(tree, [good], "pushed", "good2\n")],
      ]);

      const { r } = await checked(o, order.map((n) => branch(n, tips.get(n) ?? "")));

      assert.deepEqual(told(r), order.map((n) => `refs/heads/${n} ${n === "bad" ? "missing commit <id>" : "ok"}`));
      assert.equal(r.reads.length, reads);
    });
  }

  it("special files good, bad, and judged already (as whole and as a problem): each verdict kept once", async () => {
    const o = new Objects();
    const good = o.blob(GOOD_MODULES);
    const bad = o.blob(BAD_MODULES);
    const judgedWhole = o.blob(`${BAD_MODULES}# judged whole\n`);
    const judgedBad = o.blob(`${GOOD_MODULES}# judged bad\n`);

    o.kept.push([judgedWhole, "gitmodules", null], [judgedBad, "gitmodules", "a problem kept: -x"]);

    const [attr0 = "", attr1 = "", attr2 = "", attr3 = ""] = [0, 1, 2, 3].map((i) => o.blob(`*.c text\n# ${i}\n`));

    const moves = [[good, attr0], [bad, attr1], [judgedWhole, attr2], [judgedBad, attr3]].map(([blob = "", attr = ""], i) =>
      branch(`m${i}`, o.commit(o.tree([["100644", ".gitmodules", blob], ["100644", ".gitattributes", attr]]))));

    const { r } = await checked(o, moves);

    assert.deepEqual(told(r), ["refs/heads/m0 ok", "refs/heads/m1 blob <id>: disallowed submodule url", "refs/heads/m2 ok", "refs/heads/m3 blob <id>: a problem kept: -x"]);

    // Two verdicts were already kept. Each of the four attributes and two new modules is judged once.
    const kept = [
      [attr0, "gitattributes", null], [good, "gitmodules", null],
      [attr1, "gitattributes", null], [bad, "gitmodules", "disallowed submodule url"],
      [attr2, "gitattributes", null], [attr3, "gitattributes", null],
    ];

    assert.deepEqual(r.keeps, kept.map((row) => ["INSERT OR REPLACE INTO special (oid, kind, problem) VALUES (?, ?, ?)", ...row]));
    assert.deepEqual(r.special, [...kept, ...o.kept].toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))));
    assert.equal(r.reads.length, 26);
  });

  it("a push in two steps, its tree first and its .gitmodules after: nothing kept on the missing blob, and the second push reads it", async () => {
    const o = new Objects();
    const modules = Buffer.from('[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n');
    const blob = hashObject("blob", modules);
    const moves = [branch("main", o.commit(o.tree([["100644", ".gitmodules", blob]])))];
    const base = await database(o);
    const sql = await forkSql(base.sql);
    const work = { work: 0 };
    const first = await runOn(sql, base.pushed, moves, rustOf(work));

    assert.deepEqual(told(first), ["refs/heads/main missing blob <id>"]);
    assert.deepEqual(first.special, []);

    // There is no verdict or body lookup for a special file whose blob is missing.
    const asks = first.reads.filter((s) => s[0].includes("FROM special") || s[0].startsWith("SELECT type, size") || modeStatements(first).includes(s));

    assert.deepEqual([first.reads.length, asks.length], [3, 0]);

    // The second push brings the blob, on what the first left: its tree and commit in quarantine.
    const pushed = new PushedObjects();

    pushed.add(blob, "blob", modules);
    await new Db(sql, meterOf()).transaction((tx) => tx.putObjects([{ o: { oid: blob, type: "blob", size: modules.length, z: compress(modules) } }]));

    const second = await runOn(sql, pushed, moves, rustOf(work));
    // The store first records the verdict version when the second push brings the blob.
    const recorded = second.reads.filter(([q]) => q === FORGET || q === SET_META);

    assert.equal(second.reads.length, 9);
    assert.deepEqual(recorded, [[FORGET], [SET_META, BY, "rust"]]);
    assert.deepEqual(told(second), ["refs/heads/main blob <id>: disallowed submodule name"]);
  });

  it("a meter spent among special files: refused in the meter's words and no verdict kept", async () => {
    const o = new Objects();
    const attributes = o.blob(`*.c text\n${"# x\n".repeat(750)}`);
    const tip = o.commit(o.tree([["100644", ".gitattributes", attributes], ["100644", ".gitmodules", o.blob(`${GOOD_MODULES}${"# x\n".repeat(750)}`)]]));
    const allowance = { bytes: 4000 };
    const { r } = await checked(o, [branch("main", tip)], { allowance });
    const spent = `refs/heads/main the request inflates to over ${4000 / 2 ** 20} MiB`;

    // The first blob fits in the meter. The second costs more than the remaining budget.
    assert.deepEqual(r.left, { bytes: 812, items: Infinity, reach: Infinity });
    assert.equal(r.reads.length, 8);
    assert.deepEqual([told(r), r.special], [[spent], []]);
  });

  it("a spent meter in the middle: the move is refused in the meter's words, its graph forgotten, and the next move walks again", async () => {
    const o = new Objects();
    const big = o.tree(Array.from({ length: 200 }, (_, i): [string, string, string] => ["100644", `f${String(i).padStart(3, "0")}`, o.blob(`${i}\n`)]));
    const first = o.commit(big, [], "pushed", "1\n");
    const second = o.commit(o.tree([["100644", "x", o.blob("x\n")]]), [], "pushed", "2\n");
    const { r } = await checked(o, [branch("a", first), branch("b", second)], { allowance: { bytes: 100 } });

    assert.deepEqual(told(r), ["a", "b"].map((n) => `refs/heads/${n} the request inflates to over ${100 / 2 ** 20} MiB`));

    // Enough for `first`'s commit and all of `second`, not for `big` (200 entries, ~6.4 KiB).
    const { r: partial } = await checked(o, [branch("a", first), branch("b", second)], { allowance: { bytes: 500 } });

    assert.deepEqual(told(partial), [`refs/heads/a the request inflates to over ${500 / 2 ** 20} MiB`, "refs/heads/b ok"]);

    const { r: whole } = await checked(o, [branch("a", first), branch("b", second)], { allowance: { bytes: 9600 } });

    assert.deepEqual([r.left, partial.left, whole.left], [2, 125, 2675].map((bytes) => ({ bytes, items: Infinity, reach: Infinity })));
    assert.deepEqual([r.reads.length, partial.reads.length, whole.reads.length], [4, 6, 8]);
    assert.deepEqual(told(whole), ["refs/heads/a ok", "refs/heads/b ok"]);
  });

  it("a push larger than what it keeps in memory: the bodies past it are read back", async () => {
    const o = new Objects();
    let tip = o.commit(o.tree([["100644", "a", o.blob("0\n")]]), [], "pushed", "0\n");

    for (let i = 1; i < 30; i++) tip = o.commit(o.tree([["100644", "a", o.blob(`${i}\n`)]]), [tip], "pushed", `${i}\n`);

    const { r } = await checked(o, [branch("main", tip)], { most: 2000 });

    assert.deepEqual(told(r), ["refs/heads/main ok"]);
    assert.equal(r.reads.length, 23);
    assert.ok(r.reads.some(([q]) => q.includes("FROM objects o LEFT JOIN quarantine")), "some bodies were read back");
  });

  it("more than 400 stored objects to look up in one step: a tree of 1,000 blobs in quarantine, one missing", async () => {
    const o = new Objects();
    const entries = Array.from({ length: 1000 }, (_, i): [string, string, string] => ["100644", `f${String(i).padStart(4, "0")}`, i === 777 ? nothing(7) : o.blob(`${i}\n`, "quarantined")]);
    const { r } = await checked(o, [branch("main", o.commit(o.tree(entries)))]);

    assert.deepEqual(told(r), ["refs/heads/main missing blob <id>"]);
    assert.equal(r.reads.length, 5);
    assert.equal(r.reads.filter(([q]) => q.includes("FROM objects o LEFT JOIN quarantine")).length, 3);
  });
});

describe("the check past its memory", () => {
  // The 64-parent cases are the same refusals at a small limit. The full-size ones are the inputs
  // that matter: a commit as large as a file may be, at the limits a repository runs with, where
  // reading the parents in JavaScript would cost hundreds of MiB of heap.
  const FULL = 32 << 20;
  const over = `the walk would hold over ${CHECK_BYTES} bytes`;

  for (const example of [
    { name: "malformed parents are refused before indexing", parents: "malformed", count: 64, budget: 4096, reason: "commit <id>: bad parent line" },
    { name: "repeated parents over the walk budget are refused before indexing", parents: "repeated", count: 64, budget: 1024, reason: "the walk would hold over 1024 bytes" },
    { name: "distinct parents over the walk budget are refused before indexing", parents: "distinct", count: 64, budget: 1024, reason: "the walk would hold over 1024 bytes" },
    { name: "repeated parents within the walk budget produce one row", parents: "repeated", count: 64, budget: 16_384, reason: null },
    { name: "a 32 MiB commit of malformed parents is refused before indexing", parents: "malformed", count: Math.floor(FULL / "parent invalid\n".length), budget: CHECK_BYTES, reason: "commit <id>: bad parent line" },
    { name: "a 32 MiB commit of one parent repeated is refused before indexing", parents: "repeated", count: Math.floor(FULL / 48), budget: CHECK_BYTES, reason: over },
    { name: "a 32 MiB commit of distinct parents is refused before indexing", parents: "absent", count: Math.floor(FULL / 48), budget: CHECK_BYTES, reason: over },
    { name: "100,000 copies of one parent produce one row", parents: "repeated", count: 100_000, budget: CHECK_BYTES, reason: null },
  ]) {
    it(example.name, async () => {
      const o = new Objects();
      const tree = o.tree([], "out");
      const parent = o.commit(tree, [], "out");

      const parents = Array.from({ length: example.count }, (_, i) => {
        if (example.parents === "distinct") return o.commit(tree, [], "out", `parent ${i}\n`);

        // Ids of the right shape that name nothing: 700,000 stored commits would be the test's cost, not the check's.
        if (example.parents === "absent") return i.toString(16).padStart(40, "0");

        return example.parents === "malformed" ? "invalid" : parent;
      });

      const tip = o.commit(tree, parents);
      const { sql, pushed } = await database(o);
      const initial = process.memoryUsage().heapUsed;
      let peak = initial;
      let inserts = 0;

      const watched = spied(sql, (q) => {
        peak = Math.max(peak, process.memoryUsage().heapUsed);

        if (q.startsWith("INSERT OR IGNORE INTO parents")) inserts++;
      });

      const check = rustChecks(checksOf(addon), () => {}, example.budget);
      const result = await runOn(watched, pushed, [branch("main", tip)], check);
      const rows = (await sql.execute("SELECT oid, parent FROM parents")).map((row) => ({ ...row }));

      assert.equal(result.threw, null);

      if (example.reason === null) {
        assert.deepEqual(told(result), ["refs/heads/main ok"]);
        assert.deepEqual([rows, inserts], [[{ oid: tip, parent }], 1]);
      } else {
        assert.deepEqual(told(result), [`refs/heads/main ${example.reason}`]);
        assert.deepEqual([rows, inserts], [[], 0]);
      }

      assert.ok(peak - initial < 8 << 20, `heap grew by ${peak - initial} bytes`);
    });
  }

  it("refuses as a limit and publishes nothing", async () => {
    const o = new Objects();
    const tree = o.tree(Array.from({ length: 300 }, (_, i): [string, string, string] => ["100644", `f${String(i).padStart(3, "0")}`, o.blob(`${i}\n`)]));
    const moves = [branch("main", o.commit(tree))];
    // A 4 KiB limit makes the fixture exhaust the walk budget without a huge tree.
    const small = rustChecks(checksOf(addon), () => {}, 4096);
    const r = await run(await database(o), moves, small);

    assert.deepEqual([told(r), r.refs, r.quarantine.length], [["refs/heads/main the walk would hold over 4096 bytes"], [], o.all.size]);
  });
});

/** A commit of a tree that names `modules` as its .gitmodules (and `extra`, for another tree), and the blob's id. */
function withModules(o: Objects, modules: string, extra = "") {
  const blob = o.blob(modules);
  const entries: [string, string, string][] = [["100644", ".gitmodules", blob]];

  if (extra) entries.push(["100644", "x", o.blob(extra)]);

  return { blob, tip: o.commit(o.tree(entries)) };
}

/** The reads of a special file's blob a run made. */
const blobReads = (r: Run) => r.reads.filter(([q]) => q.startsWith("SELECT type, size")).length;

describe("a store written by older code judges its special files again", () => {
  for (const { mode, modules, problem } of [
    // The old TypeScript check could cache this path as valid although Rust refuses it.
    { mode: "ts", modules: '[submodule "x"]\n\tpath = \\\xff-x\n', problem: "disallowed submodule path" },
    // Both implementations agreed on this verdict, which still has to be invalidated.
    { mode: "both", modules: GOOD_MODULES, problem: null },
  ]) {
    it(`verdicts marked ${mode} are forgotten and judged again, and verdictsBy becomes rust`, async () => {
      const o = new Objects();
      const { blob, tip } = withModules(o, modules);

      o.kept.push([blob, "gitmodules", null]);
      o.keptBy = mode;

      const base = await database(o);
      const sql = await forkSql(base.sql);
      const r = await runOn(sql, base.pushed, [branch("main", tip)], rustOf({ work: 0 }));
      const verdict = problem === null ? "ok" : `blob <id>: ${problem}`;

      assert.deepEqual([told(r), blobReads(r), modeStatements(r), await keptByOf(sql)], [[`refs/heads/main ${verdict}`], 1, [[READ_BY, BY], [FORGET], [SET_META, BY, "rust"]], "rust"]);
      assert.deepEqual(r.special, [[blob, "gitmodules", problem]]);
      assert.equal(r.keeps.length, 1);
    });
  }

  it("verdicts with no `verdictsBy` record, as stores from before the record kept them: forgotten and judged again", async () => {
    const o = new Objects();
    const { blob, tip } = withModules(o, GOOD_MODULES);

    o.kept.push([blob, "gitmodules", "a problem kept before"]);

    const base = await database(o);
    const sql = await forkSql(base.sql);
    const r = await runOn(sql, base.pushed, [branch("main", tip)], rustOf({ work: 0 }));

    assert.deepEqual([told(r), r.special, modeStatements(r), await keptByOf(sql)], [["refs/heads/main ok"], [[blob, "gitmodules", null]], [[READ_BY, BY], [FORGET], [SET_META, BY, "rust"]], "rust"]);
  });

  it("verdicts already marked `rust`: kept verdicts are reused, no blob is read again, and `verdictsBy` is written once", async () => {
    const o = new Objects();
    const { blob, tip } = withModules(o, GOOD_MODULES);
    const next = withModules(o, GOOD_MODULES, "next\n").tip;
    const base = await database(o);
    const sql = await forkSql(base.sql);
    const first = await runOn(sql, base.pushed, [branch("main", tip)], rustOf({ work: 0 }));
    const second = await runOn(sql, base.pushed, [branch("next", next)], rustOf({ work: 0 }));

    assert.deepEqual([told(first), told(second), second.special], [["refs/heads/main ok"], ["refs/heads/next ok"], [[blob, "gitmodules", null]]]);
    assert.deepEqual([modeStatements(first), first.keeps.length, blobReads(first)], [[[READ_BY, BY], [FORGET], [SET_META, BY, "rust"]], 1, 1]);
    assert.deepEqual([modeStatements(second), second.keeps.length, blobReads(second)], [[[READ_BY, BY]], 0, 0]);
  });

  it("a push that fails after the kept verdicts were forgotten leaves them, and the old `verdictsBy`, as they were", async () => {
    const o = new Objects();
    const { blob, tip } = withModules(o, GOOD_MODULES);

    o.kept.push([blob, "gitmodules", null]);
    o.keptBy = "ts";

    const base = await database(o);
    const sql = await forkSql(base.sql);
    const before = await dump(sql);

    const failing = (s: Sql): Sql => ({
      execute: <R extends Row = Row>(q: string, ...p: SqlValue[]) => (q.startsWith("INSERT INTO refs") ? Promise.reject(new Error("disk I/O error")) : s.execute<R>(q, ...p)),
      transaction: (fn) => s.transaction((tx) => fn(failing(tx))),
    });

    const r = await runOn(failing(sql), base.pushed, [branch("main", tip)], rustOf({ work: 0 }));

    assert.deepEqual([r.threw, modeStatements(r), blobReads(r)], ["disk I/O error", [[READ_BY, BY], [FORGET], [SET_META, BY, "rust"]], 1]);
    assert.deepEqual(before.filter((t) => t.startsWith("meta: ") || t.startsWith("special: ")), ['meta: [["k","verdictsBy"],["v","ts"]]', `special: [["oid","${blob}"],["kind","gitmodules"],["problem",null]]`]);
    assert.deepEqual(await dump(sql), before);
  });
});

/** A check that counts what was made and closed, through `make`; `fail` makes one call throw. */
function counting(make: NewCheck, fail?: (call: keyof Check) => Error | undefined) {
  const counts = { made: 0, closed: 0 };

  const at = (call: keyof Check) => {
    const e = fail?.(call);

    if (e) throw e;
  };

  const newCheck: NewCheck = (limits) => {
    const check = make(limits);

    counts.made += 1;

    return {
      root: (id, mustBe) => (at("root"), check.root(id, mustBe)),
      step: (maxIds) => (at("step"), check.step(maxIds)),
      answer: (answers) => (at("answer"), check.answer(answers)),
      specials: () => (at("specials"), check.specials()),
      kept: (id, kind, problem) => (at("kept"), check.kept(id, kind, problem)),
      judge: (id, kind, blob) => (at("judge"), check.judge(id, kind, blob)),
      refusal: () => (at("refusal"), check.refusal()),
      checked: () => (at("checked"), check.checked()),
      parentCount: () => (at("parentCount"), check.parentCount()),
      parents: (start, limit) => (at("parents"), check.parents(start, limit)),
      reached: (ids) => (at("reached"), check.reached(ids)),
      forget: () => (at("forget"), check.forget()),
      work: () => (at("work"), check.work()),
      close: () => {
        counts.closed += 1;
        check.close();
        at("close");
      },
    };
  };

  return { newCheck, counts };
}

/** Every row of every table of `sql`, sorted, a table a line: what a failure must leave as it was. */
async function dump(sql: Sql): Promise<string[]> {
  const tables = await sql.execute<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
  const out: string[] = [];

  for (const { name } of tables) {
    const rows = await sql.execute(`SELECT * FROM ${name}`);
    const lines = rows.map((r) => JSON.stringify(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v])));

    out.push(`${name}: ${lines.toSorted().join(" ")}`);
  }

  return out;
}

/** Adds either a published tip to check for reachability or a kept verdict to reuse. */
type Variant = { old?: boolean; kept?: boolean };

describe("the check fails closed", () => {
  /** Gives the check a valid ref, a bad special file and a tree too large for an inline lookup. */
  const push = (variant: Variant) => {
    const o = new Objects();
    const bad = o.commit(o.tree([["100644", ".gitmodules", o.blob(BAD_MODULES)], ["100644", "a", o.blob("a\n")]]), [], "pushed", "bad\n");
    const modules = o.blob(GOOD_MODULES);
    const good = o.commit(o.tree([["100644", ".gitmodules", modules]]), [], "pushed", "good\n");
    const wide = o.commit(o.tree(Array.from({ length: 1000 }, (_, i): [string, string, string] => ["100644", `f${String(i).padStart(4, "0")}`, o.blob(`${i}\n`)])), [], "pushed", "wide\n");
    const old = variant.old ? o.commit(o.tree([], "out"), [], "out", "old\n") : null;

    if (old !== null) o.refs.push(["refs/heads/good", old]);

    if (variant.kept) {
      o.kept.push([modules, "gitmodules", null]);
      o.keptBy = "rust";
    }

    return { o, moves: [branch("good", good, old), branch("bad", bad), branch("wide", wide)] };
  };

  /** Captures the rows around a check so a failed move can be compared with omitting it. */
  async function after(checks: NewChecks, options: { sql?: (s: Sql) => Sql; only?: string[]; variant?: Variant; allowance?: Partial<Allowance> } = {}) {
    const { o, moves } = push(options.variant ?? {});
    // Keep none of this push in memory so it exercises the database reads.
    const base = await database(o, 0);
    const fork = await forkSql(base.sql);
    const before = await dump(fork);
    const d = new Db(options.sql ? options.sql(fork) : fork, meterOf(options.allowance));
    const asked = moves.filter((m) => !options.only || options.only.includes(m.name.slice("refs/heads/".length)));
    let threw = "nothing";
    let results: RefResult[] = [];

    try {
      results = await d.transaction((tx) => moveRefs(tx, asked, base.pushed, checks));
    } catch (e) {
      threw = e instanceof Error ? e.message : String(e);
    }

    return { threw, results: results.map((r) => `${r.name} ${r.ok ? "ok" : r.reason.replace(/[0-9a-f]{40}/g, "<id>")}`), before, after: await dump(fork) };
  }

  const plain = () => rustChecks(checksOf(addon), () => {});

  it("past its memory limit: every move is refused with the limit's text, the database as it was, and each check closed", async () => {
    const { newCheck, counts } = counting(checksOf(addon));
    const a = await after(rustChecks(newCheck, () => {}, 64));

    assert.deepEqual([a.threw, a.results, a.after], ["nothing", ["good", "bad", "wide"].map((n) => `refs/heads/${n} the walk would hold over 64 bytes`), a.before]);
    assert.deepEqual(counts, { made: 3, closed: 3 });
  });

  // A kept verdict exercises kept, and an existing branch tip exercises reached.
  for (const call of ["root", "step", "answer", "specials", "judge", "kept", "refusal", "checked", "reached"] as const) {
    it(`a walk error at ${call}: the move is refused with its code, the database as if it had not been asked, and the check closed`, async () => {
      let thrown = false;

      const { newCheck, counts } = counting(checksOf(addon), (c) => {
        if (c !== call || thrown) return undefined;

        thrown = true;

        return Object.assign(new Error("on purpose"), { code: "walk.invariant", blame: "host" });
      });

      const variant = { kept: call === "kept", old: call === "reached" };
      const a = await after(rustChecks(newCheck, () => {}), { variant });
      const without = await after(plain(), { variant, only: ["bad", "wide"] });

      assert.deepEqual([a.threw, a.results], ["nothing", ["refs/heads/good the check could not finish (walk.invariant)", "refs/heads/bad blob <id>: disallowed submodule url", "refs/heads/wide ok"]]);
      assert.deepEqual(a.after, without.after);
      assert.notDeepEqual(a.after, a.before);
      assert.deepEqual(counts, { made: 2, closed: 2 });
    });
  }

  it("a check that panicked, whose every later call throws: its move alone is refused, and the next has a check of its own", async () => {
    let poisoned: "no" | "yes" | "closed" = "no";

    const { newCheck, counts } = counting(checksOf(addon), (c) => {
      if (c === "step" && poisoned === "no") {
        poisoned = "yes";

        return Object.assign(new Error("panicked"), { code: "napi.panic", blame: "host" });
      }

      if (c !== "work" || poisoned !== "yes") return undefined;

      poisoned = "closed";

      return Object.assign(new Error("poisoned"), { code: "napi.poisoned", blame: "host" });
    });

    const a = await after(rustChecks(newCheck, () => {}));

    assert.deepEqual([a.threw, a.results], ["nothing", ["refs/heads/good the check could not finish (napi.panic)", "refs/heads/bad blob <id>: disallowed submodule url", "refs/heads/wide ok"]]);
    assert.deepEqual(counts, { made: 2, closed: 2 });
  });

  it("a walk error at forget, as a spent meter makes the check forget: the push fails, and the database is as it was", async () => {
    const { newCheck, counts } = counting(checksOf(addon), (c) => (c === "forget" ? Object.assign(new Error("no forget"), { code: "walk.invariant", blame: "host" }) : undefined));
    const a = await after(rustChecks(newCheck, () => {}), { allowance: { bytes: 100 } });

    assert.deepEqual([a.threw, a.results, a.after], ["no forget", [], a.before]);
    assert.deepEqual(counts, { made: 1, closed: 1 });
  });

  it("a walk error at work, as the call's check is closed: the push fails, the check is closed still, and the database is as it was", async () => {
    const { newCheck, counts } = counting(checksOf(addon), (c) => (c === "work" ? Object.assign(new Error("no work"), { code: "walk.invariant", blame: "host" }) : undefined));
    const a = await after(rustChecks(newCheck, () => {}));

    assert.deepEqual([a.threw, a.results, a.after], ["no work", [], a.before]);
    assert.deepEqual(counts, { made: 1, closed: 1 });
  });

  for (const statement of ["SELECT o.oid", "SELECT oid, type, size, hex(z)", READ_BY, FORGET, "INSERT INTO meta", "SELECT oid, kind, problem FROM special", "SELECT type, size", KEEP, "DELETE FROM quarantine", "INSERT INTO refs"]) {
    it(`a database error at ${statement}: the push fails, the database is as it was, and every check is closed`, async () => {
      const { newCheck, counts } = counting(checksOf(addon));

      const failing = (s: Sql): Sql => ({
        execute: <R extends Row = Row>(q: string, ...p: SqlValue[]) => (q.startsWith(statement) ? Promise.reject(new Error("disk I/O error")) : s.execute<R>(q, ...p)),
        transaction: (fn) => s.transaction((tx) => fn(failing(tx))),
      });

      const a = await after(rustChecks(newCheck, () => {}), { sql: failing });

      assert.deepEqual([a.threw, a.results, a.after], ["disk I/O error", [], a.before]);
      assert.deepEqual(counts, { made: 1, closed: 1 });
    });
  }

  it("a close that throws: the push fails, and the database is as it was", async () => {
    const { newCheck, counts } = counting(checksOf(addon), (c) => (c === "close" ? Object.assign(new Error("no close"), { code: "napi.closed", blame: "host" }) : undefined));
    const a = await after(rustChecks(newCheck, () => {}));

    assert.deepEqual([a.threw, a.results, a.after], ["no close", [], a.before]);
    assert.deepEqual(counts, { made: 1, closed: 1 });
  });
});
