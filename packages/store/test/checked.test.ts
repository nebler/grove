// A push's check before its refs move (format/checked.ts), the TypeScript's against the Rust's,
// on two copies of one database: for each kind of push (a clone-sized first push, an incremental
// one on published history, a missing object at each depth, a wrong type, an object fsck refuses,
// several moves good and bad in each order, special files good, bad and judged already, a push in
// two steps, a spent meter, bodies past what a push keeps in memory, and more than 400 stored
// objects to look up in one step) the two give each move the same verdict, publish the same
// objects, keep the same verdicts on special files, leave the same on each counter of the meter,
// and issue the same reads in the same order, which `both` cannot see; what each move came to is
// written out. Where they differ is stated: the Rust's words for a problem stop before the input
// the TypeScript names after it (`wordedAlone`), it writes the verdicts it keeps once a root is
// settled rather than as it judges each, it does not read a special file's verdict or bytes
// where its blob is missing, and each records its own mode as the one whose verdicts the store
// keeps. Then `both`'s rule, a ref moved only where both say ok, with one side made to disagree; a
// store that changes mode, whose kept verdicts the new mode does not trust; and every way the
// Rust's check can fail, each failing closed. Skipped, saying
// so, until scripts/build-addon.sh has built the addon.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import { PushedObjects } from "../src/connected.js";
import { Db } from "../src/db.js";
import { type Check, type Checks, type NewCheck, type NewChecks, rustChecks, tsChecks } from "../src/format/checked.js";
import { type ObjectType, encodeCommit, encodeTree, hashObject } from "../src/format/objects.js";
import { Differences, type Mode, bothChecks, checks as checksInForce, checksOf, differences, inForce, wordedAlone } from "../src/format/switch.js";
import { compress } from "../src/format/zlib.js";
import type { Allowance } from "../src/meter.js";
import { type RefMove, type RefResult, moveRefs } from "../src/refs.js";
import type { Row, Sql, SqlValue } from "../src/sql.js";
import { migrate } from "../src/storage.js";
import { Git } from "./oracle.js";
import { meterOf } from "./repos.js";
import { forkSql, memorySql } from "./sqlite.js";

const addonBuilt = existsSync(new URL("../../../crates/format-napi/grove-format.node", import.meta.url));
const addon = addonBuilt ? await import("grove-format-napi") : undefined;
const needsAddon = addonBuilt ? false : "the addon is not built: run scripts/build-addon.sh";

const WHO = "t <t@t> 0 +0000";

type At = "pushed" | "quarantined" | "out";

// Every object a test of this file made, by id: the input a refusal in other words names is read from it.
const made = new Map<string, Buffer>();

/** The objects of a database to check, each the push's own, stored in quarantine, or out of it; the verdicts kept, and the mode whose checks kept them; the refs there before. */
class Objects {
  readonly all = new Map<string, { type: ObjectType; data: Buffer; at: At }>();
  readonly kept: [string, "gitmodules" | "gitattributes", string | null][] = [];
  keptBy: Mode | null = null;
  readonly refs: [string, string][] = [];

  put(type: ObjectType, data: Buffer, at: At = "pushed"): string {
    const oid = hashObject(type, data);

    this.all.set(oid, { type, data, at });
    made.set(oid, data);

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
const KEEP_STATEMENT = `${KEEP} (oid, kind, problem) VALUES (?, ?, ?)`;

// The store's record of the mode whose checks kept the verdicts on special files: read before a
// check reads kept verdicts, and where it names another mode, the verdicts forgotten and the
// mode in force written.
const BY = "verdictsBy";
const READ_BY = "SELECT v FROM meta WHERE k = ?";
const FORGET = "DELETE FROM special";
const SET_META = "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v";

/** The mode `sql`'s store says kept its verdicts, or null. */
const keptByOf = async (sql: Sql) => (await sql.execute<{ v: string }>(READ_BY, BY))[0]?.v ?? null;

/** Statements of `r` that read, forget or write the mode whose verdicts are kept. */
const modeStatements = (r: Run) => r.reads.filter(([q, k]) => q === FORGET || ((q === READ_BY || q === SET_META) && k === BY));

/** One push's `moves` on a copy of `base`, checked by `checks`, on a meter of `allowance`. */
async function run(base: { sql: Sql; pushed: PushedObjects }, moves: RefMove[], checks: NewChecks, allowance: Partial<Allowance> = {}): Promise<Run> {
  return runOn(await forkSql(base.sql), base.pushed, moves, checks, allowance);
}

/** One push's `moves` on `sql`, its own objects `pushed`, as `run`. */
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
    reads: log.filter(([q]) => !q.startsWith(KEEP)),
    keeps: log.filter(([q]) => q.startsWith(KEEP)),
  };
}

/** The object a refusal names (`tree <id>: …`), as a test made it. */
const namedIn = (reason: string) => made.get(/^(?:tree|blob) ([0-9a-f]{40}): /.exec(reason)?.[1] ?? "") ?? null;

/** `ts`'s text in the Rust's words where the two differ in them alone: the TypeScript's `bad mode 100645` is the Rust's `bad mode`. */
const inRustsWords = (ts: string, rust: string | undefined) => (rust !== undefined && wordedAlone(ts, rust, namedIn(rust)) !== undefined ? rust : ts);

/** A kept problem's text on the blob `oid` in the Rust's words, as above. */
const keptInRustsWords = (oid: string, ts: string | null, rust: string | null | undefined) =>
  ts === null || rust === undefined || rust === null ? ts : inRustsWords(`blob ${oid}: ${ts}`, `blob ${oid}: ${rust}`).slice(47);

