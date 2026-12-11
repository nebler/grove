import { RUN_BYTES, WALK_BYTES } from "../src/limits.js";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Db } from "../src/db.js";
import { gateOf } from "../src/sql.js";
import { InputError, LimitError } from "../src/errors.js";
import { addon, walksOf } from "../src/format/addon.js";
import { encodeCommit, encodeTree } from "../src/format/objects.js";
import { type Reached, rustReached } from "../src/format/reached.js";
import type { Allowance } from "../src/meter.js";
import type { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { objectProblem } from "./fsck-oracle.js";
import { Git } from "./oracle.js";
import { dbOf, meterOf, newRepo, push, stored } from "./repos.js";
import { memorySql } from "./sqlite.js";

const WHO = "t <t@t> 0 +0000";

interface Walked {
  found: (string[] | string)[];
  left: Allowance;
  statements: string[];
  work: number;
}

const logging = (sql: Sql, log: string[]): Sql => ({
  execute: (query, ...params) => {
    if (query.includes("FROM refs")) log.push(`list refs ${params.join(" ")}`);
    else if (query.includes("AS quarantined, 0 AS rank")) log.push(`lookup ${JSON.parse(String(params.find((p) => String(p).startsWith("[")))).length}`);
    else if (query.startsWith("SELECT oid, type, size, hex(z)")) log.push(`read bodies ${JSON.parse(String(params[0])).length}`);
    else if (query.includes("pack_chunks")) log.push("read chunks");
    else if (query.startsWith("WITH RECURSIVE walk(oid)")) log.push(`look ahead of ${JSON.parse(String(params[0])).length} to ${params[1]}`);
    else if (query.includes("JOIN located l ON l.pack =")) log.push("read bases");
    else log.push(query);

    return sql.execute(query, ...params);
  },
  transaction: (fn) => sql.transaction(fn),
});

async function walks(sql: Sql, allowance: Partial<Allowance>, targets: string[][]): Promise<Walked> {
  const meter = meterOf(allowance);
  const statements: string[] = [];
  const d = dbOf(logging(sql, statements), meter);
  const found: (string[] | string)[] = [];
  let work = 0;

  const walk = rustReached(walksOf(addon), (w) => {
    work += w;
  });

  for (const t of targets) {
    try {
      found.push([...(await walk(d, t))].toSorted());
    } catch (e) {
      found.push(`throws ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { found, left: { bytes: meter.left("bytes"), items: meter.left("items"), reach: meter.left("reach") }, statements, work };
}

const sorted = (...ids: string[]) => ids.toSorted();

describe("the want/have walk", () => {
  let git: Git;
  let sql: Sql;
  let at: (rev: string) => string;
  let inner: string;
  let gone: string;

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
    const r = await walks(sql, {}, [wants]);

    assert.deepEqual(r.found, [sorted(...wants)]);
    assert.deepEqual(r.left, { bytes: Infinity, items: Infinity, reach: Infinity });
    assert.deepEqual(r.statements, ["list refs refs/ refs0 2000"]);
    assert.equal(r.work, 4);
  });

  it("an incremental fetch: a have below main, then main itself, on one meter", async () => {
    const r = await walks(sql, {}, [[at("main~10")], [at("main")]]);

    assert.deepEqual(r.left, { bytes: Infinity, items: Infinity, reach: Infinity });
    assert.deepEqual(r.statements.filter((s) => !s.startsWith("read")), [
      "list refs refs/ refs0 2000",
      "look ahead of 4 to 32",
      "lookup 32",
      "look ahead of 4 to 64",
      "lookup 34",
      "look ahead of 4 to 128",
      "lookup 2",
      "list refs refs/ refs0 2000",
    ]);
    assert.equal(r.statements.filter((s) => s === "read chunks").length, 1);

    assert.deepEqual(r.found, [[at("main~10")], [at("main")]]);
  });

  it("with no parents index a walk asks for the ancestors twice and then reads a level a query, and reaches the have all the same", async () => {
    const unindexed = memorySql();
    const repo = await newRepo(unindexed);
    const pushed = await push(git, repo, ["main"]);

    assert.ok(pushed.results.every((r) => r.ok));
    await unindexed.execute("DELETE FROM parents");

    const r = await walks(unindexed, {}, [[at("main~5")]]);

    assert.deepEqual(r.statements.filter((s) => !s.startsWith("read")), [
      "list refs refs/ refs0 2000",
      "look ahead of 1 to 32",
      "lookup 1",
      "look ahead of 1 to 64",
      ...Array.from({ length: 4 }, () => "lookup 1"),
    ]);
    assert.deepEqual(r.found, [[at("main~5")]]);
  });

  it("a have no ref reaches, on a reach budget of 4,000 bytes: each body read, ahead of the walk or asked by it, is charged once, so the store reads 3,952 bytes of commits and stops", async () => {
    const meter = meterOf({ reach: 4000 });
    const statements: string[] = [];
    const read: number[] = [];

    class Watched extends Db {
      override async *bodies(...items: Parameters<Db["bodies"]>) {
        for await (const o of super.bodies(...items)) {
          read.push(o.data.length);
          yield o;
        }
      }
    }

    const found = await rustReached(walksOf(addon), () => {})(new Watched(gateOf(logging(sql, statements)), meter), ["1".repeat(40)]);

    assert.deepEqual(
      { found: [...found], bodies: read.length, bodyBytes: read.reduce((n, size) => n + size, 0), charged: 4000 - meter.left("reach"), statements: statements.filter((s) => !s.startsWith("read")) },
      { found: [], bodies: 24, bodyBytes: 3952, charged: 3952, statements: ["list refs refs/ refs0 2000", "look ahead of 4 to 32", "lookup 32", "look ahead of 4 to 64", "lookup 42"] },
    );
  });

  it("a look ahead of 32 ids is charged 100 bytes for each id it names, and is not made on a meter with less than 3,200 bytes left", async () => {
    const meter = meterOf({ bytes: 5000 });
    const statements: string[] = [];
    const d = dbOf(logging(sql, statements), meter);
    const first = await d.nearestAncestors([at("main")], 32);
    const second = await d.nearestAncestors([at("main")], 32);

    assert.deepEqual(
      { first: first.length, second, left: meter.left("bytes"), statements },
      { first: 32, second: [], left: 1800, statements: ["look ahead of 1 to 32"] },
    );
  });

  it("haves the server lacks beside one it has: the walk goes through the whole history, and reaches the one", async () => {
    const lacks = "1".repeat(40);
    const r = await walks(sql, {}, [[lacks, at("main~30"), "2".repeat(40)]]);

    assert.deepEqual(r.found, [[at("main~30")]]);
  });

  it("a want no ref reaches, a deleted branch's commit: the whole history read, and not reached", async () => {
    const r = await walks(sql, {}, [[gone]]);

    assert.deepEqual(r.found, [[]]);
    assert.ok(r.work > 4 + 66, String(r.work));
    assert.deepEqual([r.statements.some((q) => q.startsWith("list refs")), r.statements.some((q) => q.startsWith("lookup"))], [true, true]);
  });

  it("a tag of a tag: the inner tag, which no ref names, and its commit, which no branch has", async () => {
    const r = await walks(sql, {}, [[inner], [at("outer^{commit}")]]);

    assert.deepEqual(r.found, [[inner], [at("outer^{commit}")]]);
  });

  it("the two walks of one fetch, a have then a want, on a budget the first nearly spends: the second runs out", async () => {
    const wide = 1 << 30;
    const cost = wide - (await walks(sql, { reach: wide }, [[at("main~50")]])).left.reach;
    const r = await walks(sql, { reach: cost + 50 }, [[at("main~50")], [at("main~58")]]);

    assert.deepEqual(r.found, [[at("main~50")], []]);
    assert.deepEqual(r.left, { bytes: Infinity, items: Infinity, reach: 50 });
  });
});

describe("the walk past its memory", () => {
  it("is refused as a limit, as the meter refuses a request, its code kept: a LimitError that git-http answers with its ERR line", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 300; i++) await repo.commit({ expect: "any", changes: { a: String(i) }, message: String(i) });

    const small = rustReached(walksOf(addon), () => {}, 4096);

    const refused = await small(dbOf(sql), ["1".repeat(40)]).then(
      () => "reached",
      (e: Error) => [e instanceof LimitError, "code" in e ? e.code : "no code", e.message],
    );

    assert.deepEqual(refused, [true, "walk.too_large", "the walk would hold over 4096 bytes"]);
    assert.equal(WALK_BYTES, 64 << 20);
  });
});

describe("the driver closes its walk", () => {
  it("on every path: an answer, a limit, a body the walk refuses, a database error in the middle, and the caller's meter throwing", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 300; i++) await repo.commit({ expect: "any", changes: { a: String(i) }, message: String(i) });

    const bad = memorySql();
    const badRepo = await newRepo(bad);

    await badRepo.commit({ expect: "any", changes: { a: "a" }, message: "a" });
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
      meter: await outcome(rustReached(counted, () => {})(dbOf(sql, meterOf({ bytes: 1000 })), target)),
    };

    assert.deepEqual({ paths, open }, { paths: { answered: [], limit: "walk.too_large", refused: "walk.bad_tag", database: "the database failed", meter: "the request inflates to over 0.00095367431640625 MiB" }, open: 0 });
  });
});

describe("the want/have walk over a level of 1,000 refs", () => {
  it("a budget that runs out in the middle of a level, in its second batch of 400", async () => {
    const sql = memorySql();
    await newRepo(sql);

    const tree = await stored(sql, "tree", encodeTree([]));
    const roots: string[] = [];

    for (let i = 0; i < 1000; i++) roots.push(await stored(sql, "commit", encodeCommit({ tree, parents: [], author: WHO, committer: WHO, message: `root ${i}\n` })));

    await sql.execute(`INSERT INTO refs (name, oid) VALUES ${roots.map((r, i) => `('refs/heads/r${String(i).padStart(4, "0")}', '${r}')`).join(",")}`);

    const r = await walks(sql, { reach: 52_445 }, [["1".repeat(40)]]);

    assert.deepEqual(r.found, [[]]);
    assert.deepEqual(r.left, { bytes: Infinity, items: Infinity, reach: 55 });
    assert.deepEqual(r.statements, [
      "list refs refs/ refs0 2000",
      "lookup 400", "read bodies 400",
      "lookup 400", "read bodies 100",
    ]);
  });
});

describe("a step of large commits", () => {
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

    assert.deepEqual(sizes.toSorted((a, b) => a - b).slice(-2), [7_341_047, 9_437_329]);
    assert.ok(sizes.every((n) => n <= RUN_BYTES || n === 9_437_329), String(sizes));
  });

  it("is answered as the bodies come: no more than 8 bodies are read between two answers, and all but the last answer come before the last body", async () => {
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

    class Watched extends Db {
      override async *bodies(...items: Parameters<Db["bodies"]>) {
        for await (const o of super.bodies(...items)) {
          events.push("body");
          yield o;
        }
      }
    }

    const watched = new Watched(gateOf(sql), meterOf());

    await recorded(watched, ["1".repeat(40)]);

    const runs = events.join(" ").split("answer").map((run) => run.trim().split(" ").filter((e) => e === "body").length);
    const lastBody = events.lastIndexOf("body");
    const answersBeforeIt = events.slice(0, lastBody).filter((e) => e === "answer").length;

    assert.ok(runs.every((n) => n <= 8), String(runs));
    assert.deepEqual({ bodies: events.filter((e) => e === "body").length, early: answersBeforeIt >= 4 }, { bodies: 26, early: true });
  });

  it("reaches a parent of the octopus merge and not an unknown id", async () => {
    const { sql, parents } = await octopus();
    const r = await walks(sql, {}, [["1".repeat(40)], [parents[3] ?? ""]]);

    assert.deepEqual(r.found, [[], [parents[3]]]);
  });
});

describe("unusual stored data in the want/have walk, judged by git", () => {
  async function withBad(type: "tag" | "commit", body: Buffer) {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit: first } = await repo.commit({ expect: "any", changes: { a: "a" }, message: "a" });

    await repo.commit({ expect: "any", changes: { a: "b" }, message: "b" });
    await repo.commit({ expect: "any", changes: { a: "c" }, message: "c" });

    const bad = await stored(sql, type, body);

    await sql.execute("INSERT INTO refs (name, oid) VALUES ('refs/tags/bad', ?)", bad);

    return { sql, repo, first, bad };
  }

  function gitsVerdict(type: "tag" | "commit", body: Buffer): string {
    const other = new Git();

    try {
      other.commit("a");

      const id = other.bytes(body, "hash-object", "-t", type, "--literally", "-w", "--stdin").toString().trim();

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

  async function fetched(repo: Repository, want: string): Promise<string> {
    try {
      await repo.send([want], [], { ofs: true, thin: false });

      return "a pack";
    } catch (e) {
      if (!(e instanceof InputError)) throw e;

      return `refused: ${"code" in e ? String(e.code) : "no code"}: ${e.message}`;
    }
  }

  const walkDirectly: Reached = rustReached(walksOf(addon), () => {});

  async function walkedDirectly(sql: Sql, want: string): Promise<string> {
    return walkDirectly(dbOf(sql), [want]).then(
      (r) => (r.has(want) ? "reached" : "not reached"),
      (e: Error) => `refused: ${"code" in e ? String(e.code) : e.message}`,
    );
  }

  const TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const commitOf = (...lines: string[]) => Buffer.from(`${lines.join("\n")}\nauthor ${WHO}\ncommitter ${WHO}\n\nm\n`);

  it("a ref at a tag without object and type lines, a want below another ref: git's rev-list refuses the repository, as grove does; the same for a tag of a bad type, a space after its type, or CR line ends", async () => {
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

      verdicts.push({ git: gitsVerdict("tag", other), push: objectProblem("tag", other) !== null, walk: await walkedDirectly(otherSql, f) });
    }

    assert.deepEqual(
      { git: gitsVerdict("tag", body), push: objectProblem("tag", body) !== null, grove: await fetched(repo, first) },
      { git: "fatal: bad object refs/tags/bad", push: true, grove: `refused: walk.bad_tag: tag ${bad}: no object and type lines` },
    );
    assert.deepEqual(verdicts, others.map(() => ({ git: "fatal: bad object refs/tags/bad", push: true, walk: "refused: walk.bad_tag" })));
  });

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

  it("a ref at a commit whose parent line is in uppercase, the want its parent, which no other ref reaches: git and grove reach it and send the pack; the same for a tag's object line", async () => {
    const upperCommit = (c: string) => commitOf(`tree ${TREE}`, `parent ${c.toUpperCase()}`);
    const upperTag = (c: string) => Buffer.from(`object ${c.toUpperCase()}\ntype commit\ntag v\ntagger ${WHO}\n\nm\n`);

    async function upper(type: "tag" | "commit", bodyOf: (commit: string) => Buffer) {
      const sql = memorySql();
      const repo = await newRepo(sql);
      const { commit } = await repo.commit({ expect: "any", changes: { a: "a" }, message: "a" });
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
        push: objectProblem("commit", upperCommit(commit)) !== null,
        grove: await fetched(repo, commit),
        tag: { git: gitLists("tag", upperTag), push: objectProblem("tag", upperTag(commit)) !== null, walk: await walkedDirectly(tagged.sql, tagged.commit) },
      },
      {
        git: ["the bad object", "the commit"],
        push: true,
        grove: "a pack",
        tag: { git: ["the commit"], push: true, walk: "reached" },
      },
    );
  });

  it("a ref at a commit whose parent line is not hex, a want below another ref: git's rev-list refuses the repository, as grove does; the same for a tree line not hex, a parent line with bytes after its id, or CR line ends", async () => {
    const body = commitOf(`tree ${TREE}`, `parent ${"z".repeat(40)}`);
    const { repo, first, bad } = await withBad("commit", body);
    const others = [commitOf(`tree ${"z".repeat(40)}`), commitOf(`tree ${TREE}`, `parent ${first}x`), Buffer.from(commitOf(`tree ${TREE}`).toString().replaceAll("\n", "\r\n"))];

    const verdicts = [];

    for (const other of others) {
      const { sql: otherSql, first: f } = await withBad("commit", other);

      verdicts.push({ git: gitsVerdict("commit", other), push: objectProblem("commit", other) !== null, walk: await walkedDirectly(otherSql, f) });
    }

    assert.deepEqual(
      { git: gitsVerdict("commit", body), push: objectProblem("commit", body) !== null, grove: await fetched(repo, first) },
      { git: "fatal: bad object refs/tags/bad", push: true, grove: `refused: walk.bad_commit: commit ${bad}: commit with a bad tree or parent line at 46` },
    );
    assert.deepEqual(verdicts, others.map(() => ({ git: "fatal: bad object refs/tags/bad", push: true, walk: "refused: walk.bad_commit" })));
  });
});
