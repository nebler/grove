// A fetch's want/have walk (format/reached.ts), the TypeScript's against the Rust's, on one
// database: for each walk a fetch makes (a clone, an incremental fetch, haves the server lacks, a
// want no ref reaches, a tag of a tag, a budget that runs out in the middle of a level, and the
// two walks of one fetch sharing a nearly spent budget) the two reach the same targets, leave
// the same on every counter of the meter and issue the same statements with the same arguments
// in the same order, which `both` cannot see (it answers the TypeScript's walk with the Rust's
// rows), and what they reach is written out. Skipped, saying so,
// until scripts/build-addon.sh has built the addon. A step of large commits, answered in calls of
// at most RUN_BYTES. And the stored data the two read otherwise, which only a database written by
// hand holds (a push refuses each), and a walk past the Rust's memory: under GROVE_FORMAT=both
// each test of them is one of the differences docs/development.md lists in its table.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Db, RUN_BYTES } from "../src/db.js";
import { InputError, LimitError } from "../src/errors.js";
import { encodeCommit, encodeTree } from "../src/format/objects.js";
import { type Reached, WALK_BYTES, rustReached, tsReached } from "../src/format/reached.js";
import { answerBytes, bothReached, differences, fsckObject, inForce, walksOf } from "../src/format/switch.js";
import type { Allowance } from "../src/meter.js";
import type { Repository } from "../src/repository.js";
import type { Row, Sql, SqlValue } from "../src/sql.js";
import { Git } from "./oracle.js";
import { dbOf, meterOf, newRepo, push, stored } from "./repos.js";
import { memorySql } from "./sqlite.js";

const addonBuilt = existsSync(new URL("../../../crates/format-napi/grove-format.node", import.meta.url));
const addon = addonBuilt ? await import("grove-format-napi") : undefined;
const needsAddon = addonBuilt ? false : "the addon is not built: run scripts/build-addon.sh";

// Where the Rust refuses what the TypeScript passes over, what a test expects depends on which runs.
const RUST = inForce.mode !== "ts";

const WHO = "t <t@t> 0 +0000";

/**
 * What a run of walks on one meter came to: what each reached, sorted, or what it threw; what the
 * meter had left; and every statement the walks issued, its text and its arguments, in order, so
 * that two walks that answer alike but query otherwise (in another order, or more often) differ.
 */
interface Walked {
  found: (string[] | string)[];
  left: Allowance;
  statements: string[];
}

/** `sql`, writing each statement it runs into `log`. */
const logging = (sql: Sql, log: string[]): Sql => ({
  execute: (query, ...params) => {
    log.push(JSON.stringify([query, ...params]));

    return sql.execute(query, ...params);
  },
  transaction: (fn) => sql.transaction(fn),
});