/** A kept problem's text, as a statement holds it. */
const textOf = (v: SqlValue | undefined) => (v === null || v === undefined ? null : String(v));

/** The TypeScript's run told in the Rust's words, where the two differ in them alone. */
function inWords(ts: Run, rust: Run): Run {
  const results = ts.results.map((r, i) => {
    const other = rust.results[i];

    return r.ok || !other || other.ok ? r : { ...r, reason: inRustsWords(r.reason, other.reason) };
  });

  const special = ts.special.map(([oid, kind, problem]): [string, string, string | null] => [oid, kind, keptInRustsWords(oid, problem, rust.special.find(([o, k]) => o === oid && k === kind)?.[2])]);
  const keeps = ts.keeps.map(([q, oid, kind, problem], i): Statement => [q, oid ?? null, kind ?? null, keptInRustsWords(String(oid), textOf(problem), textOf(rust.keeps[i]?.[3]))]);
  // The one statement the two issue otherwise: each records its own mode as the one whose verdicts are kept.
  const reads = ts.reads.map((s): Statement => (s[0] === SET_META && s[1] === BY && s[2] === "ts" ? [SET_META, BY, "rust"] : s));

  return { ...ts, results, special, keeps, reads };
}

/** The Rust's checks, counting their work into `into`. */
function rustOf(into: { work: number }): NewChecks {
  if (!addon) throw new Error("the addon is not built");

  return rustChecks(checksOf(addon), (w) => {
    into.work += w;
  });
}

/** The same push by the TypeScript and by the Rust, each on a copy of one database, and the Rust's work. */
async function bothWays(o: Objects, moves: RefMove[], options: { allowance?: Partial<Allowance>; most?: number } = {}) {
  if (!addon) throw new Error("the addon is not built");

  let work = 0;
  const base = await database(o, options.most);

  /** A copy of the base whose kept verdicts, if any, are `mode`'s, so that its check reads them. */
  const keptAs = async (mode: Mode) => {
    const sql = await forkSql(base.sql);

    if (o.kept.length > 0) await sql.execute(SET_META, BY, mode);

    return sql;
  };

  const ts = await runOn(await keptAs("ts"), base.pushed, moves, tsChecks, options.allowance);

  const rust = await runOn(await keptAs("rust"), base.pushed, moves, rustChecks(checksOf(addon), (w) => {
    work += w;
  }), options.allowance);

  return { ts, rust, work };
}

/** What each move came to, as a pusher is told it: `ok`, or the reason, ids written `<id>`; or what the call threw. */
const told = (r: Run) => r.threw ?? r.results.map((m) => `${m.name} ${m.ok ? "ok" : m.reason.replace(/[0-9a-f]{40}/g, "<id>")}`);

const GOOD_MODULES = '[submodule "lib"]\n\tpath = lib\n\turl = https://example.com/lib\n';
const BAD_MODULES = '[submodule "lib"]\n\tpath = lib\n\turl = -x\n';

const branch = (name: string, to: string, expect: string | null = null): RefMove => ({ name: `refs/heads/${name}`, expect, to });

