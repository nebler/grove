// gc's marking (format/marked.ts): judged by git on repositories git made, the TypeScript's against
// the Rust's on one database, the `both` rule with one side made to disagree, every path on which
// gc must delete nothing (the database left as it was, row for row), and the stored data the two
// read otherwise, which only a database written by hand holds: under GROVE_FORMAT=both each test
// of those is one of the differences docs/development.md lists in its table. The tests that need
// the Rust are skipped, saying so, until scripts/build-addon.sh has built the addon.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { InputError, LimitError } from "../src/errors.js";
import { collectGarbage } from "../src/gc.js";
import { GC_WALK_BYTES, type Mark, type Verdict, rustMark, tsMark } from "../src/format/marked.js";
import { type ObjectType, hashObject } from "../src/format/objects.js";
import type { NewWalk } from "../src/format/reached.js";
import { Differences, bothMark, differences, fsckObject, modeOf, walksOf } from "../src/format/switch.js";
import type { Log } from "../src/seams.js";
import type { Row, Sql, SqlValue } from "../src/sql.js";
import { type GcOutcome, Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { entryHead, pack } from "./packs.js";
import { fetchInto, newRepo, stored } from "./repos.js";
import { failing, forkSql, memorySql } from "./sqlite.js";

const addonBuilt = existsSync(new URL("../../../crates/format-napi/grove-format.node", import.meta.url));
const addon = addonBuilt ? await import("grove-format-napi") : undefined;
const needsAddon = addonBuilt ? false : "the addon is not built: run scripts/build-addon.sh";

const MODE = modeOf(process.env.GROVE_FORMAT);

const WHO = "t <t@t> 0 +0000";

/** A log, and what gc warned through it. */
interface Kept {
  log: Log;
  warned: string[];
}

/** A log that keeps what gc warns. */
function kept(): Kept {
  const warned: string[] = [];

  return { log: { info: () => {}, warn: (msg, fields) => warned.push(`${msg} ${JSON.stringify(fields)}`) }, warned };
}

/** The Rust's marking, its work counted nowhere. */
const rust = (maxBytes = GC_WALK_BYTES): Mark => {
  if (!addon) throw new Error("the addon is not built");

  return rustMark(walksOf(addon), () => {}, maxBytes);
};

/** Every row of every table, blobs in hex, each table's rows sorted: what "the database as it was" means here. */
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

/** The ids of the stored objects. */
async function storedIds(sql: Sql): Promise<string[]> {
  return (await sql.execute<{ oid: string }>("SELECT oid FROM objects ORDER BY oid")).map((r) => r.oid);
}

/** The ids in `git <args>`'s output, a line each, first on the line, sorted. */
const listed = (git: Git, ...args: string[]) =>
  git
    .run(...args)
    .split("\n")
    .flatMap((l) => (l ? [l.split(" ")[0] ?? ""] : []))
    .toSorted();

/** The ids `git fsck --unreachable --no-reflogs` prints, sorted. */
const unreachable = (git: Git) =>
  git
    .run("fsck", "--unreachable", "--no-reflogs", "--no-progress")
    .split("\n")
    .flatMap((l) => (l.startsWith("unreachable ") ? [l.split(" ")[2] ?? ""] : []))
    .toSorted();

/**
 * A repository of what gc meets: a merge, a file reachable only two directories down, a
 * submodule's entry, tags of a commit, of a tag, of a tree and of a blob, 40 commits on one tree,
 * 2,000 refs more (tags of main), and two branches that will be deleted, each with a commit, a
 * tree and a file only it has.
 */
function gcRepo(): Git {
  const git = new Git();

  git.write("a", "a\n");
  git.commit("one");
  git.run("checkout", "-q", "-b", "side");
  git.write("s/x", "side\n");
  git.commit("side");
  git.run("checkout", "-q", "main");
  git.write("d/e/f", "deep\n");
  git.commit("two");
  git.run("merge", "-q", "--no-ff", "-m", "merge", "side");
  git.run("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
  git.run("commit", "-q", "-m", "submodule");
  git.run("tag", "-a", "t1", "-m", "t1", "main~1");
  git.run("-c", "advice.nestedTag=false", "tag", "-a", "t2", "-m", "t2", "t1");
  git.run("tag", "-a", "tt", "-m", "tt", "main~2^{tree}");
  git.run("tag", "-a", "tb", "-m", "tb", "main:a");

  let tip = git.run("rev-parse", "main");
  const tree = git.run("rev-parse", "main^{tree}");

  for (let i = 0; i < 40; i++) tip = git.run("commit-tree", tree, "-p", tip, "-m", `same tree ${i}`);

  git.run("update-ref", "refs/heads/shared", tip);

  for (const gone of ["gone1", "gone2"]) {
    git.run("checkout", "-q", "-b", gone, "main");
    git.write(`${gone}/x/y`, `${gone}\n`);
    git.commit(gone);
    git.run("checkout", "-q", "main");
  }

  const main = git.run("rev-parse", "main");

  git.bytes(Buffer.from(Array.from({ length: 2000 }, (_, i) => `create refs/tags/n${i} ${main}\n`).join("")), "update-ref", "--stdin");

  return git;
}

/** Every ref of `git`, by name, with its id. */
const refsOf = (git: Git) =>
  git
    .run("for-each-ref", "--format=%(refname) %(objectname)")
    .split("\n")
    .map((l) => {
      const [name = "", to = ""] = l.split(" ");

      return { name, expect: null, to };
    });

/**
 * `git`'s refs pushed to a new repository, then its branches gone1 and gone2 deleted in both, and
 * in the store's quarantine a refused push's objects and one object a ref reaches: the database
 * and the ids it stores.
 */
async function pushed(git: Git): Promise<{ sql: Sql; repo: Repository }> {
  const sql = memorySql();
  const repo = await newRepo(sql);
  const refs = refsOf(git);
  // The refs git names in one pack; the 2,000 tags of main, which it holds, moved in one call.
  const [tags, others] = [refs.filter((r) => /^refs\/tags\/n\d+$/.test(r.name)), refs.filter((r) => !/^refs\/tags\/n\d+$/.test(r.name))];
  const result = await repo.receive(git.pack(others.map((r) => r.to)), others);

  assert.ok(result.results.every((r) => r.ok));
  assert.ok((await repo.updateRefs(tags)).results.every((r) => r.ok));

  for (const gone of ["gone1", "gone2"]) {
    await repo.updateRefs([{ name: `refs/heads/${gone}`, expect: git.run("rev-parse", gone), to: null }]);
    git.run("branch", "-q", "-D", gone);
  }

  // A push refused (its ref was not where it said): its commit, tree and file wait in quarantine.
  git.run("checkout", "-q", "-b", "refused", "main");
  git.write("refused", "refused\n");
  git.commit("refused");

  const refused = await repo.receive(git.pack(["refused", "^main"]), [{ name: "refs/heads/main", expect: "0".repeat(40), to: git.run("rev-parse", "refused") }]);

  assert.deepEqual(refused.results.map((r) => r.ok), [false]);
  git.run("checkout", "-q", "main");
  git.run("branch", "-q", "-D", "refused");
  // And one object a ref reaches, as a gc stopped after its second step leaves one.
  await sql.execute("INSERT INTO quarantine (oid) VALUES (?)", git.run("rev-parse", "main:d"));

  return { sql, repo };
}

describe("gc's marking, judged by git", () => {
  let git: Git;

  before(() => {
    git = gcRepo();
  });

  after(() => git?.remove());

  it("keeps what git rev-list --objects --all lists, deletes what git fsck --unreachable finds, empties quarantine, and a fetch after it still fscks", { timeout: 120_000 }, async () => {
    const { sql, repo } = await pushed(git);
    const before = await storedIds(sql);
    const kept = listed(git, "rev-list", "--objects", "--all");
    const dead = unreachable(git).filter((id) => before.includes(id));

    // The refused push's three (a commit, its tree, its file) and each deleted branch's five (a
    // commit, its tree, two directories, a file) are dead; nothing else is.
    assert.equal(dead.length, 13);
    assert.deepEqual(before, [...kept, ...dead].toSorted());

    const gc = await repo.gc();

    assert.deepEqual(gc, { ...gc, reachable: kept.length, deleted: dead.length });
    assert.deepEqual(await storedIds(sql), kept);
    assert.deepEqual(await sql.execute("SELECT oid FROM quarantine"), []);
    assert.equal(await repo.needsGc(), false);

    const main = git.run("rev-parse", "main");

    git.verifyPack((await fetchInto(repo, [main])).pack, main);
  });
});

describe("gc's marking, the TypeScript's and the Rust's, on one database", { skip: needsAddon }, () => {
  /** What a gc of a copy of `sql` by `chosen` came to: its result but the time, and every row left. */
  async function gcOf(sql: Sql, chosen: Mark) {
    const copy = await forkSql(sql);
    const { reachable, deleted } = await collectGarbage(copy, kept().log, chosen);

    return { reachable, deleted, rows: await dump(copy) };
  }

  it("deletes the same rows and takes the same ids out of quarantine, of the repository git judges above", { timeout: 120_000 }, async () => {
    const git = gcRepo();

    try {
      const { sql } = await pushed(git);

      assert.deepEqual(await gcOf(sql, rust()), await gcOf(sql, tsMark));
    } finally {
      git.remove();
    }
  });

  it("deletes the same rows of a history whose commits share a tree, and of one whose deleted branch's tree is shared with a kept one", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit: first } = await repo.commit({ changes: { a: "1", "d/b": "2" }, message: "1" });

    for (let i = 0; i < 30; i++) await repo.commit({ changes: { [`f${i % 3}`]: String(i) }, message: String(i) });

    const { commit: gone } = await repo.commit({ branch: "gone", expect: null, changes: { g: "gone" }, message: "gone" });

    await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);
    await repo.updateRefs([{ name: "refs/tags/first", expect: null, to: first }]);

    const [t, r] = [await gcOf(sql, tsMark), await gcOf(sql, rust())];

    assert.deepEqual(r, t);
    // The deleted branch's commit and the tree only it has; its file "g" too.
    assert.equal(t.deleted, 3);
  });
});

