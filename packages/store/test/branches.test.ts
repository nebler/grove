import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { ConflictError, InputError } from "../src/errors.js";
import type { Sql } from "../src/sql.js";
import { Repository } from "../src/repository.js";
import { newRepo } from "./repos.js";
import { gated, memorySql } from "./sqlite.js";

const kind = (p: Promise<unknown>) => p.then(() => "landed", (e: Error) => (e instanceof ConflictError ? `ConflictError: ${e.message}` : e instanceof InputError ? `InputError: ${e.message}` : e.message));

describe("branches by their short names", () => {
  it("lists branches by short name and leaves out tags, creates one at a commit and deletes one at its expected tip, each returning its ref change", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });

    await repo.updateRefs([{ name: "refs/tags/v1", expect: null, to: a }]);

    const created = await repo.createBranch("feature/x", a);
    const listed = await repo.branches();
    const deleted = await repo.deleteBranch("feature/x", a);

    assert.deepEqual({ created, listed, deleted, after: await repo.branches() }, {
      created: { name: "refs/heads/feature/x", from: null, to: a },
      listed: new Map([["feature/x", { ref: "refs/heads/feature/x", oid: a }], ["main", { ref: "refs/heads/main", oid: a }]]),
      deleted: { name: "refs/heads/feature/x", from: a, to: null },
      after: new Map([["main", { ref: "refs/heads/main", oid: a }]]),
    });
  });

  it("list each branch with its full ref, which resolve reads as that branch where its short name means something else: refs/nested, HEAD and a commit's id", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });
    const { commit: b } = await repo.commit({ expect: "any", changes: { f: "2" }, message: "2" });

    await repo.updateRefs(["refs/heads/refs/nested", "refs/heads/HEAD", `refs/heads/${b}`].map((name) => ({ name, expect: null, to: a })));

    const listed = await repo.branches();
    const resolved = await Promise.all([...listed.values()].map(async ({ ref }): Promise<[string, string | null]> => [ref, await repo.resolve(ref)]));

    assert.deepEqual({ listed, resolved: new Map(resolved) }, {
      listed: new Map([
        ["HEAD", { ref: "refs/heads/HEAD", oid: a }],
        [b, { ref: `refs/heads/${b}`, oid: a }],
        ["main", { ref: "refs/heads/main", oid: b }],
        ["refs/nested", { ref: "refs/heads/refs/nested", oid: a }],
      ]),
      resolved: new Map([["refs/heads/HEAD", a], [`refs/heads/${b}`, a], ["refs/heads/main", b], ["refs/heads/refs/nested", a]]),
    });
  });

  it("list the branches alone, so tags past the listing's 262,144 items do not refuse it", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });

    await sql.execute("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 262145) INSERT INTO refs (name, oid) SELECT 'refs/tags/t' || i, ? FROM n", a);

    assert.deepEqual(await repo.branches(), new Map([["main", { ref: "refs/heads/main", oid: a }]]));
  });

  it("move a branch back to an older commit at its expected tip, and a move whose expected tip moved is a conflict that names where it is and changes nothing", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });
    const { commit: b } = await repo.commit({ expect: "any", changes: { f: "2" }, message: "2" });

    const back = await repo.moveBranch("main", { expect: b, to: a });
    const stale = await kind(repo.moveBranch("main", { expect: b, to: b }));
    const missing = await kind(repo.moveBranch("absent", { expect: a, to: b }));

    assert.deepEqual({ back, stale, missing, after: await repo.branches() }, {
      back: { name: "refs/heads/main", from: b, to: a },
      stale: `ConflictError: refs/heads/main moved: expected ${b}, is ${a}`,
      missing: `ConflictError: refs/heads/absent moved: expected ${a}, is none`,
      after: new Map([["main", { ref: "refs/heads/main", oid: a }]]),
    });
  });

  it("are compare-and-set: a create where the branch is, or a delete whose expected tip moved, is a conflict that names where it is, and changes nothing", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });
    const { commit: b } = await repo.commit({ expect: "any", changes: { f: "2" }, message: "2" });

    assert.deepEqual([await kind(repo.createBranch("main", a)), await kind(repo.deleteBranch("main", a)), await kind(repo.deleteBranch("gone", a))], [
      `ConflictError: refs/heads/main moved: expected none, is ${b}`,
      `ConflictError: refs/heads/main moved: expected ${a}, is ${b}`,
      `ConflictError: refs/heads/gone moved: expected ${a}, is none`,
    ]);
    assert.deepEqual(await repo.branches(), new Map([["main", { ref: "refs/heads/main", oid: b }]]));
  });

  it("tell a conflict by the tip their own transaction saw: a create refused where main was is a conflict though main is deleted before the call returns", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });
    const paused = gated(sql, (_, params) => params[0] === "refs/");
    const racing = new Repository(paused.sql);
    const creating = kind(racing.createBranch("main", a));

    await Promise.race([paused.reached, creating]);
    await repo.deleteBranch("main", a);
    paused.release();

    assert.deepEqual({ created: await creating, branches: await repo.branches() }, { created: `ConflictError: refs/heads/main moved: expected none, is ${a}`, branches: new Map() });
  });

  it("refuse a name over 4,096 bytes, and one that refs/heads/ takes over, before any of it is converted to UTF-8, and change nothing", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });
    const [x, y, z] = ["x".repeat(1 << 20), "y".repeat(4090), `refs/heads/${"z".repeat(1 << 20)}`];
    const names: unknown[] = [x, `refs/heads/${x}`, y, `refs/heads/${y}`, z];
    const from = mock.method(Buffer, "from");
    const refused = [await kind(repo.createBranch(x, a)), await kind(repo.deleteBranch(y, a))];
    const { results } = await repo.updateRefs([{ name: z, expect: null, to: a }]);
    const converted = from.mock.calls.filter((c) => names.includes(c.arguments[0])).length;

    from.mock.restore();
    assert.deepEqual({ refused, moved: results.map((r) => (r.ok ? "moved" : r.reason)), converted, branches: await repo.branches() }, {
      refused: [`InputError: ${"x".repeat(100)}…: a ref is at most 4096 bytes`, `InputError: not a branch name: ${"y".repeat(100)}`],
      moved: ["invalid ref name"],
      converted: 0,
      branches: new Map([["main", { ref: "refs/heads/main", oid: a }]]),
    });
  });

  it("refuse what is no branch name, a target that is no commit, and a name that clashes with a branch as a directory, and change nothing", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });
    const tree = (await repo.readCommit(a))?.tree ?? "";

    assert.deepEqual([
      await kind(repo.createBranch("bad..name", a)),
      await kind(repo.createBranch("refs/tags/v1", a)),
      await kind(repo.createBranch("other", "main")),
      await kind(repo.createBranch("other", tree)),
      await kind(repo.createBranch("other", "f".repeat(40))),
      await kind(repo.createBranch("main/x", a)),
      await kind(repo.createBranch("refs/heads/full", a)),
    ], [
      "InputError: not a branch name: bad..name",
      "InputError: not a branch name: refs/tags/v1",
      "InputError: not an object id: main",
      `InputError: refs/heads/other: ${tree} is a tree, not a commit`,
      `InputError: refs/heads/other: missing commit ${"f".repeat(40)}`,
      "InputError: refs/heads/main/x: conflicts with refs/heads/main",
      "landed",
    ]);
    assert.deepEqual(await repo.branches(), new Map([["full", { ref: "refs/heads/full", oid: a }], ["main", { ref: "refs/heads/main", oid: a }]]));
  });

  it("rewind moves a branch back and keeps its old tip as a new branch, both in one transaction", async () => {
    const sql = memorySql();
    let transactions = 0;
    const counting: Sql = { execute: (q, ...p) => sql.execute(q, ...p), transaction: (fn) => ((transactions += 1), sql.transaction(fn)) };
    const repo = await newRepo(counting);
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });
    const { commit: b } = await repo.commit({ expect: "any", changes: { f: "2" }, message: "2" });

    transactions = 0;

    const rewound = await repo.rewind("main", { expect: b, to: a, keepAs: "before-rewind-1" });

    assert.deepEqual({ rewound, transactions, after: await repo.branches() }, {
      rewound: { kept: { name: "refs/heads/before-rewind-1", from: null, to: b }, moved: { name: "refs/heads/main", from: b, to: a } },
      transactions: 1,
      after: new Map([["before-rewind-1", { ref: "refs/heads/before-rewind-1", oid: b }], ["main", { ref: "refs/heads/main", oid: a }]]),
    });
  });

  it("a rewind refused for either branch changes neither: no kept branch without the move, no move without the kept branch", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });
    const { commit: b } = await repo.commit({ expect: "any", changes: { f: "2" }, message: "2" });
    const tree = (await repo.readCommit(a))?.tree ?? "";

    await repo.createBranch("taken", a);

    assert.deepEqual([
      await kind(repo.rewind("main", { expect: a, to: a, keepAs: "saved" })),
      await kind(repo.rewind("main", { expect: b, to: a, keepAs: "taken" })),
      await kind(repo.rewind("main", { expect: b, to: tree, keepAs: "saved" })),
      await kind(repo.rewind("main", { expect: b, to: a, keepAs: "main/saved" })),
      await kind(repo.rewind("main", { expect: b, to: a, keepAs: "refs/heads/main" })),
    ], [
      `ConflictError: refs/heads/main moved: expected ${a}, is ${b}`,
      `ConflictError: refs/heads/taken moved: expected none, is ${a}`,
      `InputError: refs/heads/main: ${tree} is a tree, not a commit`,
      "InputError: refs/heads/main/saved: conflicts with refs/heads/main",
      "InputError: refs/heads/main: the branch to keep the tip on is the branch that moves",
    ]);
    assert.deepEqual(await repo.branches(), new Map([["main", { ref: "refs/heads/main", oid: b }], ["taken", { ref: "refs/heads/taken", oid: a }]]));
  });
});