describe("a push's check, the TypeScript's and the Rust's", { skip: needsAddon }, () => {
  it("a clone-sized first push, from git: every move whole, every object reached out of quarantine, the same reads", { timeout: 60_000 }, async () => {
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

      const { ts, rust, work } = await bothWays(o, [branch("main", git.run("rev-parse", "HEAD")), { name: "refs/tags/v1", expect: null, to: git.run("rev-parse", "v1") }]);

      assert.deepEqual(rust, inWords(ts, rust));
      assert.deepEqual(told(ts), ["refs/heads/main ok", "refs/tags/v1 ok"]);
      // Everything left quarantine but nothing: every object git made is reached.
      assert.deepEqual(ts.quarantine, []);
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

    const { ts, rust } = await bothWays(o, [branch("main", tip, old)]);

    assert.deepEqual(rust, inWords(ts, rust));
    assert.deepEqual([told(ts), ts.quarantine], [["refs/heads/main ok"], []]);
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

    const { ts, rust } = await bothWays(o, moves);

    assert.deepEqual(rust, inWords(ts, rust));
    assert.deepEqual(told(ts), ["refs/heads/tree missing tree <id>", "refs/heads/parent missing commit <id>", "refs/heads/blob missing blob <id>", "refs/heads/deep missing blob <id>", "refs/tags/t missing commit <id>"]);
  });

  it("a wrong type, and an object git's fsck refuses: the Rust's words stop before the input", async () => {
    const o = new Objects();
    const blob = o.blob("x\n");
    const moves = [branch("dir", o.commit(o.tree([["40000", "d", blob]]))), branch("mode", o.commit(o.rawTree([["100645", "a", blob]]))), branch("twice", o.commit(o.rawTree([["100644", "a", blob], ["100644", "a", blob]])))];
    const { ts, rust } = await bothWays(o, moves);

    assert.deepEqual(rust, inWords(ts, rust));
    assert.deepEqual([told(ts), told(rust)], [
      ["refs/heads/dir <id> is a blob, not a tree", "refs/heads/mode tree <id>: bad mode 100645", 'refs/heads/twice tree <id>: duplicate entry "a"'],
      ["refs/heads/dir <id> is a blob, not a tree", "refs/heads/mode tree <id>: bad mode", "refs/heads/twice tree <id>: duplicate entry"],
    ]);
  });

  for (const order of [["good", "bad", "good2"], ["bad", "good", "good2"], ["good2", "bad", "good"]]) {
    it(`several moves in one push, ${order.join(" then ")}: each judged on its own, on one graph`, async () => {
      const o = new Objects();
      const tree = o.tree([["100644", "x", o.blob("x\n")]]);
      const good = o.commit(tree, [], "pushed", "good\n");

      const tips = new Map([
        ["good", good],
        ["bad", o.commit(tree, [nothing(6)], "pushed", "bad\n")],
        ["good2", o.commit(tree, [good], "pushed", "good2\n")],
      ]);

      const { ts, rust } = await bothWays(o, order.map((n) => branch(n, tips.get(n) ?? "")));

      assert.deepEqual(rust, inWords(ts, rust));
      assert.deepEqual(told(ts), order.map((n) => `refs/heads/${n} ${n === "bad" ? "missing commit <id>" : "ok"}`));
    });
  }

  it("special files good, bad, and judged already (as whole and as a problem): each verdict kept once, the same", async () => {
    const o = new Objects();
    const good = o.blob(GOOD_MODULES);
    const bad = o.blob(BAD_MODULES);
    const judgedWhole = o.blob(`${BAD_MODULES}# judged whole\n`);
    const judgedBad = o.blob(`${GOOD_MODULES}# judged bad\n`);

    o.kept.push([judgedWhole, "gitmodules", null], [judgedBad, "gitmodules", "a problem kept: -x"]);

    const moves = [good, bad, judgedWhole, judgedBad].map((b, i) => branch(`m${i}`, o.commit(o.tree([["100644", ".gitmodules", b], ["100644", ".gitattributes", o.blob(`*.c text\n# ${i}\n`)]]))));
    const { ts, rust } = await bothWays(o, moves);

    assert.deepEqual(rust, inWords(ts, rust));
    assert.deepEqual(told(ts), ["refs/heads/m0 ok", "refs/heads/m1 blob <id>: disallowed submodule url: -x", "refs/heads/m2 ok", "refs/heads/m3 blob <id>: a problem kept: -x"]);
    // Two kept before; each blob new as each name it has, once: four .gitattributes and two .gitmodules.
    assert.deepEqual([ts.special.length, ts.keeps.length, rust.keeps.length], [8, 6, 6]);
  });

  it("a push in two steps, its tree first and its .gitmodules after: nothing kept on the missing blob, and the second push reads it", async () => {
    const o = new Objects();
    const modules = Buffer.from('[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n');
    const blob = hashObject("blob", modules);

    made.set(blob, modules);

    const moves = [branch("main", o.commit(o.tree([["100644", ".gitmodules", blob]])))];
    const base = await database(o);
    const [tsSql, rustSql] = [await forkSql(base.sql), await forkSql(base.sql)];
    const work = { work: 0 };
    const first = { ts: await runOn(tsSql, base.pushed, moves, tsChecks), rust: await runOn(rustSql, base.pushed, moves, rustOf(work)) };

    assert.deepEqual(told(first.ts), ["refs/heads/main missing blob <id>"]);
    assert.deepEqual([first.ts.special, first.rust.special], [[], []]);

    // The one read the two make otherwise: the TypeScript asks for the verdict and the bytes of a
    // special file whose blob the walk found missing, and the Rust hands out no such file.
    // Asking for a verdict, the TypeScript first reads (and here writes) which mode's the kept verdicts are.
    const asks = (r: Run) => r.reads.filter((s) => s[0].includes("FROM special") || s[0].startsWith("SELECT type, size") || modeStatements(r).includes(s));

    assert.deepEqual([asks(first.ts).length, asks(first.rust).length], [5, 0]);
    assert.deepEqual(first.rust, { ...inWords(first.ts, first.rust), reads: first.ts.reads.filter((q) => !asks(first.ts).includes(q)) });

    // The second push brings the blob, on what the first left: its tree and commit in quarantine.
    const pushed = new PushedObjects();

    pushed.add(blob, "blob", modules);

    for (const sql of [tsSql, rustSql]) await new Db(sql, meterOf()).transaction((tx) => tx.putObjects([{ o: { oid: blob, type: "blob", size: modules.length, z: compress(modules) } }]));

    const second = { ts: await runOn(tsSql, pushed, moves, tsChecks), rust: await runOn(rustSql, pushed, moves, rustOf(work)) };
    // The Rust, which asked for no verdict at the first push, records its mode at the second; the TypeScript did at the first.
    const recorded = second.rust.reads.filter(([q]) => q === FORGET || q === SET_META);

    assert.deepEqual(recorded, [[FORGET], [SET_META, BY, "rust"]]);
    assert.deepEqual({ ...second.rust, reads: second.rust.reads.filter((s) => !recorded.includes(s)) }, inWords(second.ts, second.rust));
    assert.deepEqual(told(second.ts), ["refs/heads/main blob <id>: disallowed submodule name: ../../hooks"]);
  });

  it("a meter spent among special files: the same refusal and meter left, the TypeScript has kept the verdict it reached and the Rust none, and under both none is kept", async () => {
    if (!addon) return;

    const o = new Objects();
    const attributes = o.blob(`*.c text\n${"# x\n".repeat(750)}`);
    const tip = o.commit(o.tree([["100644", ".gitattributes", attributes], ["100644", ".gitmodules", o.blob(`${GOOD_MODULES}${"# x\n".repeat(750)}`)]]));
    // Enough for the first blob read, not for the second.
    const allowance = { bytes: 4000 };
    const { ts, rust } = await bothWays(o, [branch("main", tip)], { allowance });
    const spent = `refs/heads/main the request inflates to over ${4000 / 2 ** 20} MiB`;

    assert.deepEqual([told(ts), told(rust), ts.left, ts.special, rust.special], [[spent], [spent], rust.left, [[attributes, "gitattributes", null]], []]);

    const differences = new Differences(() => {});
    const both = await run(await database(o), [branch("main", tip)], bothOf(differences), allowance);

    assert.deepEqual([told(both), both.special, both.left, differences.count], [[spent], [], rust.left, 0]);
  });

  it("a spent meter in the middle: the move is refused in the meter's words, its graph forgotten, and the next move walks again", async () => {
    const o = new Objects();
    const big = o.tree(Array.from({ length: 200 }, (_, i): [string, string, string] => ["100644", `f${String(i).padStart(3, "0")}`, o.blob(`${i}\n`)]));
    const first = o.commit(big, [], "pushed", "1\n");
    const second = o.commit(o.tree([["100644", "x", o.blob("x\n")]]), [], "pushed", "2\n");

    for (const bytes of [100, 9000, 9600]) {
      const { ts, rust } = await bothWays(o, [branch("a", first), branch("b", second)], { allowance: { bytes } });

      assert.deepEqual(rust, inWords(ts, rust), String(bytes));
    }

    const { ts } = await bothWays(o, [branch("a", first), branch("b", second)], { allowance: { bytes: 100 } });

    assert.deepEqual(told(ts), ["a", "b"].map((n) => `refs/heads/${n} the request inflates to over ${100 / 2 ** 20} MiB`));
  });

  it("a push larger than what it keeps in memory: the bodies past it read back, the same verdicts and reads", async () => {
    const o = new Objects();
    let tip = o.commit(o.tree([["100644", "a", o.blob("0\n")]]), [], "pushed", "0\n");

    for (let i = 1; i < 30; i++) tip = o.commit(o.tree([["100644", "a", o.blob(`${i}\n`)]]), [tip], "pushed", `${i}\n`);

    const { ts, rust } = await bothWays(o, [branch("main", tip)], { most: 2000 });

    assert.deepEqual(rust, inWords(ts, rust));
    assert.deepEqual(told(ts), ["refs/heads/main ok"]);
    assert.ok(ts.reads.some(([q]) => q.includes("FROM objects o LEFT JOIN quarantine")), "some bodies were read back");
  });

  it("more than 400 stored objects to look up in one step: a tree of 1,000 blobs in quarantine, one missing", async () => {
    const o = new Objects();
    const entries = Array.from({ length: 1000 }, (_, i): [string, string, string] => ["100644", `f${String(i).padStart(4, "0")}`, i === 777 ? nothing(7) : o.blob(`${i}\n`, "quarantined")]);
    const { ts, rust } = await bothWays(o, [branch("main", o.commit(o.tree(entries)))]);

    assert.deepEqual(rust, inWords(ts, rust));
    assert.deepEqual(told(ts), ["refs/heads/main missing blob <id>"]);
    assert.equal(ts.reads.filter(([q]) => q.includes("FROM objects o LEFT JOIN quarantine")).length, 3);
  });
});