describe("under both, gc deletes only what both markings call dead", () => {
  /** `tsMark`, but calling the ids of `live` live and those of `dead` dead, whatever it reached. */
  const lying =
    (live: Set<string>, dead: Set<string>): Mark =>
    async (d, roots) => {
      const m = await tsMark(d, roots);
      const twist = (oid: string, v: Verdict): Verdict => (live.has(oid) ? "live" : dead.has(oid) ? "dead" : v);

      return {
        objects: (page) => m.objects(page).map((v, k) => twist(page[k]?.oid ?? "", v)),
        ids: (oids) => m.ids(oids).map((v, k) => twist(oids[k] ?? "", v)),
        close: () => m.close(),
      };
    };

  for (const liarIs of ["the TypeScript", "the Rust"] as const) {
    it(`${liarIs} calling a live file dead and two dead files live, the other marking right: the three are kept, the quarantined one stays there, the rest goes, and one difference names them`, async () => {
      const sql = memorySql();
      const repo = await newRepo(sql);

      await repo.commit({ changes: { a: "main" }, message: "1" });

      const { commit: gone } = await repo.commit({ branch: "gone", expect: null, changes: { g: "gone" }, message: "gone" });
      const goneTree = (await repo.readCommit(gone))?.tree ?? "";
      // Stored by hand, it waits in quarantine, as a refused push's objects do.
      const quarantined = await stored(sql, "blob", Buffer.from("refused\n"));

      await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

      // Files only, so that what either marking keeps keeps what it names.
      const [mainFile, goneFile] = [hashObject("blob", Buffer.from("main")), hashObject("blob", Buffer.from("gone"))];
      const liar = lying(new Set([goneFile, quarantined]), new Set([mainFile]));
      const own = new Differences(() => {});
      const marking = liarIs === "the TypeScript" ? bothMark(liar, tsMark, own) : bothMark(tsMark, liar, own);
      const before = await storedIds(sql);
      const result = await collectGarbage(sql, kept().log, marking);

      // Of the dead (gone, its tree, its file, the blob in quarantine), the two agree on two.
      assert.equal(result.deleted, 2);
      assert.deepEqual(await storedIds(sql), before.filter((id) => id !== gone && id !== goneTree));
      assert.deepEqual((await sql.execute<{ oid: string }>("SELECT oid FROM quarantine")).map((r) => r.oid), [quarantined]);
      assert.equal(own.count, 1);

      const [liars, rights] = liarIs === "the TypeScript" ? (["ts", "rust"] as const) : (["rust", "ts"] as const);
      const shown = own.last[0];

      // The quarantined file twice: its object's row and its quarantine's.
      assert.deepEqual(
        { call: shown?.call, liar: shown?.[liars], right: shown?.[rights] },
        { call: "mark", liar: `keeps 3 rows the other deletes, the first ${[goneFile, quarantined].toSorted().join(" ")}`, right: `keeps 1 rows the other deletes, the first ${mainFile}` },
      );
    });
  }
});

