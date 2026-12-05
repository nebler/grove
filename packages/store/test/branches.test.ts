import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConflictError, InputError } from "../src/errors.js";
import { newRepo } from "./repos.js";

const kind = (p: Promise<unknown>) => p.then(() => "landed", (e: Error) => (e instanceof ConflictError ? `ConflictError: ${e.message}` : e instanceof InputError ? `InputError: ${e.message}` : e.message));

describe("branches by their short names", () => {
  it("lists branches by short name and leaves out tags, creates one at a commit and deletes one at its expected tip, each returning its ref change", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ changes: { f: "1" }, message: "1" });

    await repo.updateRefs([{ name: "refs/tags/v1", expect: null, to: a }]);

    const created = await repo.createBranch("feature/x", a);
    const listed = await repo.branches();
    const deleted = await repo.deleteBranch("feature/x", a);

    assert.deepEqual({ created, listed, deleted, after: await repo.branches() }, {
      created: { name: "refs/heads/feature/x", from: null, to: a },
      listed: new Map([["feature/x", a], ["main", a]]),
      deleted: { name: "refs/heads/feature/x", from: a, to: null },
      after: new Map([["main", a]]),
    });
  });

  it("are compare-and-set: a create where the branch is, or a delete whose expected tip moved, is a conflict that names where it is, and changes nothing", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ changes: { f: "1" }, message: "1" });
    const { commit: b } = await repo.commit({ changes: { f: "2" }, message: "2" });

    assert.deepEqual([await kind(repo.createBranch("main", a)), await kind(repo.deleteBranch("main", a)), await kind(repo.deleteBranch("gone", a))], [
      `ConflictError: refs/heads/main moved: expected none, is ${b}`,
      `ConflictError: refs/heads/main moved: expected ${a}, is ${b}`,
      `ConflictError: refs/heads/gone moved: expected ${a}, is none`,
    ]);
    assert.deepEqual(await repo.branches(), new Map([["main", b]]));
  });

  it("refuse what is no branch name, a target that is no commit, and a name that clashes with a branch as a directory, and change nothing", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ changes: { f: "1" }, message: "1" });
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
    assert.deepEqual(await repo.branches(), new Map([["full", a], ["main", a]]));
  });
});