describe("where the two differ: the Rust's check past its memory", { skip: needsAddon }, () => {
  it("where the TypeScript's check answers: the same push, the Rust's past its memory, is refused as a limit, a difference under both", async () => {
    if (!addon) return;

    const o = new Objects();
    const tree = o.tree(Array.from({ length: 300 }, (_, i): [string, string, string] => ["100644", `f${String(i).padStart(3, "0")}`, o.blob(`${i}\n`)]));
    const moves = [branch("main", o.commit(tree))];
    // 4 KiB stands for CHECK_BYTES, which only a push of millions of names passes. Under both, the
    // check goes through the switch's comparison, which logs the difference.
    const small = rustChecks(checksOf(addon), () => {}, 4096);
    const checks = inForce.mode === "both" ? bothChecks(tsChecks, small, differences) : small;
    const base = await database(o);
    const before = differences.count;
    const [ts, rust] = [await run(base, moves, tsChecks), await run(base, moves, checks)];

    assert.deepEqual([told(ts), told(rust), rust.refs, rust.quarantine.length], [["refs/heads/main ok"], ["refs/heads/main the walk would hold over 4096 bytes"], [], o.all.size]);
    assert.equal(differences.count - before, inForce.mode === "both" ? 1 : 0);
  });
});

/** One side of `both`, `mode`'s, that always says `verdict`, closing nothing it did not open. */
function saying(mode: Mode, verdict: { ok: true } | { ok: false; reason: string }): NewChecks {
  return () => ({
    mode,
    check: (_store, root) => Promise.resolve(verdict.ok ? { ok: true, checked: [root.oid], oldReached: true } : verdict),
    forget: () => {},
    close: () => {},
  });
}