describe("under both, one gc is one report", () => {
  /** `tsMark`, but calling the ids of `dead` dead, and throwing as it is asked of the ids of a page of `throwsAt` (the deltas' or the quarantine's), if given. */
  const calling =
    (dead: string[], throwsAt?: "deltas" | "quarantine"): Mark =>
    async (d, roots) => {
      const m = await tsMark(d, roots);
      const twist = (oid: string, v: Verdict): Verdict => (dead.includes(oid) ? "dead" : v);
      let pages = 0;

      return {
        objects: (page) => m.objects(page).map((v, k) => twist(page[k]?.oid ?? "", v)),
        ids: (oids) => {
          pages += 1;

          // gc asks the deltas' page first, then the quarantine's.
          if (throwsAt === (pages === 1 ? "deltas" : "quarantine")) throw new Error("the walk failed");

          return m.ids(oids).map((v, k) => twist(oids[k] ?? "", v));
        },
        close: () => m.close(),
      };
    };

  /** A repository whose main names `files` files, each its own blob, and in quarantine one of them. */
  async function withFiles(files: number) {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const changes = Object.fromEntries(Array.from({ length: files }, (_, i) => [`f${String(i).padStart(2, "0")}`, `file ${i}`]));

    await repo.commit({ changes, message: "files" });
    await sql.execute("INSERT INTO quarantine (oid) VALUES (?)", hashObject("blob", Buffer.from("file 0")));

    const blobs = Object.values(changes).map((c) => hashObject("blob", Buffer.from(c)));

    return { sql, repo, blobs };
  }

  for (const throwsAt of ["deltas", "quarantine"] as const) {
    it(`a Rust that disagrees on a page of objects and then throws on the ${throwsAt === "deltas" ? "deltas'" : "quarantine's"} page: one difference, saying it threw and what each kept until then`, async () => {
      const { sql, repo, blobs } = await withFiles(3);
      const own = new Differences(() => {});
      const came = await outcome(sql, repo, [], () => collectGarbage(sql, kept().log, bothMark(tsMark, calling(blobs, throwsAt), own)));

      assert.deepEqual(
        { came, count: own.count, last: own.last.map((d) => ({ call: d.call, ts: d.ts, rust: d.rust })) },
        {
          came: "refused: Error: the walk failed",
          count: 1,
          last: [{ call: "mark", ts: `marks, and until then keeps 3 rows the other deletes, the first ${blobs.toSorted().join(" ")}`, rust: "throws Error: the walk failed, and until then keeps 0 rows the other deletes" }],
        },
      );
    });
  }

  it("a Rust that disagrees on 25 stored files and 1 row of quarantine: one difference that counts the 26 rows and shows the first 20 ids, each once", async () => {
    const { sql, blobs } = await withFiles(25);
    const own = new Differences(() => {});

    await collectGarbage(sql, kept().log, bothMark(tsMark, calling(blobs), own));

    assert.deepEqual(own.last.map((d) => ({ call: d.call, ts: d.ts, rust: d.rust })), [
      { call: "mark", ts: `keeps 26 rows the other deletes, the first ${blobs.toSorted().slice(0, 20).join(" ")}`, rust: "keeps 0 rows the other deletes" },
    ]);
  });
});

