// What a fetch sends and its plan (format/selected.ts): clones with include-tag and incremental
// fetches (thin and not), the choice past its memory, closing on every path, and parents-index
// paging.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { addon, selectsOf } from "../src/format/addon.js";
import { type Entry, type NewSelect, SELECT_BYTES, type Selected, rustSelected } from "../src/format/selected.js";
import type { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { dbOf, meterOf, newRepo, push, stored } from "./repos.js";
import { memorySql } from "./sqlite.js";

/** `sql` as a fetch's Db, on a meter of a fetch's size (SQLite binds no infinity). */
const fetchDb = (sql: Sql) => dbOf(sql, meterOf({ bytes: 64 << 20, items: 100_000 }));

async function chosen(sql: Sql, select: Selected, wants: string[], common: string[], opts: { includeTag: boolean; thin: boolean }) {
  const p = await select(fetchDb(sql), wants, common, opts);
  const entries: Entry[] = [...p.parts()].flat();

  p.close();

  return { objects: p.objects, deltas: p.deltas, entries };
}

describe("the choice of what a fetch sends", () => {
  let git: Git;
  let repo: Repository;
  let sql: Sql;
  const tip = (rev: string) => git.run("rev-parse", rev);

  before(async () => {
    git = new Git();

    // A file that grows each commit, which git stores as deltas, beside a directory kept.
    for (let i = 0; i < 30; i++) {
      git.write("big.txt", Array.from({ length: 200 + i }, (_, k) => `line ${k}\n`).join(""));
      git.write("dir/same.txt", "same\n");
      git.commit(`main ${i}`);
    }

    git.run("tag", "-a", "v1", "-m", "v1", "main~5");
    git.run("tag", "-a", "v1-again", "-m", "again", "v1");
    sql = memorySql();
    repo = await newRepo(sql);
    await push(git, repo, ["main", "refs/tags/v1", "refs/tags/v1-again"]);
  });

  after(() => git.remove());

  const cases: [string, () => [string[], string[], { includeTag: boolean; thin: boolean }]][] = [
    ["a clone with include-tag", () => [[tip("main")], [], { includeTag: true, thin: false }]],
    ["an incremental fetch, thin", () => [[tip("main")], [tip("main~10")], { includeTag: false, thin: true }]],
    ["an incremental fetch, not thin, with include-tag", () => [[tip("main")], [tip("main~10")], { includeTag: true, thin: false }]],
    ["a fetch of what the client has", () => [[tip("main~12")], [tip("main~3")], { includeTag: false, thin: true }]],
  ];

  for (const [what, make] of cases) {
    it(`${what}: plans the expected objects and deltas`, async () => {
      const [wants, common, opts] = make();
      const got = await chosen(sql, rustSelected(selectsOf(addon), () => {}), wants, common, opts);

      assert.equal(got.entries.length, got.objects);
      assert.equal(got.entries.filter((e) => e.base !== undefined).length, got.deltas);
      // git stored the grown file's older copies as deltas of the newer: each pack but the empty one sends some.
      assert.deepEqual([got.objects > 0, got.deltas > 0], what.includes("client has") ? [false, false] : [true, true]);
    });
  }
});

describe("the choice past its memory", () => {
  it("is refused as a limit, its code kept: a LimitError, which git-http answers with its ERR line", async () => {
    const sql = memorySql();
    const small = rustSelected(selectsOf(addon), () => {}, { maxBytes: 4096 });
    const big = await newRepo(sql);

    for (let i = 0; i < 100; i++) await big.commit({ changes: { [`f${i}`]: String(i) }, message: String(i) });

    const main = (await big.refs()).get("refs/heads/main") ?? "";

    const refused = await small(fetchDb(sql), [main], [], { includeTag: false, thin: false }).then(
      () => "chosen",
      (e: Error) => [e instanceof LimitError, "code" in e ? e.code : undefined],
    );

    assert.deepEqual(refused, [true, "walk.too_large"]);
    assert.equal(SELECT_BYTES, 256 << 20);
  });
});

describe("the driver frees its selection and its plan", () => {
  it("on every path: read to the end, closed unread or part read, a commit it cannot read, a database error in the selection or in the bases, and a plan that cannot be made", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 30; i++) await repo.commit({ changes: { [`f${i % 3}`]: String(i) }, message: String(i) });

    const main = (await repo.refs()).get("refs/heads/main") ?? "";
    const bad = await stored(sql, "commit", Buffer.from("not a commit\n"));

    await sql.execute("DELETE FROM quarantine");

    let open = 0;
    let failPlan = false;
    const newSelect = selectsOf(addon);

    const counting: NewSelect = (...args) => {
      const walk = newSelect(...args);

      open += 1;

      return {
        ...walk,
        close: () => {
          walk.close();
          open -= 1;
        },
        plan: (thin) => {
          if (failPlan) throw new Error("the plan could not be made");

          const plan = walk.plan(thin);

          // The plan takes the selection: one walk is open still, the plan.
          return {
            ...plan,
            close: () => {
              plan.close();
              open -= 1;
            },
          };
        },
      };
    };

    const failingAt = (match: string): Sql => ({
      execute: (query, ...params) => (query.includes(match) ? Promise.reject(new Error("the database failed")) : sql.execute(query, ...params)),
      transaction: (fn) => sql.transaction(fn),
    });

    const select = rustSelected(counting, () => {});
    const opts = { includeTag: false, thin: false };
    const outcome = (p: Promise<unknown>) => p.then((r) => r, (e: Error) => ("code" in e ? String(e.code) : e.message));

    const read = await select(fetchDb(sql), [main], [], opts);
    const parts = [...read.parts()].length;
    const unread = await select(fetchDb(sql), [main], [], opts);

    unread.close();

    const partRead = await select(fetchDb(sql), [main], [], opts);

    for (const part of partRead.parts()) if (part.length) break;

    partRead.close();
    partRead.close();

    const paths = {
      parts,
      refused: await outcome(select(fetchDb(sql), [bad], [], opts)),
      selection: await outcome(select(fetchDb(failingAt("WITH RECURSIVE")), [main], [], opts)),
      bases: await outcome(select(fetchDb(failingAt("FROM deltas")), [main], [], opts)),
      plan: await outcome(
        (async () => {
          failPlan = true;

          try {
            return await select(fetchDb(sql), [main], [], opts);
          } finally {
            failPlan = false;
          }
        })(),
      ),
    };

    assert.deepEqual(
      { paths, open },
      { paths: { parts: 1, refused: "walk.bad_commit", selection: "the database failed", bases: "the database failed", plan: "the plan could not be made" }, open: 0 },
    );
  });
});