describe("wordedAlone: the TypeScript's text beyond the Rust's is the input at fault, read from the object", () => {
  const blob = "ab".repeat(20);
  const tree = (entries: [string, string][]) => Buffer.concat(entries.map(([mode, name]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(blob, "hex")])));
  const id = "cd".repeat(20);

  // Each form: the object, the Rust's words, the TypeScript's, and a text as long that is not the input.
  const forms: [string, Buffer, string, string, string][] = [
    ["bad mode", tree([["100645", "a"]]), "tree", "bad mode 100645", "bad mode unrelated extra diagnostic"],
    ["bad name", tree([["100644", "a/b"]]), "tree", 'bad name "a/b"', 'bad name "a/c"'],
    ["duplicate entry", tree([["100644", "a"], ["100644", "a"]]), "tree", 'duplicate entry "a"', 'duplicate entry "a" twice'],
    ["disallowed submodule name", Buffer.from('[submodule "../../hooks"]\n\tpath = x\n'), "blob", "disallowed submodule name: ../../hooks", "disallowed submodule name: x"],
    ["disallowed submodule name", Buffer.from('[submodule ""]\n\tpath = x\n'), "blob", "disallowed submodule name: ", "disallowed submodule name: and more"],
    ["disallowed submodule url", Buffer.from(BAD_MODULES), "blob", "disallowed submodule url: -x", "disallowed submodule url: -x, and why"],
    ["disallowed submodule path", Buffer.from('[submodule "x"]\n\tpath =\x0b-x\n'), "blob", "disallowed submodule path: -x", "disallowed submodule path: x"],
    ["disallowed submodule update setting", Buffer.from('[submodule "x"]\n\tupdate = !rm -rf /\n'), "blob", "disallowed submodule update setting: !rm -rf /", "disallowed submodule update setting: !rm"],
  ];

  for (const [words, object, type, ts, other] of forms) {
    it(`${ts}: wording where the object holds the input, counted where it does not, or where the object is not at hand`, () => {
      const rust = `${type} ${id}: ${words}`;

      assert.deepEqual(
        [wordedAlone(`${type} ${id}: ${ts}`, rust, object), wordedAlone(`${type} ${id}: ${other}`, rust, object), wordedAlone(`${type} ${id}: ${ts}`, rust, null)],
        [words, undefined, undefined],
      );
    });
  }

  it("two refusals of other objects, or of other problems, are not wording", () => {
    const object = tree([["100645", "a"]]);

    assert.deepEqual(
      [wordedAlone(`tree ${id}: bad mode 100645`, `tree ${blob}: bad mode`, object), wordedAlone(`tree ${id}: bad mode 100645`, `blob ${id}: bad mode`, object), wordedAlone(`tree ${id}: bad name 100645`, `tree ${id}: bad mode`, object)],
      [undefined, undefined, undefined],
    );
  });
});

describe("both: a ref moves only if both checks say ok", { skip: needsAddon }, () => {
  for (const [what, ts, rust, reason] of [
    ["the TypeScript says ok, the Rust refuses", saying("ts", { ok: true }), saying("rust", { ok: false, reason: "the Rust refuses" }), "the Rust refuses"],
    ["the Rust says ok, the TypeScript refuses", saying("ts", { ok: false, reason: "the TypeScript refuses" }), saying("rust", { ok: true }), "the TypeScript refuses"],
  ] as const) {
    it(`${what}: the ref does not move, nothing is published, and the difference is counted`, async () => {
      const o = new Objects();
      const tip = o.commit(o.tree([]));
      const differences = new Differences(() => {});
      const r = await run(await database(o), [branch("main", tip)], bothChecks(ts, rust, differences, () => {}));

      assert.deepEqual([told(r), r.refs, r.quarantine.length, differences.count], [[`refs/heads/main ${reason}`], [], 2, 1]);
    });
  }
});

describe("both: a move whose checks differ in anything but words does not move", { skip: needsAddon }, () => {
  it("both say ok and differ in what leaves quarantine: the ref does not move, nothing is published, and the difference is counted", async () => {
    const o = new Objects();
    const child = o.blob("child\n");
    const tip = o.commit(o.tree([["100644", "a", child]]));

    /** A side, `mode`'s, that says ok and takes `also` out of quarantine with the root. */
    const okWith =
      (mode: Mode, also: string[]): NewChecks =>
      () => ({
        mode,
        check: (_store, root) => Promise.resolve({ ok: true, checked: [root.oid, ...also], oldReached: true }),
        forget: () => {},
        close: () => {},
      });

    const differences = new Differences(() => {});
    const r = await run(await database(o), [branch("main", tip)], bothChecks(okWith("ts", [child]), okWith("rust", []), differences, () => {}));

    assert.deepEqual([told(r), r.refs, r.quarantine.length, differences.count], [["refs/heads/main the TypeScript's and the Rust's checks differ"], [], o.all.size, 1]);
  });
});

/** Both checks, the TypeScript's and the Rust's (or `rust` in its place), counting their differences into `differences`. */
function bothOf(differences: Differences, rust?: NewChecks): NewChecks {
  return bothChecks(tsChecks, rust ?? rustOf({ work: 0 }), differences, () => {});
}

/** A commit of a tree that names `modules` as its .gitmodules (and `extra`, for another tree), and the blob's id. */
function withModules(o: Objects, modules: string, extra = "") {
  const blob = o.blob(modules);
  const entries: [string, string, string][] = [["100644", ".gitmodules", blob]];

  if (extra) entries.push(["100644", "x", o.blob(extra)]);

  return { blob, tip: o.commit(o.tree(entries)) };
}

// The two .gitmodules the Rust takes and the TypeScript refuses (rows of docs/development.md's table).
const TAKEN_BY_RUST = [
  ["a url that is a helper's", '[submodule "x"]\n\turl = http::file:///x\n', "disallowed submodule url: http::file:///x"],
  ["a path after a vertical tab", '[submodule "x"]\n\tpath =\x0b-x\n', "disallowed submodule path: -x"],
] as const;

