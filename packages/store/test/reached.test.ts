// A fetch's want/have walk (format/reached.ts), the TypeScript's against the Rust's, on one
// database: for each walk a fetch makes (a clone, an incremental fetch, haves the server lacks, a
// want no ref reaches, a tag of a tag, a budget that runs out in the middle of a level, and the
// two walks of one fetch sharing a nearly spent budget) the two reach the same targets and leave
// the same on every counter of the meter, and what they reach is written out. Skipped, saying so,
// until scripts/build-addon.sh has built the addon. And the stored data the two read otherwise,
// which only a database written by hand holds (a push refuses both): under GROVE_FORMAT=both each
// is one of the differences docs/development.md lists in its table.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { RUN_BYTES } from "../src/db.js";
import { InputError, LimitError } from "../src/errors.js";
import { encodeCommit, encodeTree } from "../src/format/objects.js";
import { type Reached, WALK_BYTES, rustReached, tsReached } from "../src/format/reached.js";
import { modeOf, walksOf } from "../src/format/switch.js";
import type { Allowance } from "../src/meter.js";
import type { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { dbOf, meterOf, newRepo, push, stored } from "./repos.js";
import { memorySql } from "./sqlite.js";

const addonBuilt = existsSync(new URL("../../../crates/format-napi/grove-format.node", import.meta.url));
const addon = addonBuilt ? await import("grove-format-napi") : undefined;
const needsAddon = addonBuilt ? false : "the addon is not built: run scripts/build-addon.sh";

// Where the Rust refuses what the TypeScript passes over, what a test expects depends on which runs.
const RUST = modeOf(process.env.GROVE_FORMAT) !== "ts";

const WHO = "t <t@t> 0 +0000";

/** What a run of walks on one meter came to: what each reached, sorted, or what it threw; and what the meter had left. */
interface Walked {
  found: (string[] | string)[];
  left: Allowance;
}

/** `targets`, one walk each, in turn on one meter of `allowance`, by `reached`. */
async function walks(sql: Sql, allowance: Partial<Allowance>, targets: string[][], reached: Reached): Promise<Walked> {
  const meter = meterOf(allowance);
  const d = dbOf(sql, meter);
  const found: (string[] | string)[] = [];

  for (const t of targets) {
    try {
      found.push([...(await reached(d, t))].toSorted());
    } catch (e) {
      found.push(`throws ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { found, left: { bytes: meter.left("bytes"), items: meter.left("items"), reach: meter.left("reach") } };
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
describe("stored data the two walks read otherwise", () => {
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

    return { repo, first, bad };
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

  it("a ref at a tag without object and type lines, a want below another ref: git's rev-list refuses the repository, the Rust refuses the fetch, the TypeScript passes over the tag", async () => {
    const body = Buffer.from("tag v\n\nm\n");
    const { repo, first, bad } = await withBad("tag", body);

    assert.deepEqual(
      { git: gitsVerdict("tag", body), grove: await fetched(repo, first) },
      { git: "fatal: bad object refs/tags/bad", grove: RUST ? `refused: walk.bad_tag: tag ${bad}: no object and type lines` : "a pack" },
    );
  });

  it("a ref at a commit whose parent line is not hex, a want below another ref: git's rev-list refuses the repository, the Rust refuses the fetch, the TypeScript takes the line for an id no object has", async () => {
    const tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const body = Buffer.from(`tree ${tree}\nparent ${"z".repeat(40)}\nauthor ${WHO}\ncommitter ${WHO}\n\nm\n`);
    const { repo, first, bad } = await withBad("commit", body);

    assert.deepEqual(
      { git: gitsVerdict("commit", body), grove: await fetched(repo, first) },
      { git: "fatal: bad object refs/tags/bad", grove: RUST ? `refused: walk.bad_commit: commit ${bad}: commit with a bad tree or parent line at 46` : "a pack" },
    );
  });
});