describe("a clone's rows of the parents index", () => {
  it("are handed in pages of 4,096, the last marked, at a page's end and one past it", { timeout: 120_000 }, async () => {
    const git = new Git();

    try {
      const commits = Array.from({ length: 8193 }, (_, i) => `commit refs/heads/main\ncommitter t <t@t> ${i} +0000\ndata 0\n\n`).join("");

      git.bytes(Buffer.from(commits), "fast-import", "--quiet");

      const sql = memorySql();
      const repo = await newRepo(sql);

      await push(git, repo, ["main"]);

      const newSelect = selectsOf(addon);
      let pages: [number, boolean][] = [];

      const paging: NewSelect = (...args) => {
        const walk = newSelect(...args);

        return { ...walk, page: (ids, last) => (pages.push([ids.length / 40, last]), walk.page(ids, last)) };
      };

      const handed = async (want: string) => {
        pages = [];
        (await rustSelected(paging, () => {})(fetchDb(sql), [want], [], { includeTag: false, thin: false })).close();

        return pages;
      };

      assert.deepEqual(
        [await handed(git.run("rev-parse", "main")), await handed(git.run("rev-parse", "main~1"))],
        [
          [[4096, false], [4096, false], [1, true]],
          [[4096, false], [4096, true]],
        ],
      );
    } finally {
      git.remove();
    }
  });
});