describe("both: a verdict on a special file is kept only where both judged it alike", { skip: needsAddon }, () => {
  for (const [what, modules, problem] of TAKEN_BY_RUST) {
    it(`the TypeScript refusing what the Rust takes (${what}): refused at the first push and at its retry, and nothing kept`, async () => {
      const o = new Objects();
      const { tip } = withModules(o, modules);
      const base = await database(o);
      const sql = await forkSql(base.sql);
      const differences = new Differences(() => {});
      const first = await runOn(sql, base.pushed, [branch("main", tip)], bothOf(differences));
      const again = await runOn(sql, base.pushed, [branch("main", tip)], bothOf(differences));

      assert.deepEqual([told(first), told(again)], [[`refs/heads/main blob <id>: ${problem}`], [`refs/heads/main blob <id>: ${problem}`]]);
      assert.deepEqual([again.refs, again.special, differences.count], [[], [], 2]);
    });

    it(`the TypeScript refusing what the Rust takes (${what}), two moves onto one commit in one push: both refused`, async () => {
      const o = new Objects();
      const { tip } = withModules(o, modules);
      const differences = new Differences(() => {});
      const r = await run(await database(o), [branch("a", tip), branch("b", tip)], bothOf(differences));

      assert.deepEqual([told(r), r.refs, r.special, differences.count], [["a", "b"].map((n) => `refs/heads/${n} blob <id>: ${problem}`), [], [], 2]);
    });
  }

  it("the Rust refusing what the TypeScript takes (a double): refused at the first push and at its retry, and nothing kept", async () => {
    const o = new Objects();
    const { blob, tip } = withModules(o, GOOD_MODULES);

    // The Rust's side judges the blob a problem and refuses the move, as a stricter Rust would.
    const strict: NewChecks = () => ({
      mode: "rust",
      async check(store) {
        await store.keep(blob, "gitmodules", "a problem the Rust alone sees");

        return { ok: false, reason: `blob ${blob}: a problem the Rust alone sees` };
      },
      forget: () => {},
      close: () => {},
    });

    const base = await database(o);
    const sql = await forkSql(base.sql);
    const differences = new Differences(() => {});
    const first = await runOn(sql, base.pushed, [branch("main", tip)], bothOf(differences, strict));
    const again = await runOn(sql, base.pushed, [branch("main", tip), branch("other", tip)], bothOf(differences, strict));

    assert.deepEqual([told(first), told(again)], [["refs/heads/main blob <id>: a problem the Rust alone sees"], ["main", "other"].map((n) => `refs/heads/${n} blob <id>: a problem the Rust alone sees`)]);
    assert.deepEqual([again.refs, again.special, differences.count], [[], [], 3]);
  });

  it("a verdict both agree on is kept once, and the next check uses it without reading the blob", async () => {
    const o = new Objects();
    const { blob, tip } = withModules(o, GOOD_MODULES);
    const next = withModules(o, GOOD_MODULES, "next\n").tip;
    const base = await database(o);
    const sql = await forkSql(base.sql);
    const differences = new Differences(() => {});
    const first = await runOn(sql, base.pushed, [branch("main", tip)], bothOf(differences));
    const second = await runOn(sql, base.pushed, [branch("next", next)], bothOf(differences));
    const blobReads = (r: Run) => r.reads.filter(([q]) => q.startsWith("SELECT type, size")).length;

    assert.deepEqual([told(first), told(second), differences.count], [["refs/heads/main ok"], ["refs/heads/next ok"], 0]);
    assert.deepEqual([first.keeps, first.special, blobReads(first)], [[[KEEP_STATEMENT, blob, "gitmodules", null]], [[blob, "gitmodules", null]], 2]);
    assert.deepEqual([second.keeps, blobReads(second)], [[], 0]);
  });
});

/** The checks of `mode`, `both`'s counting their differences into `differences`. */
const checksIn = (mode: Mode, differences: Differences): NewChecks => (mode === "ts" ? tsChecks : mode === "rust" ? rustOf({ work: 0 }) : bothOf(differences));

/** The reads of a special file's blob a run made. */
const blobReads = (r: Run) => r.reads.filter(([q]) => q.startsWith("SELECT type, size")).length;