/** `targets`, one walk each, in turn on one meter of `allowance`, by `reached`. */
async function walks(sql: Sql, allowance: Partial<Allowance>, targets: string[][], reached: Reached): Promise<Walked> {
  const meter = meterOf(allowance);
  const statements: string[] = [];
  const d = dbOf(logging(sql, statements), meter);
  const found: (string[] | string)[] = [];

  for (const t of targets) {
    try {
      found.push([...(await reached(d, t))].toSorted());
    } catch (e) {
      found.push(`throws ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { found, left: { bytes: meter.left("bytes"), items: meter.left("items"), reach: meter.left("reach") }, statements };
}

/** The same walks by the TypeScript and by the Rust, each on a meter of its own, and the Rust's work. */
async function bothWays(sql: Sql, allowance: Partial<Allowance>, targets: string[][]) {
  if (!addon) throw new Error("the addon is not built");

  let work = 0;
  const ts = await walks(sql, allowance, targets, tsReached);

  const rust = await walks(sql, allowance, targets, rustReached(walksOf(addon), (w) => {
    work += w;
  }));

  return { ts, rust, work };
}

const sorted = (...ids: string[]) => ids.toSorted();

describe("the want/have walk, the TypeScript's and the Rust's", { skip: needsAddon }, () => {
  let git: Git;
  let sql: Sql;
  let at: (rev: string) => string;
  let inner: string;
  let gone: string;

  // 60 commits on main; a branch of 3 from main~40; an annotated tag at main~50; a tag (outer) of a
  // tag (inner, which no ref names) of a commit no branch has; and a branch pushed, then deleted.
  before(async () => {
    git = new Git();

    for (let i = 0; i < 60; i++) git.commit(`main ${i}`);

    git.run("checkout", "-q", "-b", "feature", "main~40");

    for (let i = 0; i < 3; i++) git.commit(`feature ${i}`);

    git.run("checkout", "-q", "-b", "gone", "main~5");
    git.commit("gone");
    git.run("checkout", "-q", "--detach", "main~20");
    git.commit("only a tag has me");
    git.run("tag", "-a", "inner", "-m", "inner");
    git.run("tag", "-a", "outer", "-m", "outer", "inner");
    git.run("checkout", "-q", "main");
    git.run("tag", "-a", "v1", "-m", "v1", "main~50");
    at = (rev) => git.run("rev-parse", rev);
    inner = at("inner");
    gone = at("gone");
    sql = memorySql();

    const repo = await newRepo(sql);
    const pushed = await push(git, repo, ["main", "feature", "gone", "refs/tags/v1=v1", "refs/tags/outer=outer"]);

    assert.ok(pushed.results.every((r) => r.ok));
    await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);
  });

  after(() => git?.remove());

  it("a clone's wants, every ref's own object: reached among the refs, no commit read", async () => {
    const wants = [at("main"), at("feature"), at("v1"), at("outer")];
    const { ts, rust, work } = await bothWays(sql, {}, [wants]);

    assert.deepEqual(rust, ts);
    assert.deepEqual(ts.found, [sorted(...wants)]);
    assert.equal(ts.left.reach, Infinity);
    // The four refs taken (main, feature, v1 and outer), and no answer.
    assert.equal(work, 4);
  });

  it("an incremental fetch: a have below main, then main itself, on one meter", async () => {
    const { ts, rust } = await bothWays(sql, {}, [[at("main~10")], [at("main")]]);

    assert.deepEqual(rust, ts);
    assert.deepEqual(ts.found, [[at("main~10")], [at("main")]]);
  });

  it("haves the server lacks beside one it has: the walk goes through the whole history, and reaches the one", async () => {
    const lacks = "1".repeat(40);
    const { ts, rust } = await bothWays(sql, {}, [[lacks, at("main~30"), "2".repeat(40)]]);

    assert.deepEqual(rust, ts);
    assert.deepEqual(ts.found, [[at("main~30")]]);
  });

  it("a want no ref reaches, a deleted branch's commit: the whole history read, and not reached", async () => {
    const { ts, rust, work } = await bothWays(sql, {}, [[gone]]);

    assert.deepEqual(rust, ts);
    assert.deepEqual(ts.found, [[]]);
    // 4 refs, then every commit and tag the refs reach answered (66 of them), and each name read.
    assert.ok(work > 4 + 66, String(work));
    // The statements compared are the walk's: the refs read, and the lookups of commits and tags.
    assert.deepEqual([ts.statements.some((q) => q.includes("FROM refs")), ts.statements.some((q) => q.includes("type IN ('commit', 'tag')"))], [true, true]);
  });

  it("a tag of a tag: the inner tag, which no ref names, and its commit, which no branch has", async () => {
    const { ts, rust } = await bothWays(sql, {}, [[inner], [at("outer^{commit}")]]);

    assert.deepEqual(rust, ts);
    assert.deepEqual(ts.found, [[inner], [at("outer^{commit}")]]);
  });

  it("the two walks of one fetch, a have then a want, on a budget the first nearly spends: the second runs out where the TypeScript's does", async () => {
    // What the have's walk costs alone, read off a walk with more reach than it wants: the budget
    // is placed by it, and what each walk reaches is written out below.
    const wide = 1 << 30;
    const cost = wide - (await walks(sql, { reach: wide }, [[at("main~50")]], tsReached)).left.reach;
    const { ts, rust } = await bothWays(sql, { reach: cost + 50 }, [[at("main~50")], [at("main~58")]]);

    assert.deepEqual(rust, ts);
    assert.deepEqual(ts.found, [[at("main~50")], []]);
    assert.ok(ts.left.reach <= 50, String(ts.left.reach));
  });
});

describe("the Rust's walk past its memory", { skip: needsAddon }, () => {
  it("is refused as a limit, as the meter refuses a request, its code kept: a LimitError that git-http answers with its ERR line", async () => {
    if (!addon) return;

    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 300; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) });

    // 4 KiB holds a few dozen ids met, not 300 commits'.
    const small = rustReached(walksOf(addon), () => {}, 4096);

    const refused = await small(dbOf(sql), ["1".repeat(40)]).then(
      () => "reached",
      (e: Error) => [e instanceof LimitError, "code" in e ? e.code : "no code", e.message],
    );

    assert.deepEqual(refused, [true, "walk.too_large", "the walk would hold over 4096 bytes"]);
    assert.equal(WALK_BYTES, 64 << 20);
  });

  it("where the TypeScript's walk answers: the same walk, the Rust's past its memory, is a difference under both", async () => {
    if (!addon) return;

    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 300; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) });

    // 4 KiB stands for WALK_BYTES, which only a history of millions of commits passes. Under
    // both, the walk goes through the switch's comparison, which logs the difference.
    const small = rustReached(walksOf(addon), () => {}, 4096);
    const walk = inForce.mode === "both" ? bothReached(tsReached, small, differences) : small;
    const before = differences.count;

    const outcome = (reached: Reached) =>
      reached(dbOf(sql), ["1".repeat(40)]).then(
        (r) => [...r],
        (e: Error) => [e instanceof LimitError, "code" in e ? e.code : "no code"],
      );

    assert.deepEqual({ ts: await outcome(tsReached), rust: await outcome(walk) }, { ts: [], rust: [true, "walk.too_large"] });
    assert.equal(differences.count - before, inForce.mode === "both" ? 1 : 0);
  });
});

describe("reached.ts", () => {
  it("loads first, before any other module of the store's, under rust: it takes nothing from a module that loads the switch", { skip: needsAddon }, () => {
    const loaded = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", 'const r = await import("./src/format/reached.ts"); console.log(typeof r.rustReached)'], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, GROVE_FORMAT: "rust" },
    });

    assert.equal(loaded.toString().trim(), "function");
  });
});

describe("the driver closes its walk", { skip: needsAddon }, () => {
  it("on every path: an answer, a limit, a body the walk refuses, a database error in the middle, and the caller's meter throwing", async () => {
    if (!addon) return;

    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 300; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) });

    const bad = memorySql();
    const badRepo = await newRepo(bad);

    await badRepo.commit({ changes: { a: "a" }, message: "a" });
    await bad.execute("INSERT INTO refs (name, oid) VALUES ('refs/tags/bad', ?)", await stored(bad, "tag", Buffer.from("tag v\n\nm\n")));

    let open = 0;
    const newWalk = walksOf(addon);

    const counted = (limits: { maxBytes: number }, targets: Uint8Array) => {
      const walk = newWalk(limits, targets);

      open += 1;

      return {
        ...walk,
        close: () => {
          walk.close();
          open -= 1;
        },
      };
    };

    // A database that fails on its third statement: a lookup, in the middle of the walk.
    let statements = 0;

    const failing: Sql = {
      execute: (query, ...params) => {
        statements += 1;

        return statements === 3 ? Promise.reject(new Error("the database failed")) : sql.execute(query, ...params);
      },
      transaction: (fn) => sql.transaction(fn),
    };

    const target = ["1".repeat(40)];
    const outcome = (p: Promise<Set<string>>) => p.then((r) => [...r], (e: Error) => ("code" in e ? String(e.code) : e.message));

    const paths = {
      answered: await outcome(rustReached(counted, () => {})(dbOf(sql), target)),
      limit: await outcome(rustReached(counted, () => {}, 4096)(dbOf(sql), target)),
      refused: await outcome(rustReached(counted, () => {})(dbOf(bad), target)),
      database: await outcome(rustReached(counted, () => {})(dbOf(failing), target)),
      // Bodies are charged to `bytes` as they are read: 1,000 bytes are spent within the first levels.
      meter: await outcome(rustReached(counted, () => {})(dbOf(sql, meterOf({ bytes: 1000 })), target)),
    };

    assert.deepEqual({ paths, open }, { paths: { answered: [], limit: "walk.too_large", refused: "walk.bad_tag", database: "the database failed", meter: "the request inflates to over 0.00095367431640625 MiB" }, open: 0 });
  });
});

describe("both's replay of the Rust's rows past its bound", { skip: needsAddon }, () => {
  it("drops the rows, runs no TypeScript walk, logs one warning of its own code and no difference, and answers the Rust's", async () => {
    if (!addon) return;

    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 30; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) });

    let tsWalks = 0;

    const ts: Reached = (d, targets) => {
      tsWalks += 1;

      return tsReached(d, targets);
    };

    const warned: string[] = [];

    // Only this code: a difference an earlier test logged may arrive now, a turn late. That this
    // logs none is the count of differences below.
    const onWarning = (w: Error) => {
      if ("code" in w && w.code === "GROVE_FORMAT_UNCOMPARED") warned.push(w.code);
    };

    const before = differences.count;
    const rust = rustReached(walksOf(addon), () => {});
    const target = "1".repeat(40);

    process.on("warning", onWarning);

    try {
      // The 30 commits' lookups are some thousands of bytes of rows: past 1,000, within 1 MiB.
      const over = await bothReached(ts, rust, differences, 1000)(dbOf(sql), [target]);
      const within = await bothReached(ts, rust, differences, 1 << 20)(dbOf(sql), [target]);

      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual({ over: [...over], within: [...within], tsWalks, warned, differences: differences.count - before }, { over: [], within: [], tsWalks: 1, warned: ["GROVE_FORMAT_UNCOMPARED"], differences: 0 });
    } finally {
      process.off("warning", onWarning);
    }
  });
});

describe("the want/have walk over a level of 1,000 refs", { skip: needsAddon }, () => {
  it("a budget that runs out in the middle of a level, in its second batch of 400: both stop at the same row", async () => {
    const sql = memorySql();
    await newRepo(sql);

    const tree = await stored(sql, "tree", encodeTree([]));
    const roots: string[] = [];

    for (let i = 0; i < 1000; i++) roots.push(await stored(sql, "commit", encodeCommit({ tree, parents: [], author: WHO, committer: WHO, message: `root ${i}\n` })));

    await sql.execute(`INSERT INTO refs (name, oid) VALUES ${roots.map((r, i) => `('refs/heads/r${String(i).padStart(4, "0")}', '${r}')`).join(",")}`);

    const sizes = await sql.execute<{ n: number }>("SELECT sum(size) AS n FROM objects WHERE type = 'commit'");
    const half = Math.floor((sizes[0]?.n ?? 0) / 2);
    const { ts, rust } = await bothWays(sql, { reach: half }, [["1".repeat(40)]]);

    assert.deepEqual(rust, ts);
    assert.deepEqual(ts.found, [[]]);
    // Spent: what is left is less than the next commit would cost.
    assert.ok(ts.left.reach < 200, String(ts.left.reach));
  });
});

describe("a step of large commits", { skip: needsAddon }, () => {
  /**
   * An octopus merge of 24 commits whose messages are 1 MiB each and one of 9 MiB, which a ref
   * names: a walk for an id no ref reaches reads all 25 in one step of the Rust's walk, 33 MiB of
   * bodies, past RUN_BYTES (8 MiB).
   */
  async function octopus() {
    const sql = memorySql();
    await newRepo(sql);

    const tree = await stored(sql, "tree", encodeTree([]));
    const parents: string[] = [];

    for (let i = 0; i < 25; i++) {
      const message = `${String(i)}\n`.padEnd(i === 0 ? 9 << 20 : 1 << 20, "m");

      parents.push(await stored(sql, "commit", encodeCommit({ tree, parents: [], author: WHO, committer: WHO, message })));
    }

    const merge = await stored(sql, "commit", encodeCommit({ tree, parents, author: WHO, committer: WHO, message: "merge\n" }));

    await sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", merge);

    return { sql, parents };
  }

  it("is answered in several calls, each holding at most RUN_BYTES of records, and a body larger than that in a call of its own", async () => {
    if (!addon) return;

    const { sql } = await octopus();
    const sizes: number[] = [];
    const newWalk = walksOf(addon);

    const recorded = rustReached((limits, targets) => {
      const walk = newWalk(limits, targets);

      return {
        ...walk,
        answer: (answers) => {
          sizes.push(answers.byteLength);
          walk.answer(answers);
        },
      };
    }, () => {});

    assert.deepEqual([...(await recorded(dbOf(sql), ["1".repeat(40)]))], []);

    // A record is 49 bytes and a body, 96 bytes and a message: one of 1 MiB is 1,048,721 bytes,
    // and 7 of them fit RUN_BYTES (7,341,047), 8 do not; the one of 9 MiB is 9,437,329.
    assert.deepEqual(sizes.toSorted((a, b) => a - b).slice(-2), [7_341_047, 9_437_329]);
    assert.ok(sizes.every((n) => n <= RUN_BYTES || n === 9_437_329), String(sizes));
  });

  // The sizes of the calls alone would hold for a driver that kept every body first and cut
  // them into calls after: so the order is watched, a body as the database yields it and an
  // answer as the walk is given one.
  it("is answered as the bodies come: no more than 8 bodies are read between two answers, and all but the last answer come before the last body", async () => {
    if (!addon) return;

    const { sql } = await octopus();
    const events: string[] = [];
    const newWalk = walksOf(addon);

    const recorded = rustReached((limits, targets) => {
      const walk = newWalk(limits, targets);

      return {
        ...walk,
        answer: (answers) => {
          events.push("answer");
          walk.answer(answers);
        },
      };
    }, () => {});

    // The database, its `objects` saying each body it yields.
    class Watched extends Db {
      override async *objects(...items: Parameters<Db["objects"]>) {
        for await (const o of super.objects(...items)) {
          events.push("body");
          yield o;
        }
      }
    }

    const watched = new Watched(sql, meterOf());

    await recorded(watched, ["1".repeat(40)]);

    // The merge is a step of its own (a body, an answer); then the 25 commits, in runs.
    const runs = events.join(" ").split("answer").map((run) => run.trim().split(" ").filter((e) => e === "body").length);
    const lastBody = events.lastIndexOf("body");
    const answersBeforeIt = events.slice(0, lastBody).filter((e) => e === "answer").length;

    assert.ok(runs.every((n) => n <= 8), String(runs));
    assert.deepEqual({ bodies: events.filter((e) => e === "body").length, early: answersBeforeIt >= 4 }, { bodies: 26, early: true });
  });

  it("reaches what the TypeScript reaches and leaves every counter as it does", async () => {
    const { sql, parents } = await octopus();
    const { ts, rust } = await bothWays(sql, {}, [["1".repeat(40)], [parents[3] ?? ""]]);

    assert.deepEqual(rust, ts);
    assert.deepEqual(ts.found, [[], [parents[3]]]);
  });
});

// Data a push refuses, written into the database by hand, as only old stored data could hold it:
// the Rust's walk refuses the fetch, as git's rev-list refuses the repository; the TypeScript's
// passes over the object.
describe("stored data the two walks read otherwise", { skip: needsAddon }, () => {
  /**
   * A repository of three commits on main, and `bad` stored (its type, its body) with a ref at it:
   * a walk for the first commit reads every object of the first level, `bad` among them, before it
   * meets its target, whatever the order the database gives them in.
   */
  async function withBad(type: "tag" | "commit", body: Buffer) {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit: first } = await repo.commit({ changes: { a: "a" }, message: "a" });

    await repo.commit({ changes: { a: "b" }, message: "b" });
    await repo.commit({ changes: { a: "c" }, message: "c" });

    const bad = await stored(sql, type, body);

    await sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/tags/bad', ?)", bad);

    return { sql, repo, first, bad };
  }

  /** git's verdict on a repository whose ref `refs/tags/bad` is at an object of `type` with `body`: `rev-list --all`'s error. */
  function gitsVerdict(type: "tag" | "commit", body: Buffer): string {
    const other = new Git();

    try {
      other.commit("a");

      const id = other.bytes(body, "hash-object", "-t", type, "--literally", "-w", "--stdin").toString().trim();

      // update-ref refuses an object it cannot parse: the ref is written as a file.
      writeFileSync(join(other.dir, ".git/refs/tags/bad"), `${id}\n`);

      try {
        other.run("rev-list", "--all");

        return "lists it";
      } catch (e) {
        return e instanceof Error && /bad object refs\/tags\/bad/.test(e.message) ? "fatal: bad object refs/tags/bad" : String(e);
      }
    } finally {
      other.remove();
    }
  }

  /** What a fetch of `want` came to: a pack, or the refusal's class and code. */
  async function fetched(repo: Repository, want: string): Promise<string> {
    try {
      await repo.send([want], [], { ofs: true, thin: false });

      return "a pack";
    } catch (e) {
      if (!(e instanceof InputError)) throw e;

      return `refused: ${"code" in e ? String(e.code) : "no code"}: ${e.message}`;
    }
  }

  /**
   * What each walk makes of a fetch's `want` over `sql`, called directly, so that under `both` no
   * difference is logged for it: whether it reached the want, or the refusal's code. For the
   * cases of a row beyond its first, which a fetch through the store tests.
   */
  async function walkedDirectly(sql: Sql, want: string): Promise<{ ts: string; rust: string }> {
    if (!addon) throw new Error("the addon is not built");

    const outcome = (reached: Reached) =>
      reached(dbOf(sql), [want]).then(
        (r) => (r.has(want) ? "reached" : "not reached"),
        (e: Error) => `refused: ${"code" in e ? String(e.code) : e.message}`,
      );

    return { ts: await outcome(tsReached), rust: await outcome(rustReached(walksOf(addon), () => {})) };
  }

  const TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const commitOf = (...lines: string[]) => Buffer.from(`${lines.join("\n")}\nauthor ${WHO}\ncommitter ${WHO}\n\nm\n`);

  it("a ref at a tag without object and type lines, a want below another ref: git's rev-list refuses the repository, the Rust refuses the fetch, the TypeScript passes over the tag; the same for a tag of a bad type, a space after its type, or CR line ends, which the TypeScript follows", async () => {
    const body = Buffer.from("tag v\n\nm\n");
    const { repo, first, bad } = await withBad("tag", body);

    const others = [
      `object ${first}\ntype commitx\ntag v\ntagger ${WHO}\n\nm\n`,
      `object ${first}\ntype commit \ntag v\ntagger ${WHO}\n\nm\n`,
      `object ${first}\r\ntype commit\r\ntag v\r\ntagger ${WHO}\r\n\r\nm\r\n`,
    ].map((b) => Buffer.from(b));

    const verdicts = [];

    for (const other of others) {
      const { sql: otherSql, first: f } = await withBad("tag", other);

      verdicts.push({ git: gitsVerdict("tag", other), push: fsckObject("tag", other) !== null, walks: await walkedDirectly(otherSql, f) });
    }

    assert.deepEqual(
      { git: gitsVerdict("tag", body), push: fsckObject("tag", body) !== null, grove: await fetched(repo, first) },
      { git: "fatal: bad object refs/tags/bad", push: true, grove: RUST ? `refused: walk.bad_tag: tag ${bad}: no object and type lines` : "a pack" },
    );
    assert.deepEqual(verdicts, others.map(() => ({ git: "fatal: bad object refs/tags/bad", push: true, walks: { ts: "reached", rust: "refused: walk.bad_tag" } })));
  });

  /**
   * git's verdict on a repository of one commit and a ref, `refs/tags/bad`, at an object of `type`
   * whose body `bodyOf` makes of that commit's id, with no branch: the ids `rev-list --all` lists,
   * the commit's among them where git follows the bad object to it.
   */
  function gitLists(type: "tag" | "commit", bodyOf: (commit: string) => Buffer): string[] {
    const other = new Git();

    try {
      other.commit("a");

      const commit = other.run("rev-parse", "HEAD");
      const id = other.bytes(bodyOf(commit), "hash-object", "-t", type, "--literally", "-w", "--stdin").toString().trim();

      writeFileSync(join(other.dir, ".git/refs/tags/bad"), `${id}\n`);
      other.run("update-ref", "-d", "refs/heads/main");

      return other.run("rev-list", "--all").split("\n").map((l) => (l === commit ? "the commit" : l === id ? "the bad object" : l));
    } finally {
      other.remove();
    }
  }

  it("a ref at a commit whose parent line is in uppercase, the want its parent, which no other ref reaches: git and the Rust reach it and send the pack, the TypeScript takes the line for an id no object has; the same for a tag's object line", async () => {
    const upperCommit = (c: string) => commitOf(`tree ${TREE}`, `parent ${c.toUpperCase()}`);
    const upperTag = (c: string) => Buffer.from(`object ${c.toUpperCase()}\ntype commit\ntag v\ntagger ${WHO}\n\nm\n`);

    /** A repository whose only ref is at the object `bodyOf` makes of its one commit's id, and that commit. */
    async function upper(type: "tag" | "commit", bodyOf: (commit: string) => Buffer) {
      const sql = memorySql();
      const repo = await newRepo(sql);
      const { commit } = await repo.commit({ changes: { a: "a" }, message: "a" });
      const bad = await stored(sql, type, bodyOf(commit));

      await repo.updateRefs([{ name: "refs/heads/main", expect: commit, to: null }]);
      await sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/tags/bad', ?)", bad);

      return { sql, repo, commit };
    }

    const { repo, commit } = await upper("commit", upperCommit);
    const tagged = await upper("tag", upperTag);

    assert.deepEqual(
      {
        git: gitLists("commit", upperCommit),
        push: fsckObject("commit", upperCommit(commit)) !== null,
        grove: await fetched(repo, commit),
        tag: { git: gitLists("tag", upperTag), push: fsckObject("tag", upperTag(commit)) !== null, walks: await walkedDirectly(tagged.sql, tagged.commit) },
      },
      {
        git: ["the bad object", "the commit"],
        push: true,
        grove: RUST ? "a pack" : `refused: no code: not our ref ${commit}`,
        tag: { git: ["the commit"], push: true, walks: { ts: "not reached", rust: "reached" } },
      },
    );
  });

  it("a ref at a commit whose parent line is not hex, a want below another ref: git's rev-list refuses the repository, the Rust refuses the fetch, the TypeScript takes the line for an id no object has; the same for a tree line not hex, a parent line with bytes after its id, or CR line ends", async () => {
    const body = commitOf(`tree ${TREE}`, `parent ${"z".repeat(40)}`);
    const { repo, first, bad } = await withBad("commit", body);
    const others = [commitOf(`tree ${"z".repeat(40)}`), commitOf(`tree ${TREE}`, `parent ${first}x`), Buffer.from(commitOf(`tree ${TREE}`).toString().replaceAll("\n", "\r\n"))];

    const verdicts = [];

    for (const other of others) {
      const { sql: otherSql, first: f } = await withBad("commit", other);

      verdicts.push({ git: gitsVerdict("commit", other), push: fsckObject("commit", other) !== null, walks: await walkedDirectly(otherSql, f) });
    }

    assert.deepEqual(
      { git: gitsVerdict("commit", body), push: fsckObject("commit", body) !== null, grove: await fetched(repo, first) },
      { git: "fatal: bad object refs/tags/bad", push: true, grove: RUST ? `refused: walk.bad_commit: commit ${bad}: commit with a bad tree or parent line at 46` : "a pack" },
    );
    assert.deepEqual(verdicts, others.map(() => ({ git: "fatal: bad object refs/tags/bad", push: true, walks: { ts: "reached", rust: "refused: walk.bad_commit" } })));
  });
});

describe("what both counts the kept rows as holding", { skip: needsAddon }, () => {
  // The bound is on the count, so the count has to be near what is held: measured here on V8's
  // heap after a collection, while the rows of a whole walk are kept and before the TypeScript's
  // walk has read any. A history of both shapes: 2,000 commits in a line (a statement a row) under
  // 4,000 read 400 a statement.
  //
  // Only the one direction is asserted, the one that matters: what is held is no more than twice
  // what is counted, so the bound cannot let several times itself through. A count that is too
  // high only makes both skip a comparison sooner. And the heap is read as the least of three
  // readings after two collections each: under the load of the whole suite one reading once held
  // garbage a single collection had not taken, and failed a test that asserted both directions.
  it("is at least half of what V8 holds for them", async () => {
    if (!addon) return;

    setFlagsFromString("--expose-gc");

    // SAFETY: with the flag set, a new context's global `gc` is V8's collector.
    const collect = runInNewContext("gc") as () => void;
    const sql = memorySql();

    await newRepo(sql);

    const tree = await stored(sql, "tree", encodeTree([]));
    const commit = (parents: string[], message: string) => stored(sql, "commit", encodeCommit({ tree, parents, author: WHO, committer: WHO, message }));
    const merges: string[] = [];

    for (let m = 0; m < 10; m++) {
      const parents: string[] = [];

      for (let i = 0; i < 400; i++) parents.push(await commit([], `${m} ${i}\n`));

      merges.push(await commit(parents, `${m}\n`));
    }

    let tip = await commit(merges, "top\n");

    for (let i = 0; i < 2000; i++) tip = await commit([tip], `line ${i}\n`);

    await sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", tip);

    let counted = 0;

    const counting: Sql = {
      execute: async <R extends Row = Row>(query: string, ...params: SqlValue[]) => {
        const rows = await sql.execute<R>(query, ...params);

        if (!query.includes("hex(z)")) counted += answerBytes(query, params, rows);

        return rows;
      },
      transaction: (fn) => sql.transaction(fn),
    };

    const rust = rustReached(walksOf(addon), () => {});
    const target = ["1".repeat(40)];
    let held = 0;
    let start = 0;
    let probed = false;

    /** The heap in use, the least of three readings, each after two collections. */
    const leastHeap = () => {
      let least = Number.POSITIVE_INFINITY;

      for (let i = 0; i < 3; i++) {
        collect();
        collect();
        least = Math.min(least, process.memoryUsage().heapUsed);
      }

      return least;
    };

    // In the TypeScript walk's place: it runs while the rows are kept.
    const probe: Reached = () => {
      probed = true;
      held = leastHeap() - start;

      return Promise.resolve(new Set<string>());
    };

    // Once before, so that what a first walk leaves behind is not counted as held.
    await rust(dbOf(sql), target);
    start = leastHeap();
    await bothReached(probe, rust, differences, Number.MAX_SAFE_INTEGER)(dbOf(counting), target);

    const ratio = held / counted;

    // A measurement, not a heap that shrank: the probe ran while the rows were kept, and read them as held.
    assert.deepEqual([probed, held > 0], [true, true], `held ${held}`);
    assert.ok(counted > 3 << 20 && ratio < 2, `counted ${counted} bytes, held ${held}: ${ratio.toFixed(2)} times`);
  });
});

