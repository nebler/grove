// What a fetch sends, the TypeScript's choice (format/selection.ts) against the Rust's driver
// (format/selected.ts), on one database: for a clone with include-tag and for incremental fetches,
// thin and not, the two make the same statements with the same arguments in the same order, leave
// the same on every counter of the meter, and plan the same entries, which `both` sees only in
// part. The Rust's past its memory is a limit. The driver frees its selection and its plan on
// every path, and the store's pack stream frees the plan where it ends, fails or is returned,
// read or not. Skipped, saying so, until scripts/build-addon.sh has built the addon.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Db } from "../src/db.js";
import { LimitError } from "../src/errors.js";
import { tsSelected } from "../src/format/selection.js";
import { type Entry, type NewSelect, SELECT_BYTES, type Selected, rustSelected } from "../src/format/selected.js";
import { Differences, bothSelected, inForce, selectWork, selectsOf } from "../src/format/switch.js";
import type { Allowance } from "../src/meter.js";
import type { Repository } from "../src/repository.js";
import type { Row, Sql, SqlValue } from "../src/sql.js";
import { Git } from "./oracle.js";
import { dbOf, meterOf, newRepo, push, stored } from "./repos.js";
import { memorySql } from "./sqlite.js";

const addonBuilt = existsSync(new URL("../../../crates/format-napi/grove-format.node", import.meta.url));
const addon = addonBuilt ? await import("grove-format-napi") : undefined;
const needsAddon = addonBuilt ? false : "the addon is not built: run scripts/build-addon.sh";

/** `sql` as a fetch's Db, on a meter of a fetch's size (SQLite binds no infinity). */
const fetchDb = (sql: Sql) => dbOf(sql, meterOf({ bytes: 64 << 20, items: 100_000 }));

const leftOf = (d: Db): Allowance => ({ bytes: d.meter.left("bytes"), items: d.meter.left("items"), reach: d.meter.left("reach") });

/** `sql`, writing down each statement and its arguments. */
const recording = (sql: Sql, into: string[]): Sql => ({
  execute<R extends Row = Row>(query: string, ...params: SqlValue[]): Promise<R[]> {
    into.push(JSON.stringify([query, ...params.map(String)]));

    return sql.execute<R>(query, ...params);
  },
  transaction: (fn) => sql.transaction(fn),
});

/** What a choice came to: its statements, what the meter had left, its counts and its entries. */
async function chosen(sql: Sql, select: Selected, wants: string[], common: string[], opts: { includeTag: boolean; thin: boolean }) {
  const statements: string[] = [];
  const d = fetchDb(recording(sql, statements));
  const p = await select(d, wants, common, opts);
  const entries: Entry[] = [...p.parts()].flat();

  p.close();

  return { statements, left: leftOf(d), objects: p.objects, deltas: p.deltas, entries };
}

describe("the choice of what a fetch sends, the TypeScript's and the Rust's", { skip: needsAddon }, () => {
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
    it(`${what}: the same statements in the same order, the same left on the meter, the same entries`, async () => {
      if (!addon) return;

      const [wants, common, opts] = make();
      const ts = await chosen(sql, tsSelected, wants, common, opts);
      const rust = await chosen(sql, rustSelected(selectsOf(addon), () => {}), wants, common, opts);

      assert.deepEqual(rust, ts);
      // git stored the grown file's older copies as deltas of the newer: each pack but the empty one sends some.
      assert.deepEqual([ts.objects > 0, ts.deltas > 0], what.includes("client has") ? [false, false] : [true, true]);
    });
  }
});

describe("the Rust's choice past its memory", { skip: needsAddon }, () => {
  it("is refused as a limit, its code kept: a LimitError, which git-http answers with its ERR line", async () => {
    if (!addon) return;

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

describe("the driver frees its selection and its plan", { skip: needsAddon }, () => {
  it("on every path: read to the end, closed unread or part read, a commit it cannot read, a database error in the selection or in the bases, and a plan that cannot be made", async () => {
    if (!addon) return;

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

    /** A database that fails on the first statement `match` names. */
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

  it("through the store: the pack's stream frees the plan where it is read to its end, returned unread, or fails as it streams", { skip: inForce.mode === "rust" ? false : "the Rust's work is counted under rust alone" }, async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 5; i++) await repo.commit({ changes: { [`f${i}`]: String(i) }, message: String(i) });

    const main = (await repo.refs()).get("refs/heads/main") ?? "";

    /** Whether the plan was freed by what `use` does with the stream (its work is counted when it is). */
    const freed = async (use: (chunks: AsyncGenerator<Buffer>) => Promise<void>) => {
      const s = await repo.send([main], [], { ofs: true, thin: false });
      const before = selectWork();

      await use(s.chunks).catch(() => undefined);

      return selectWork() > before;
    };

    const read = await freed(async (chunks) => {
      for await (const c of chunks) void c;
    });

    const returned = await freed(async (chunks) => {
      await chunks.return(undefined);
    });

    const failed = await freed(async (chunks) => {
      await sql.execute("DELETE FROM objects WHERE type = 'blob'");

      for await (const c of chunks) void c;
    });

    assert.deepEqual({ read, returned, failed }, { read: true, returned: true, failed: true });
  });
});

describe("both's comparison of a selection past its bound", { skip: needsAddon }, () => {
  it("counts what it would keep, the entries too, before any id is copied out: one id past it, no TypeScript choice, one warning of its own code, no difference, and the Rust's answer", async () => {
    if (!addon) return;

    const sql = memorySql();
    const repo = await newRepo(sql);

    for (let i = 0; i < 5; i++) await repo.commit({ changes: { [`f${i}`]: String(i) }, message: String(i) });

    const main = (await repo.refs()).get("refs/heads/main") ?? "";
    const newSelect = selectsOf(addon);

    /** What `both` did with a bound of `keepIds`: the entries it answered, whether the TypeScript chose, the differences, the warnings, and the ids copied out of the selection. */
    const compared = async (keepIds: number) => {
      const warnings: string[] = [];
      const listen = (w: Error) => warnings.push("code" in w ? String(w.code) : w.name);
      let [tsRan, copied] = [false, 0];

      const ts: Selected = (...args) => {
        tsRan = true;

        return tsSelected(...args);
      };

      const copying: NewSelect = (...args) => {
        const walk = newSelect(...args);

        return { ...walk, selected: () => (copied += 1, walk.selected()), known: () => (copied += 1, walk.known()) };
      };

      const differences = new Differences(() => {});
      const both = bothSelected(ts, rustSelected(copying, () => {}, { keep: true, keepIds }), differences);

      process.on("warning", listen);

      try {
        const p = await both(fetchDb(sql), [main], [], { includeTag: false, thin: false });
        const entries = [...p.parts()].flat().length;

        p.close();
        await new Promise((resolve) => setImmediate(resolve));

        return { entries, tsRan, differences: differences.count, warnings, copied };
      } finally {
        process.off("warning", listen);
      }
    };

    // Five commits, each with a tree of its own and a new blob: 15 selected, none known, 15 entries.
    assert.deepEqual(
      [await compared(29), await compared(30)],
      [
        { entries: 15, tsRan: false, differences: 0, warnings: ["GROVE_FORMAT_UNCOMPARED"], copied: 0 },
        { entries: 15, tsRan: true, differences: 0, warnings: [], copied: 2 },
      ],
    );
  });
});

describe("a clone's rows of the parents index", { skip: needsAddon }, () => {
  it("are handed in pages of 4,096, the last marked, at a page's end and one past it", { timeout: 120_000 }, async () => {
    if (!addon) return;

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
