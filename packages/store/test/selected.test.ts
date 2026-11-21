// What a fetch sends and its plan (format/selected.ts): clones with include-tag and incremental
// fetches (thin and not), the choice past its memory, closing on every path, and parents-index
// paging.
import { SELECT_BYTES } from "../src/limits.js";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { addon, selectsOf } from "../src/format/addon.js";
import { type Entry, type NewSelect, type Selected, rustSelected } from "../src/format/selected.js";
import type { Repository } from "../src/repository.js";
import type { Row, Sql, SqlValue } from "../src/sql.js";
import { Git } from "./oracle.js";
import { dbOf, meterOf, newRepo, push, stored } from "./repos.js";
import { memorySql } from "./sqlite.js";

/** `sql` as a fetch's Db, on a meter of a fetch's size (SQLite binds no infinity). */
const fetchDb = (sql: Sql) => dbOf(sql, meterOf({ bytes: 64 << 20, items: 100_000 }));

async function chosen(sql: Sql, select: Selected, wants: string[], common: string[], opts: { includeTag: boolean; thin: boolean }) {
  const statements: string[] = [];

  const recording: Sql = {
    execute: (query, ...params) => {
      const width = query.match(/WHERE oid IN \(([?, ]+)\)/)?.[1]?.split(",").length;

      const operation = query.includes("AND type = ?") ? `lookup ${String(params.at(-1))}`
        : query.startsWith("WITH RECURSIVE") ? "expand parents"
        : query.includes("FROM refs") ? "list tags"
        : query.includes("FROM deltas") ? "lookup bases"
        : query.includes("hex(z) AS zh") ? "read bodies"
        : query.includes("FROM objects") ? "lookup objects" : query;

      statements.push(width === undefined ? operation : `${operation} ${width}`);

      return sql.execute(query, ...params);
    },
    transaction: (fn) => sql.transaction(fn),
  };

  const d = fetchDb(recording);
  const p = await select(d, wants, common, opts);
  const entries: Entry[] = [...p.parts()].flat();

  p.close();

  return { objects: p.objects, deltas: p.deltas, entries, statements, left: { bytes: d.meter.left("bytes"), items: d.meter.left("items"), reach: d.meter.left("reach") } };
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

  const incremental = [...Array<string>(10).fill("lookup objects 2"), ...Array<string>(12).fill("lookup objects 1"), "lookup objects 10"];
  const tags = ["list tags", "lookup tag 2", "lookup tag 1"];

  const cases = [
    { what: "a clone with include-tag", want: "main", have: [], includeTag: true, thin: false, objects: 94, deltas: 29, bytes: 67_098_364, items: 99_998,
      statements: ["expand parents", "lookup objects 30", "lookup objects 30", "lookup objects 1", ...tags, "lookup bases"] },
    { what: "a thin incremental fetch", want: "main", have: ["main~10"], includeTag: false, thin: true, objects: 30, deltas: 9, bytes: 67_102_970, items: 100_000,
      statements: [...incremental, "lookup bases"] },
    { what: "a non-thin incremental fetch with include-tag", want: "main", have: ["main~10"], includeTag: true, thin: false, objects: 32, deltas: 9, bytes: 67_102_758, items: 99_998,
      statements: [...incremental, ...tags, "lookup bases"] },
    { what: "a fetch of what the client has", want: "main~12", have: ["main~3"], includeTag: false, thin: true, objects: 0, deltas: 0, bytes: 67_105_805, items: 100_000,
      statements: Array<string>(9).fill("lookup objects 2") },
  ];

  const ids = (output: string): string[] => output.match(/^[0-9a-f]{40}(?= |$)/gm) ?? [];

  for (const { what, want, have, includeTag, thin, objects, deltas, bytes, items, statements } of cases) {
    it(`${what} plans the expected pack and charges the meter in SQL order`, async () => {
      const wants = [tip(want)];
      const common = have.map(tip);
      const got = await chosen(sql, rustSelected(selectsOf(addon), () => {}), wants, common, { includeTag, thin });
      const expected = ids(git.run("rev-list", "--objects", ...wants, "--not", ...common));

      // Both annotated tags peel to main~5, which these two include-tag requests send.
      if (includeTag) expected.push(tip("v1"), tip("v1-again"));

      assert.deepEqual(
        { objects: got.objects, deltas: got.deltas, left: got.left, statements: got.statements },
        { objects, deltas, left: { bytes, items, reach: Infinity }, statements },
      );
      assert.equal(got.entries.length, objects);
      assert.equal(got.entries.filter((e) => e.base !== undefined).length, deltas);
      assert.deepEqual(new Set(got.entries.map((e) => e.oid)), new Set(expected));

      const available = new Set(thin && common.length ? ids(git.run("rev-list", "--objects", ...common)) : []);

      for (const { oid, base } of got.entries) {
        if (base !== undefined) assert.ok(available.has(base), `${oid} needs base ${base} before it can be read`);

        available.add(oid);
      }
    });
  }
});

it("splits the first fetch plan into parts of at most 400 entries", async () => {
  const sql = memorySql();
  const repo = await newRepo(sql);

  const { commit } = await repo.commit({
    changes: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`f${i}`, String(i)])),
    message: "500 files",
  });

  const plan = await rustSelected(selectsOf(addon), () => {})(fetchDb(sql), [commit], [], { includeTag: false, thin: false });

  try {
    assert.deepEqual([...plan.parts()].map((part) => part.length), [400, 102]);
  } finally {
    plan.close();
  }
});

it("answers a tree that disappears after lookup as missing", async () => {
  const sql = memorySql();
  const repo = await newRepo(sql);
  const { commit } = await repo.commit({ changes: { a: "file" }, message: "one tree" });
  const tree = (await repo.readCommit(commit))?.tree;
  assert.ok(tree);

  const disappearing: Sql = {
    execute: async <R extends Row>(query: string, ...params: SqlValue[]): Promise<R[]> => {
      const rows = await sql.execute<R>(query, ...params);

      if (query.includes("CASE WHEN type <> 'blob'") && params.includes(tree)) {
        await sql.execute("DELETE FROM objects WHERE oid = ?", tree);

        return rows.map((row) => row.oid === tree ? { ...row, zh: null } : row);
      }

      return rows;
    },
    transaction: (fn) => sql.transaction(fn),
  };

  await assert.rejects(rustSelected(selectsOf(addon), () => {})(fetchDb(disappearing), [commit], [], { includeTag: false, thin: false }),
    { code: "walk.absent" });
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

it("preserves a limit refusal when making the plan consumes the selection", async () => {
  const sql = memorySql();
  const repo = await newRepo(sql);
  const changes: Record<string, string> = {};

  for (let directory = 0; directory < 200; directory++) {
    for (let file = 0; file < 20; file++) changes[`${"a/".repeat(directory + 1)}f${file}`] = String(directory * 20 + file);
  }

  const { commit } = await repo.commit({ changes, message: "a deep tree" });
  const select = rustSelected(selectsOf(addon), () => {}, { maxBytes: 310_000 });

  await assert.rejects(select(fetchDb(sql), [commit], [], { includeTag: false, thin: false }), Object.assign(new LimitError("the walk would hold over 310000 bytes"), { code: "walk.too_large" }));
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

    /** A database that refuses the statement named by `match`. */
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