/** A tree's body of `entries`, each its mode, its name and its id, in the order given. */
const treeOf = (entries: [string, string, string][]) => Buffer.concat(entries.map(([mode, name, id]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")])));

/** A commit's body of `lines` (its tree and parents), then an author, a committer and a message. */
const commitOf = (...lines: string[]) => Buffer.from(`${lines.join("\n")}\nauthor ${WHO}\ncommitter ${WHO}\n\nm\n`);

const PACK_KIND: Record<ObjectType, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };

/** Whether a push of `objects` and a ref at `tip` lands, on a new repository. */
async function lands(objects: [ObjectType, Buffer][], tip: string): Promise<boolean> {
  const repo = await newRepo();
  const p = pack(objects.map(([type, data]) => [entryHead(PACK_KIND[type], data.length), deflateSync(data)]));
  const { results } = await repo.receive(p, [{ name: "refs/heads/x", expect: null, to: tip }]);

  return results[0]?.ok === true;
}

/** What `git rev-list --objects --all` says of a repository of `objects`, written as they are, and a ref at each of `tips`: the ids it lists, sorted, or that it refuses. */
function gitLists(objects: [ObjectType, Buffer][], tips: string[]): string[] | "refuses" {
  const git = new Git();

  try {
    for (const [type, data] of objects) git.bytes(data, "hash-object", "-t", type, "--literally", "-w", "--stdin");

    // update-ref refuses an object it cannot parse: each ref is written as a file.
    mkdirSync(join(git.dir, ".git/refs/heads"), { recursive: true });
    tips.forEach((tip, i) => writeFileSync(join(git.dir, `.git/refs/heads/r${i}`), `${tip}\n`));

    try {
      return listed(git, "rev-list", "--objects", "--all");
    } catch {
      return "refuses";
    }
  } finally {
    git.remove();
  }
}

/**
 * A repository with a commit on main and a branch deleted (so gc has something to delete, and the
 * repository needs a gc), and beside them objects and refs written by hand, out of quarantine, as
 * old stored data would be.
 */
async function handMade() {
  const sql = memorySql();
  const repo = await newRepo(sql);

  await repo.commit({ changes: { a: "main" }, message: "main" });

  const { commit: gone } = await repo.commit({ branch: "gone", expect: null, changes: { g: "gone" }, message: "gone" });

  await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

  const objects: [ObjectType, Buffer][] = [];

  const put = async (type: ObjectType, data: Buffer) => {
    const oid = await stored(sql, type, data);

    await sql.execute("DELETE FROM quarantine WHERE oid = ?", oid);
    objects.push([type, data]);

    return oid;
  };

  const ref = (oid: string) => sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/heads/odd', ?)", oid);

  return { sql, repo, gone, put, ref, objects };
}

/**
 * What a gc by `run` came to: which of `ids` it kept; or, where it threw, its code, once the test
 * has checked that the database is as it was, row for row (the metadata table's too), and that
 * needsGc says what it said before.
 */
async function outcome(sql: Sql, repo: Repository, ids: string[], run: () => Promise<GcOutcome> = () => repo.gc()): Promise<boolean[] | string> {
  const before = await dump(sql);
  const needed = await repo.needsGc();

  try {
    await run();
  } catch (e) {
    assert.deepEqual(await dump(sql), before, "a gc that throws leaves the database as it was");
    assert.equal(await repo.needsGc(), needed, "a gc that throws leaves needsGc as it was");

    return `refused: ${e instanceof Error && "code" in e ? String(e.code) : String(e)}`;
  }

  const left = await storedIds(sql);

  return ids.map((id) => left.includes(id));
}

/** The answer under GROVE_FORMAT: the TypeScript's under ts, the Rust's under rust, and under both the Rust's too (what either keeps is kept, and either's refusal refuses). */
const byMode = <T, U>(ts: T, rust: U): T | U => (MODE === "ts" ? ts : rust);

describe("where the TypeScript's marking and the Rust's differ", () => {
  let before = 0;

  // Each test here is one difference under both, and none under the other modes.
  const counted = () => {
    assert.equal(differences.count - before, MODE === "both" ? 1 : 0);
  };

  it("a tree that names an id as a file and, a level down, as a directory: git refuses the repository and a push is refused; the Rust reads it and keeps what is below it; the TypeScript never reads it, and deletes that", async () => {
    const { sql, repo, put, ref, objects } = await handMade();
    const e = await put("blob", Buffer.from("below\n"));
    const x = await put("tree", treeOf([["100644", "e", e]]));
    const s = await put("tree", treeOf([["40000", "x", x]]));
    const t = await put("tree", treeOf([["100644", "a", x], ["40000", "b", s]]));
    const c = await put("commit", commitOf(`tree ${t}`));

    await ref(c);
    before = differences.count;
    assert.deepEqual(
      { git: gitLists(objects, [c]), push: await lands(objects, c), grove: await outcome(sql, repo, [x, e]) },
      { git: "refuses", push: false, grove: byMode([true, false], [true, true]) },
    );
    counted();
  });

  it("a directory of mode 040000: git lists what is below it and a push is refused (zero-padded mode); the Rust follows it by its type bits; the TypeScript keeps it as a file, and deletes what is below it; the same for 40755 and 1040000", async () => {
    for (const mode of ["040000", "40755", "1040000"]) {
      const { sql, repo, put, ref, objects } = await handMade();
      const f = await put("blob", Buffer.from("below\n"));
      const d = await put("tree", treeOf([["100644", "f", f]]));
      const t = await put("tree", treeOf([[mode, "d", d]]));
      const c = await put("commit", commitOf(`tree ${t}`));

      await ref(c);
      before = differences.count;

      // The second through the markings themselves, which the switch does not compare.
      const grove = mode === "040000" ? await outcome(sql, repo, [d, f]) : { ts: await outcome(sql, repo, [d, f], () => collectGarbage(sql, kept().log, tsMark)) };
      const want = mode === "040000" ? byMode([true, false], [true, true]) : { ts: [true, false] };

      assert.deepEqual(
        { git: gitLists(objects, [c]), push: fsckObject("tree", treeOf([[mode, "d", d]])), grove },
        { git: [c, t, d, f].toSorted(), push: mode === "040000" ? "zero-padded mode" : byMode(`bad mode ${mode}`, "bad mode"), grove: want },
        mode,
      );

      if (mode === "040000") counted();
    }

    if (!addon) return;

    // The Rust keeps what is below 40755 and 1040000 too.
    for (const mode of ["40755", "1040000"]) {
      const { sql, repo, put, ref } = await handMade();
      const f = await put("blob", Buffer.from("below\n"));
      const d = await put("tree", treeOf([["100644", "f", f]]));

      await ref(await put("commit", commitOf(`tree ${await put("tree", treeOf([[mode, "d", d]]))}`)));
      assert.deepEqual(await outcome(sql, repo, [d, f], () => collectGarbage(sql, kept().log, rust())), [true, true], mode);
    }
  });

  it("a directory whose tree is missing, its id a delta's row: git refuses the repository and a push is refused (missing tree); the Rust counts the id reached, and keeps the row; the TypeScript deletes it", async () => {
    const { sql, repo, put, ref, objects } = await handMade();
    const m = "9".repeat(40);
    const t = await put("tree", treeOf([["40000", "m", m]]));
    const c = await put("commit", commitOf(`tree ${t}`));

    await ref(c);
    await sql.execute("INSERT INTO deltas (oid, base, size, z) VALUES (?, ?, 1, ?)", m, t, deflateSync(Buffer.from("x")));
    before = differences.count;

    const deltaLeft = async () => (await sql.execute("SELECT oid FROM deltas WHERE oid = ?", m)).length === 1;
    const grove = await outcome(sql, repo, [t]);

    assert.deepEqual(
      { git: gitLists(objects, [c]), push: await lands(objects, c), grove, delta: await deltaLeft() },
      { git: "refuses", push: false, grove: [true], delta: byMode(false, true) },
    );
    counted();
  });

  it("a ref at a tag with a line git cannot read: git refuses the repository and a push is refused; the Rust refuses the gc (walk.bad_tag), which deletes nothing; the TypeScript passes over the tag; for a tag without object and type lines, and one whose type line is bogus", async () => {
    const { sql, repo, gone, put, ref, objects } = await handMade();
    const body = Buffer.from("tag v\n\nm\n");
    const bad = await put("tag", body);

    await ref(bad);
    before = differences.count;
    assert.deepEqual(
      { git: gitLists(objects, [bad]), push: fsckObject("tag", body) !== null, grove: await outcome(sql, repo, [bad, gone]) },
      { git: "refuses", push: true, grove: byMode([true, false], "refused: walk.bad_tag") },
    );
    counted();

    // A type line of bogus beside a good object line, through the markings themselves, which the
    // switch does not compare: the TypeScript does not follow it to the commit, its tree and file.
    const walked = async (chosen: Mark) => {
      const other = await handMade();
      const f = await other.put("blob", Buffer.from("below\n"));
      const t = await other.put("tree", treeOf([["100644", "f", f]]));
      const c = await other.put("commit", commitOf(`tree ${t}`));
      const bogus = Buffer.from(`object ${c}\ntype bogus\ntag v\ntagger ${WHO}\n\nm\n`);
      const tag = await other.put("tag", bogus);

      await other.ref(tag);

      return {
        git: gitLists(other.objects, [tag]),
        push: fsckObject("tag", bogus),
        grove: await outcome(other.sql, other.repo, [tag, c, t, f], () => collectGarbage(other.sql, kept().log, chosen)),
      };
    };

    const walks = { ts: await walked(tsMark), rust: addon ? await walked(rust()) : { git: "refuses", push: "missing or bad type line", grove: "refused: walk.bad_tag" } };

    assert.deepEqual(walks, {
      ts: { git: "refuses", push: "missing or bad type line", grove: [true, false, false, false] },
      rust: { git: "refuses", push: "missing or bad type line", grove: "refused: walk.bad_tag" },
    });
  });

  it("a ref at a commit whose parent line is not hex: git refuses the repository and a push is refused; the Rust refuses the gc (walk.bad_commit); the TypeScript takes the line for an id no object has; the same for a tree line not hex, a parent line with bytes after its id, and CR LF line ends", async () => {
    const { sql, repo, gone, put, ref, objects } = await handMade();
    const tree = await put("tree", treeOf([]));

    const bodies = [
      commitOf(`tree ${tree}`, `parent ${"z".repeat(40)}`),
      commitOf(`tree ${"z".repeat(40)}`),
      commitOf(`tree ${tree}`, `parent ${tree}0`),
      Buffer.from(`tree ${tree}\r\nauthor ${WHO}\r\ncommitter ${WHO}\r\n\r\nm\r\n`),
    ];

    const [first = Buffer.alloc(0)] = bodies;
    const bad = await put("commit", first);

    await ref(bad);
    before = differences.count;
    assert.deepEqual(
      { git: gitLists(objects, [bad]), push: fsckObject("commit", first) !== null, grove: await outcome(sql, repo, [bad, gone]) },
      { git: "refuses", push: true, grove: byMode([true, false], "refused: walk.bad_commit") },
    );
    counted();

    // The rest through the markings themselves, which the switch does not compare, each on a
    // database of its own.
    for (const body of bodies.slice(1)) {
      const walked = async (chosen: Mark) => {
        const other = await handMade();
        const otherTree = await other.put("tree", treeOf([]));
        const id = await other.put("commit", Buffer.from(body.toString("latin1").replaceAll(tree, otherTree), "latin1"));

        await other.ref(id);

        return { git: gitLists(other.objects, [id]), grove: await outcome(other.sql, other.repo, [id], () => collectGarbage(other.sql, kept().log, chosen)) };
      };

      const walks = { ts: await walked(tsMark), rust: addon ? await walked(rust()) : { git: "refuses", grove: "refused: walk.bad_commit" } };

      assert.deepEqual(walks, { ts: { git: "refuses", grove: [true] }, rust: { git: "refuses", grove: "refused: walk.bad_commit" } }, body.toString("latin1"));
    }
  });

  it("a ref at a commit with no tree line: git refuses the repository and a push is refused; the Rust refuses the gc (walk.bad_commit); the TypeScript reads no tree", async () => {
    const { sql, repo, gone, put, ref, objects } = await handMade();
    const body = Buffer.from(`author ${WHO}\ncommitter ${WHO}\n\nm\n`);
    const bad = await put("commit", body);

    await ref(bad);
    before = differences.count;
    assert.deepEqual(
      { git: gitLists(objects, [bad]), push: fsckObject("commit", body) !== null, grove: await outcome(sql, repo, [bad, gone]) },
      { git: "refuses", push: true, grove: byMode([true, false], "refused: walk.bad_commit") },
    );
    counted();
  });

  it("a ref at a commit whose parent line is in uppercase, the parent's commit no other ref reaches: git lists the parent and a push is refused; the Rust reads the line as git does, and keeps the parent; the TypeScript takes the line for an id no object has, and deletes it; the same for a commit's tree line and a tag's object line", async () => {
    const { sql, repo, put, ref, objects } = await handMade();
    const tree = await put("tree", treeOf([]));
    const parent = await put("commit", commitOf(`tree ${tree}`));
    const body = commitOf(`tree ${tree}`, `parent ${parent.toUpperCase()}`);
    const child = await put("commit", body);

    await ref(child);
    before = differences.count;
    assert.deepEqual(
      { git: gitLists(objects, [child]), push: fsckObject("commit", body) !== null, grove: await outcome(sql, repo, [child, parent]) },
      { git: [tree, parent, child].toSorted(), push: true, grove: byMode([true, false], [true, true]) },
    );
    counted();

    // The rest through the markings themselves, which the switch does not compare, each on a
    // database of its own: a ref at a commit whose tree line is in uppercase, and at a tag of a
    // commit whose object line is; what is below the line is a tree naming a file.
    for (const at of ["commit", "tag"] as const) {
      const walked = async (chosen: Mark) => {
        const other = await handMade();
        const f = await other.put("blob", Buffer.from("below\n"));
        const t = await other.put("tree", treeOf([["100644", "f", f]]));
        const c = await other.put("commit", at === "commit" ? commitOf(`tree ${t.toUpperCase()}`) : commitOf(`tree ${t}`));
        const tagBody = Buffer.from(`object ${c.toUpperCase()}\ntype commit\ntag v\ntagger ${WHO}\n\nm\n`);
        const tip = at === "commit" ? c : await other.put("tag", tagBody);
        const below = at === "commit" ? [t, f] : [c, t, f];

        await other.ref(tip);

        return {
          git: gitLists(other.objects, [tip]),
          push: at === "commit" ? fsckObject("commit", commitOf(`tree ${t.toUpperCase()}`)) : fsckObject("tag", tagBody),
          grove: await outcome(other.sql, other.repo, below, () => collectGarbage(other.sql, kept().log, chosen)),
          listed: [tip, ...below].toSorted(),
        };
      };

      const ts = await walked(tsMark);
      const push = at === "commit" ? "bad tree line" : "missing or bad object line";

      assert.deepEqual({ git: ts.git, push: ts.push, grove: ts.grove }, { git: ts.listed, push, grove: at === "commit" ? [false, false] : [false, false, false] }, at);

      if (!addon) continue;

      const r = await walked(rust());

      assert.deepEqual({ git: r.git, push: r.push, grove: r.grove }, { git: r.listed, push, grove: at === "commit" ? [true, true] : [true, true, true] }, at);
    }
  });

  it("a ref whose id is in uppercase, at a commit no other ref reaches: no push and no call of the file API stores one; the Rust refuses the ids as not packed so, and gc deletes nothing; the TypeScript finds no object of that id, and deletes the commit and its tree; the same for a stored object's row whose id is in uppercase", async () => {
    const { sql, repo, put, ref } = await handMade();
    const tree = await put("tree", treeOf([]));
    const tip = await put("commit", commitOf(`tree ${tree}`));

    // The file API takes an id in lowercase alone, and a push's ids are stored in lowercase
    // (request-differences.test.ts, "a push whose ids are in uppercase").
    await assert.rejects(repo.updateRefs([{ name: "refs/heads/upper", expect: null, to: tip.toUpperCase() }]));
    await ref(tip.toUpperCase());
    before = differences.count;
    assert.deepEqual(await outcome(sql, repo, [tip, tree]), byMode([false, false], "refused: napi.bad_ids"));
    counted();

    // A stored object's row, through the markings themselves, which the switch does not compare:
    // a copy of the main branch's commit's row under its id in uppercase, which nothing names.
    const rowed = async (chosen: Mark) => {
      const other = await handMade();
      const [{ oid: main } = { oid: "" }] = await other.sql.execute<{ oid: string }>("SELECT oid FROM refs WHERE name = 'refs/heads/main'");

      await other.sql.execute("CREATE TEMP TABLE upper AS SELECT * FROM objects WHERE oid = ?", main);
      await other.sql.execute("UPDATE upper SET oid = upper(oid)");
      await other.sql.execute("INSERT INTO objects SELECT * FROM upper");
      await other.sql.execute("DROP TABLE upper");

      return outcome(other.sql, other.repo, [main, main.toUpperCase()], () => collectGarbage(other.sql, kept().log, chosen));
    };

    assert.deepEqual(await rowed(tsMark), [true, false]);

    if (addon) assert.deepEqual(await rowed(rust()), "refused: napi.bad_stored");
  });

  it("a tree that names a stored tree only as a file: git lists the tree as a file and not what is below it, and a push is refused; the Rust refuses the gc (walk.unfollowed), as it would delete what is below; the TypeScript keeps the tree and deletes what is below it", async () => {
    const { sql, repo, put, ref, objects } = await handMade();
    const e = await put("blob", Buffer.from("below\n"));
    const x = await put("tree", treeOf([["100644", "e", e]]));
    const t = await put("tree", treeOf([["100644", "x", x]]));
    const c = await put("commit", commitOf(`tree ${t}`));

    await ref(c);
    before = differences.count;
    assert.deepEqual(
      { git: gitLists(objects, [c]), push: await lands(objects, c), grove: await outcome(sql, repo, [x, e]) },
      { git: [c, t, x].toSorted(), push: false, grove: byMode([true, false], "refused: walk.unfollowed") },
    );
    counted();
  });

  it("a tree with an entry of an empty name: git refuses the repository and a push is refused; the Rust refuses the gc (walk.bad_tree); the TypeScript reads the entry", async () => {
    const { sql, repo, gone, put, ref, objects } = await handMade();
    const f = await put("blob", Buffer.from("named\n"));
    const body = treeOf([["100644", "", f]]);
    const t = await put("tree", body);
    const c = await put("commit", commitOf(`tree ${t}`));

    await ref(c);
    before = differences.count;
    assert.deepEqual(
      { git: gitLists(objects, [c]), push: fsckObject("tree", body) !== null, grove: await outcome(sql, repo, [f, gone]) },
      { git: "refuses", push: true, grove: byMode([true, false], "refused: walk.bad_tree") },
    );
    counted();
  });

  it("where the TypeScript's marking answers: the Rust's past its memory refuses the gc as a limit, which deletes nothing, a difference under both", { skip: needsAddon }, async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 300; i++) await repo.commit({ changes: { a: String(i) }, message: String(i) });

    const { commit: gone } = await repo.commit({ branch: "gone", expect: null, changes: { g: "gone" }, message: "gone" });

    await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

    // 4 KiB stands for GC_WALK_BYTES, which only a repository of millions of objects passes.
    // Under both, the marking goes through the switch's comparison, which logs the difference.
    const small = rust(4096);
    const chosen = MODE === "both" ? bothMark(tsMark, small, differences) : small;

    before = differences.count;

    const copy = await forkSql(sql);
    const ts = await outcome(copy, repo, [gone], () => collectGarbage(copy, kept().log, tsMark));
    const { log, warned } = kept();

    const refused = await collectGarbage(sql, log, chosen).then(
      () => "collected",
      (e: Error) => [e instanceof LimitError, "code" in e ? e.code : "no code", e.message],
    );

    assert.deepEqual({ ts, rust: refused, warned }, {
      ts: [false],
      rust: [true, "walk.too_large", "the walk would hold over 4096 bytes"],
      warned: [],
    });
    assert.equal(GC_WALK_BYTES, 256 << 20);
    counted();
  });
});