describe("a store that changes mode judges its special files again", { skip: needsAddon }, () => {
  it("the switch's checks are those of the mode in force", () => {
    const c = checksInForce();

    c.close();
    assert.equal(c.mode, inForce.mode);
  });

  for (const [what, modules, problem] of TAKEN_BY_RUST) {
    it(`under both after the Rust alone (${what}): the Rust's "no problem" is forgotten, the TypeScript judges the blob, the move is refused and one difference counted`, async () => {
      const o = new Objects();
      const { blob, tip } = withModules(o, modules);
      const next = withModules(o, modules, "next\n").tip;
      const base = await database(o);
      const sql = await forkSql(base.sql);
      const first = await runOn(sql, base.pushed, [branch("main", tip)], rustOf({ work: 0 }));
      const differences = new Differences(() => {});
      const second = await runOn(sql, base.pushed, [branch("next", next)], bothOf(differences));

      assert.deepEqual([told(first), first.special, await keptByOf(sql)], [["refs/heads/main ok"], [[blob, "gitmodules", null]], "both"]);
      assert.deepEqual([told(second), second.refs, second.special, differences.count], [[`refs/heads/next blob <id>: ${problem}`], [["refs/heads/main", tip]], [], 1]);
      assert.deepEqual([second.quarantine.length, second.quarantine.includes(next)], [3, true]);
    });

    it(`under ts after the Rust (${what}): a .gitmodules only the Rust takes is read again and refused, and the TypeScript's verdict kept`, async () => {
      const o = new Objects();
      const { blob, tip } = withModules(o, modules);
      const next = withModules(o, modules, "next\n").tip;
      const base = await database(o);
      const sql = await forkSql(base.sql);
      const first = await runOn(sql, base.pushed, [branch("main", tip)], rustOf({ work: 0 }));
      const second = await runOn(sql, base.pushed, [branch("next", next)], tsChecks);

      assert.deepEqual([told(first), first.special], [["refs/heads/main ok"], [[blob, "gitmodules", null]]]);
      assert.deepEqual([told(second), blobReads(second), second.special, await keptByOf(sql)], [[`refs/heads/next blob <id>: ${problem}`], 1, [[blob, "gitmodules", problem]], "ts"]);
    });

    it(`under the Rust after ts (${what}): a .gitmodules only the TypeScript refuses is read again and taken, and the Rust's verdict kept`, async () => {
      const o = new Objects();
      const { blob, tip } = withModules(o, modules);
      const base = await database(o);
      const sql = await forkSql(base.sql);
      const first = await runOn(sql, base.pushed, [branch("main", tip)], tsChecks);
      const second = await runOn(sql, base.pushed, [branch("main", tip)], rustOf({ work: 0 }));

      assert.deepEqual([told(first), first.special], [[`refs/heads/main blob <id>: ${problem}`], [[blob, "gitmodules", problem]]]);
      assert.deepEqual([told(second), blobReads(second), second.special, await keptByOf(sql)], [["refs/heads/main ok"], 1, [[blob, "gitmodules", null]], "rust"]);
    });
  }

  for (const mode of ["ts", "rust", "both"] as const) {
    it(`verdicts no mode is recorded for, as every store before the record kept them: the first check under ${mode} forgets them and judges again`, async () => {
      const o = new Objects();
      const { blob, tip } = withModules(o, GOOD_MODULES);

      o.kept.push([blob, "gitmodules", "a problem kept before"]);

      const differences = new Differences(() => {});
      const base = await database(o);
      const sql = await forkSql(base.sql);
      const r = await runOn(sql, base.pushed, [branch("main", tip)], checksIn(mode, differences));

      assert.deepEqual([told(r), r.special, modeStatements(r), await keptByOf(sql), differences.count], [["refs/heads/main ok"], [[blob, "gitmodules", null]], [[READ_BY, BY], [FORGET], [SET_META, BY, mode]], mode, 0]);
    });

    it(`no change of mode, under ${mode}: the kept verdicts are used, no blob is read again, and the mode is written once`, async () => {
      const o = new Objects();
      const { blob, tip } = withModules(o, GOOD_MODULES);
      const next = withModules(o, GOOD_MODULES, "next\n").tip;
      const differences = new Differences(() => {});
      const base = await database(o);
      const sql = await forkSql(base.sql);
      const first = await runOn(sql, base.pushed, [branch("main", tip)], checksIn(mode, differences));
      const second = await runOn(sql, base.pushed, [branch("next", next)], checksIn(mode, differences));

      assert.deepEqual([told(first), told(second), second.special, differences.count], [["refs/heads/main ok"], ["refs/heads/next ok"], [[blob, "gitmodules", null]], 0]);
      assert.deepEqual([modeStatements(first), first.keeps.length, blobReads(first)], [[[READ_BY, BY], [FORGET], [SET_META, BY, mode]], 1, mode === "both" ? 2 : 1]);
      assert.deepEqual([modeStatements(second), second.keeps.length, blobReads(second)], [[[READ_BY, BY]], 0, 0]);
    });
  }

  it("a push that fails after the kept verdicts were forgotten leaves them, and the mode that kept them, as they were", async () => {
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

  /** Throws what `fail` says `call` throws. */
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

/** What the push of `failClosed` asks besides its moves: `old`, the good branch already at a commit out of quarantine, which its move asks whether it still reaches; `kept`, a verdict kept on the good .gitmodules. */
type Variant = { old?: boolean; kept?: boolean };

describe("the Rust's check fails closed", { skip: needsAddon }, () => {
  /** A push of one branch whose tree names a bad .gitmodules and a file, and a second branch whole. */
  // And a third, whole, of a tree too large for a lookup to bring with its row, which is read by
  // a statement of its own. Nothing is kept in memory: each object is looked up.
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

  /** The database the push leaves before and after `checks` ran its moves (those `only` names, or all), on a meter of `allowance`, and what it came to. */
  async function after(checks: NewChecks, options: { sql?: (s: Sql) => Sql; only?: string[]; variant?: Variant; allowance?: Partial<Allowance> } = {}) {
    const { o, moves } = push(options.variant ?? {});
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

  /** The Rust's checks, nothing made to fail. */
  const plain = () => {
    if (!addon) throw new Error("the addon is not built");

    return rustChecks(checksOf(addon), () => {});
  };

  it("past its memory limit: every move is refused with the limit's text, the database as it was, and each check closed", async () => {
    if (!addon) return;

    const { newCheck, counts } = counting(checksOf(addon));
    const a = await after(rustChecks(newCheck, () => {}, 64));

    assert.deepEqual([a.threw, a.results, a.after], ["nothing", ["good", "bad", "wide"].map((n) => `refs/heads/${n} the walk would hold over 64 bytes`), a.before]);
    assert.deepEqual(counts, { made: 3, closed: 3 });
  });

  // Each a call the first move makes: `kept` where its .gitmodules has a verdict kept, `reached`
  // where its branch was there before.
  for (const call of ["root", "step", "answer", "specials", "judge", "kept", "refusal", "checked", "reached"] as const) {
    it(`a walk error at ${call}: the move is refused with its code, the database as if it had not been asked, and the check closed`, async () => {
      if (!addon) return;

      let thrown = false;

      const { newCheck, counts } = counting(checksOf(addon), (c) => {
        if (c !== call || thrown) return undefined;

        thrown = true;

        return Object.assign(new Error("on purpose"), { code: "walk.invariant", blame: "host" });
      });

      const variant = { kept: call === "kept", old: call === "reached" };
      const a = await after(rustChecks(newCheck, () => {}), { variant });
      const without = await after(plain(), { variant, only: ["bad", "wide"] });

      // The first move is refused; the next two have a check of their own: the bad one refused,
      // and only its verdicts kept; the wide one moves.
      assert.deepEqual([a.threw, a.results], ["nothing", ["refs/heads/good the check could not finish (walk.invariant)", "refs/heads/bad blob <id>: disallowed submodule url", "refs/heads/wide ok"]]);
      assert.deepEqual(a.after, without.after);
      assert.notDeepEqual(a.after, a.before);
      assert.deepEqual(counts, { made: 2, closed: 2 });
    });
  }

  it("a check that panicked, whose every later call throws: its move alone is refused, and the next has a check of its own", async () => {
    if (!addon) return;

    // As the addon after a panic: the call that panicked throws, then `work` throws as the check is closed.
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
    if (!addon) return;

    const { newCheck, counts } = counting(checksOf(addon), (c) => (c === "forget" ? Object.assign(new Error("no forget"), { code: "walk.invariant", blame: "host" }) : undefined));
    const a = await after(rustChecks(newCheck, () => {}), { allowance: { bytes: 100 } });

    assert.deepEqual([a.threw, a.results, a.after], ["no forget", [], a.before]);
    assert.deepEqual(counts, { made: 1, closed: 1 });
  });

  it("a walk error at work, as the call's check is closed: the push fails, the check is closed still, and the database is as it was", async () => {
    if (!addon) return;

    const { newCheck, counts } = counting(checksOf(addon), (c) => (c === "work" ? Object.assign(new Error("no work"), { code: "walk.invariant", blame: "host" }) : undefined));
    const a = await after(rustChecks(newCheck, () => {}));

    assert.deepEqual([a.threw, a.results, a.after], ["no work", [], a.before]);
    assert.deepEqual(counts, { made: 1, closed: 1 });
  });

  for (const statement of ["SELECT o.oid", "SELECT oid, type, size, hex(z)", READ_BY, FORGET, "INSERT INTO meta", "SELECT oid, kind, problem FROM special", "SELECT type, size", KEEP, "DELETE FROM quarantine", "INSERT INTO refs"]) {
    it(`a database error at ${statement}: the push fails, the database is as it was, and every check is closed`, async () => {
      if (!addon) return;

      const { newCheck, counts } = counting(checksOf(addon));

      const failing = (s: Sql): Sql => ({
        execute: <R extends Row = Row>(q: string, ...p: SqlValue[]) => (q.startsWith(statement) ? Promise.reject(new Error("disk I/O error")) : s.execute<R>(q, ...p)),
        transaction: (fn) => s.transaction((tx) => fn(failing(tx))),
      });
      // The objects not pushed in memory are read back, so each lookup is made.

      const a = await after(rustChecks(newCheck, () => {}), { sql: failing });

      assert.deepEqual([a.threw, a.results, a.after], ["disk I/O error", [], a.before]);
      assert.deepEqual(counts, { made: 1, closed: 1 });
    });
  }

  it("a close that throws: the push fails, and the database is as it was", async () => {
    if (!addon) return;

    const { newCheck, counts } = counting(checksOf(addon), (c) => (c === "close" ? Object.assign(new Error("no close"), { code: "napi.closed", blame: "host" }) : undefined));
    const a = await after(rustChecks(newCheck, () => {}));

    assert.deepEqual([a.threw, a.results, a.after], ["no close", [], a.before]);
    assert.deepEqual(counts, { made: 1, closed: 1 });
  });

  it("under both, a close that throws on one side still closes the other", async () => {
    if (!addon) return;

    let closed = 0;

    const side = (mode: Mode) => (): Checks => ({
      mode,
      check: () => Promise.resolve({ ok: false, reason: "no" }),
      forget: () => {},
      close: () => {
        closed += 1;

        throw new Error("no close");
      },
    });

    const a = await after(bothChecks(side("ts"), side("rust"), new Differences(() => {}), () => {}));

    assert.deepEqual([a.threw, a.after, closed], ["no close", a.before, 2]);
  });

  /** `checks` whose first check throws, before it runs or once it has (and kept what it would). */
  const throwing =
    (checks: NewChecks, when: "before" | "after"): NewChecks =>
    () => {
      const c = checks();
      let thrown = false;

      return {
        mode: c.mode,
        async check(store, root, old) {
          if (when === "after") await c.check(store, root, old);

          if (!thrown) {
            thrown = true;

            throw new Error(`thrown ${when} its check`);
          }

          return c.check(store, root, old);
        },
        forget: () => c.forget(),
        close: () => c.close(),
      };
    };

  for (const side of ["TypeScript", "Rust"] as const) {
    for (const when of ["before", "after"] as const) {
      it(`under both, the ${side}'s check throwing alone ${when} it ran, the other's done: the push fails, and the database is as it was`, async () => {
        if (!addon) return;

        const ts = side === "TypeScript" ? throwing(tsChecks, when) : tsChecks;
        const rust = side === "Rust" ? throwing(plain(), when) : plain();
        const a = await after(bothChecks(ts, rust, new Differences(() => {}), () => {}), { variant: { old: true } });

        assert.deepEqual([a.threw, a.results, a.after], [`thrown ${when} its check`, [], a.before]);
      });
    }
  }
});