describe("a gc whose marking fails writes nothing, as a gc did before the switch: no row deleted, none out of quarantine, the \"gc needed\" mark as it was, nothing logged, and the marking's error thrown as it is", () => {
  /** `handMade`'s repository, with in quarantine a reachable object and a dead one, and `bad`'s objects stored and a ref at the one it names. */
  async function failing_(bad?: (put: (type: ObjectType, data: Buffer) => Promise<string>) => Promise<string>) {
    const made = await handMade();
    const main = (await made.repo.refs()).get("refs/heads/main") ?? "";
    const mainTree = (await made.repo.readCommit(main))?.tree ?? "";

    await made.sql.execute("INSERT INTO quarantine (oid) VALUES (?)", mainTree);
    await stored(made.sql, "blob", Buffer.from("refused\n"));

    if (bad) await made.ref(await bad(made.put));

    return made;
  }

  /**
   * What a gc by `chosen`, through `wrap`, came to, and what it warned, of a store `make` makes:
   * with the "gc needed" mark set; without it; and without it and with quarantine empty, so that
   * needsGc says false before; or those of `stores`. All must come to the same.
   */
  async function refused(make: () => Promise<{ sql: Sql; repo: Repository }>, chosen: Mark, wrap: (sql: Sql) => Sql = (sql) => sql, stores: readonly ("marked" | "unmarked" | "nothing needed")[] = ["marked", "unmarked", "nothing needed"]) {
    const came: { came: boolean[] | string; warned: string[] }[] = [];

    for (const store of stores) {
      const made = await make();

      if (store !== "marked") await made.sql.execute("DELETE FROM meta WHERE k = 'gcNeeded'");

      if (store === "nothing needed") await made.sql.execute("DELETE FROM quarantine");

      assert.deepEqual(
        [(await made.sql.execute("SELECT 1 FROM meta WHERE k = 'gcNeeded'")).length, await made.repo.needsGc()],
        { marked: [1, true], unmarked: [0, true], "nothing needed": [0, false] }[store],
      );

      const { log, warned } = kept();

      came.push({ came: await outcome(made.sql, made.repo, [], () => collectGarbage(wrap(made.sql), log, chosen)), warned });
    }

    assert.deepEqual(came.slice(1), came.slice(1).map(() => came[0]), "the same whatever needsGc said");

    return came[0];
  }

  const said = (code: string) => ({ came: `refused: ${code}`, warned: [] });

  it("a tree cut short that a ref reaches, which neither marking can read", async () => {
    const cut = (put: (type: ObjectType, data: Buffer) => Promise<string>) => put("tree", Buffer.from("40000 d\0ab")).then((t) => put("commit", commitOf(`tree ${t}`)));

    assert.deepEqual(await refused(() => failing_(cut), tsMark), { came: "refused: Error: truncated tree entry", warned: [] });

    if (addon) assert.deepEqual(await refused(() => failing_(cut), rust()), said("walk.bad_tree"));
  });

  it("a database that fails as the walk reads it, as gc pages the objects, and as it pages the deltas", async () => {
    for (const bad of ["SELECT oid, type, size, length(z) AS stored, 0 AS q,", "SELECT oid AS k, oid, size, type FROM objects", "SELECT oid AS k, oid, size FROM deltas"]) {
      for (const chosen of addon ? [tsMark, rust()] : [tsMark]) {
        assert.deepEqual(await refused(() => failing_(), chosen, (sql) => failing(sql, bad)), { came: "refused: Error: disk I/O error", warned: [] }, bad);
      }
    }
  });

  describe("a database that fails on any of the marking's queries, on the first of its kind or a later one, under each marking: every walk closed", () => {
    // The refs', the objects', the deltas' and the quarantine's pages; a lookup; and the read of
    // a body too large to come with its lookup.
    const QUERIES = {
      refs: "SELECT name AS k, oid, 0 AS size FROM refs",
      objects: "SELECT oid AS k, oid, size, type FROM objects",
      deltas: "SELECT oid AS k, oid, size FROM deltas",
      quarantine: "SELECT oid AS k, oid, 0 AS size FROM quarantine",
      lookup: "SELECT oid, type, size, length(z) AS stored, 0 AS q,",
      body: "SELECT oid, type, size, hex(z) AS zh FROM objects",
    };

    /** `sql`, failing the `nth` statement that starts with `bad`, in a transaction or not. */
    function failingAt(sql: Sql, bad: string, nth: number): Sql {
      let met = 0;

      const wrap = (s: Sql): Sql => ({
        execute: <R extends Row>(q: string, ...p: SqlValue[]) => (q.startsWith(bad) && ++met === nth ? Promise.reject(new Error("disk I/O error")) : s.execute<R>(q, ...p)),
        transaction: (fn) => s.transaction((tx) => fn(wrap(tx))),
      });

      return wrap(sql);
    }

    /** `sql`, counting in `counts` the statements of each of QUERIES. */
    function spied(sql: Sql, counts: Record<string, number>): Sql {
      const wrap = (s: Sql): Sql => ({
        execute: <R extends Row>(q: string, ...p: SqlValue[]) => {
          for (const [name, prefix] of Object.entries(QUERIES)) if (q.startsWith(prefix)) counts[name] = (counts[name] ?? 0) + 1;

          return s.execute<R>(q, ...p);
        },
        transaction: (fn) => s.transaction((tx) => fn(wrap(tx))),
      });

      return wrap(sql);
    }

    /**
     * `failing_`'s repository and, beside it, more than a page of each kind: 2,001 refs more at
     * main, 2,001 files in quarantine, 2,001 deltas' rows; and a ref at a commit whose tree and
     * its directory are each too large to come with their lookup, two levels apart.
     */
    async function large(): Promise<Sql> {
      const made = await failing_();
      const main = (await made.repo.refs()).get("refs/heads/main") ?? "";
      const mainTree = (await made.repo.readCommit(main))?.tree ?? "";
      const files = (tag: string) => Array.from({ length: 2000 }, (_, i): [string, string, string] => ["100644", `${tag}${String(i).padStart(4, "0")}`, hashObject("blob", Buffer.from(`${tag}${i}`))]);
      const sub = await made.put("tree", treeOf(files("g")));
      const root = await made.put("tree", treeOf([...files("f"), ["40000", "sub", sub]]));

      await made.ref(await made.put("commit", commitOf(`tree ${root}`)));

      for (let i = 0; i < 2001; i++) {
        await made.sql.execute("INSERT INTO refs (name, oid) VALUES (?, ?)", `refs/tags/n${String(i).padStart(4, "0")}`, main);
        await stored(made.sql, "blob", Buffer.from(`quarantined ${i}\n`));
        await made.sql.execute("INSERT INTO deltas (oid, base, size, z) VALUES (?, ?, 1, ?)", hashObject("blob", Buffer.from(`delta ${i}`)), mainTree, deflateSync(Buffer.from("x")));
      }

      return made.sql;
    }

    let base: Sql;

    before(async () => {
      base = await large();
    });

    const fork = async () => {
      const sql = await forkSql(base);

      return { sql, repo: new Repository(sql) };
    };

    it("which a gc that does not fail makes at least twice each", async () => {
      const counts: Record<string, number> = {};
      const { sql } = await fork();

      await collectGarbage(spied(sql, counts), kept().log, tsMark);

      assert.deepEqual(Object.keys(QUERIES).filter((q) => (counts[q] ?? 0) < 2), []);
    });

    for (const [query, prefix] of Object.entries(QUERIES)) {
      for (const nth of [1, 2]) {
        it(`the ${nth === 1 ? "first" : "second"} of the ${query} queries`, { skip: needsAddon }, async () => {
          let open = 0;

          const counting: NewWalk = (limits, targets, scope) => {
            if (!addon) throw new Error("the addon is not built");

            const walk = walksOf(addon)(limits, targets, scope);

            open += 1;

            return { ...walk, close: () => (walk.close(), (open -= 1)) };
          };

          const rustSide = rustMark(counting, () => {});
          // A later page of the quarantine's is not there once quarantine is empty.
          const stores = query === "quarantine" && nth === 2 ? (["marked", "unmarked"] as const) : undefined;
          const came: (string | boolean[] | undefined)[] = [];

          for (const chosen of [tsMark, rustSide, bothMark(tsMark, rustSide, new Differences(() => {}))]) {
            came.push((await refused(fork, chosen, (sql) => failingAt(sql, prefix, nth), stores))?.came);
          }

          assert.deepEqual({ came, open }, { came: Array(3).fill("refused: Error: disk I/O error"), open: 0 });
        });
      }
    }
  });

  it("a marking that throws a value that is not an Error: the gc throws that value, as it is", async () => {
    const thrown = { not: "an Error" };
    const throwing: Mark = () => Promise.reject(thrown);
    const made = await failing_();
    const before = await dump(made.sql);

    await assert.rejects(collectGarbage(made.sql, kept().log, throwing), (e) => e === thrown);
    assert.deepEqual(await dump(made.sql), before);
  });

  it("a walk that answers a page with verdicts of another number or value, which are never read as dead", async () => {
    const fake =
      (marks: (stored: Uint8Array) => Uint8Array): NewWalk =>
      () => ({ tips: () => false, step: () => "done", answer: () => {}, reached: (ids) => new Uint8Array(ids.length / 40).fill(1), mark: marks, work: () => 0, close: () => {} });

    assert.deepEqual(await refused(() => failing_(), rustMark(fake(() => new Uint8Array(0)), () => {})), { came: "refused: Error: the walk gave 0 verdicts for 7 objects", warned: [] });
    assert.deepEqual(await refused(() => failing_(), rustMark(fake((s) => new Uint8Array(s.length / 41).fill(2)), () => {})), { came: "refused: Error: the walk gave a verdict of 2", warned: [] });
  });

  describe("a walk whose close throws: every marking is closed, and the first error stands", () => {
    /** A walk that throws `step`'s error as it steps, if given, and `marks`' as a page is marked, and whose close throws; `closed` counts its closes. */
    const throwing = (closed: string[], fails: { step?: string; marks?: string }): NewWalk => () => ({
      tips: () => false,
      step: () => {
        if (fails.step) throw new Error(fails.step);

        return "done";
      },
      answer: () => {},
      reached: (ids) => new Uint8Array(ids.length / 40).fill(1),
      mark: (stored) => {
        if (fails.marks) throw new Error(fails.marks);

        return new Uint8Array(stored.length / 41).fill(1);
      },
      work: () => 0,
      close: () => {
        closed.push("rust");
        throw new Error("close failed");
      },
    });

    /** `tsMark`, its closes counted in `closed`. */
    const watchedTs: (closed: string[]) => Mark = (closed) => async (d, roots) => {
      const m = await tsMark(d, roots);

      return { ...m, close: () => (closed.push("ts"), m.close()) };
    };

    for (const [name, fails, chosen, want] of [
      ["the Rust's walk failing as it steps", { step: "step failed" }, "rust", ["step failed", ["rust"]]],
      ["under both, the Rust's walk failing as it steps", { step: "step failed" }, "both", ["step failed", ["rust", "ts"]]],
      ["the Rust's walk failing as a page is marked", { marks: "mark failed" }, "rust", ["mark failed", ["rust"]]],
      ["under both, the Rust's walk failing as a page is marked", { marks: "mark failed" }, "both", ["mark failed", ["rust", "ts"]]],
      ["under both, the Rust's walk marking every page", {}, "both", ["close failed", ["rust", "ts"]]],
    ] as const) {
      it(name, async () => {
        const closed: string[] = [];
        const rustSide = rustMark(throwing(closed, fails), () => {});
        const marking = chosen === "rust" ? rustSide : bothMark(watchedTs(closed), rustSide, new Differences(() => {}));
        const came = await refused(() => failing_(), marking);

        // refused makes three stores, each a gc.
        assert.deepEqual([came?.came, closed], [`refused: Error: ${want[0]}`, [...want[1], ...want[1], ...want[1]]]);
      });
    }
  });

  describe("the Rust's", { skip: needsAddon }, () => {
    it("past its memory: a limit of no bytes, standing for GC_WALK_BYTES", async () => {
      assert.deepEqual(await refused(() => failing_(), rust(0)), said("walk.too_large"));
    });

    it("a tag it cannot read, a commit whose parent line is not hex, one with no tree line, a tree with an entry of no name, and a stored tree named only as a file", async () => {
      const cases: [string, (put: (type: ObjectType, data: Buffer) => Promise<string>) => Promise<string>][] = [
        ["walk.bad_tag", (put) => put("tag", Buffer.from("tag v\n\nm\n"))],
        ["walk.bad_commit", (put) => put("commit", commitOf(`tree ${"4b825dc642cb6eb9a060e54bf8d69288fbee4904"}`, `parent ${"z".repeat(40)}`))],
        ["walk.bad_commit", (put) => put("commit", Buffer.from(`author ${WHO}\n\nm\n`))],
        ["walk.bad_tree", (put) => put("tree", treeOf([["100644", "", "1".repeat(40)]])).then((t) => put("commit", commitOf(`tree ${t}`)))],
        ["walk.unfollowed", async (put) => put("tree", treeOf([["100644", "x", await put("tree", treeOf([]))]])).then((t) => put("commit", commitOf(`tree ${t}`)))],
      ];

      for (const [code, bad] of cases) assert.deepEqual(await refused(() => failing_(bad), rust()), said(code), code);
    });

    it("under both, a Rust that refuses where the TypeScript marks: the gc refuses, and the difference is counted", async () => {
      const own = new Differences(() => {});

      assert.deepEqual(await refused(() => failing_(), bothMark(tsMark, rust(0), own)), said("walk.too_large"));
      // One for each of refused's three gcs.
      assert.equal(own.count, 3);
    });

    it("refuses as the error the store makes: a limit a LimitError, a body the walk cannot read or a tree named as a file an InputError", async () => {
      const classes = [];

      for (const [chosen, bad] of [
        [rust(0), undefined],
        [rust(), (put: (type: ObjectType, data: Buffer) => Promise<string>) => put("tag", Buffer.from("tag v\n\nm\n"))],
        [rust(), async (put: (type: ObjectType, data: Buffer) => Promise<string>) => put("tree", treeOf([["100644", "x", await put("tree", treeOf([]))]])).then((t) => put("commit", commitOf(`tree ${t}`)))],
      ] as const) {
        const made = await failing_(bad);

        classes.push(await collectGarbage(made.sql, kept().log, chosen).then(() => "collected", (e: Error) => [e instanceof LimitError, e instanceof InputError]));
      }

      assert.deepEqual(classes, [[true, false], [false, true], [false, true]]);
    });
  });
});

describe("the Rust's marking's driver", { skip: needsAddon }, () => {
  it("answers a level's bodies in calls of at most RUN_BYTES of records, a body larger than that in a call of its own, and reads each object once", async () => {
    if (!addon) return;

    const { sql, put, ref } = await handMade();
    // Twelve trees of about 1 MiB and one of about 9 MiB, all of one level, each of entries of
    // 64 KiB names naming one file.
    const file = await put("blob", Buffer.from("f\n"));
    const named = (count: number, tag: string) => treeOf(Array.from({ length: count }, (_, i): [string, string, string] => ["100644", `${tag}${i}`.padEnd(64 << 10, "x"), file]));
    const dirs: [string, string, string][] = [];

    for (let i = 0; i < 12; i++) dirs.push(["40000", `d${String(i).padStart(2, "0")}`, await put("tree", named(16, `t${i}-`))]);

    dirs.push(["40000", "z", await put("tree", named(144, "big-"))]);
    await ref(await put("commit", commitOf(`tree ${await put("tree", treeOf(dirs))}`)));

    const calls: number[] = [];
    const lookups: string[][] = [];

    const watched: NewWalk = (limits, targets, scope) => {
      const walk = walksOf(addon)(limits, targets, scope);

      return { ...walk, answer: (answers) => (calls.push(answers.length), walk.answer(answers)) };
    };

    const spying: Sql = {
      execute: (query, ...params) => {
        if (query.startsWith("SELECT oid, type, size, length(z) AS stored, 0 AS q,")) lookups.push(params.slice(1).map(String));

        return sql.execute(query, ...params);
      },
      transaction: (fn) => sql.transaction(fn),
    };

    let work = 0;

    const { deleted } = await collectGarbage(spying, kept().log, rustMark(watched, (w) => {
      work += w;
    }));

    const RUN = 8 << 20;
    const big = calls.filter((n) => n > RUN);

    assert.equal(big.length, 1);
    assert.ok((big[0] ?? 0) > 9 << 20 && calls.every((n) => n <= RUN || n === big[0]), calls.join(" "));
    // The 1 MiB trees, two calls' worth, and the 9 MiB alone: no call holds the level at once.
    assert.ok(calls.filter((n) => n > 1 << 20).length >= 3, calls.join(" "));
    // Each id looked up once: the two refs' commits, their trees, the thirteen directories; no file.
    const looked = lookups.flat();

    assert.deepEqual([looked.length, new Set(looked).size], [17, 17]);
    // The deleted branch's commit, tree and file.
    assert.equal(deleted, 3);
    // Two tips; seventeen answers; the commits' two trees, main's tree's file and the odd tree's
    // thirteen directories, which name 16 * 12 + 144 files. Then a verdict for each of the 22
    // stored objects: main's three, the deleted branch's three, and the file, the thirteen
    // directories, the tree and the commit put here.
    assert.equal(work, 2 + 17 + 2 + 1 + 13 + 16 * 12 + 144 + 22);
  });
});
