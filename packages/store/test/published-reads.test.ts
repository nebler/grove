import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NotFoundError } from "../src/errors.js";
import { type Commit, encodeCommit, encodeTree } from "../src/format/objects.js";
import { newRepo, stored } from "./repos.js";
import { memorySql, spied } from "./sqlite.js";

const WHO = "t <t@t> 0 +0000";

describe("reads by id and by log", () => {
  it("a loose blob, tree and commit still in quarantine are no blob, file, commit or log cursor to a read", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const blob = await stored(sql, "blob", Buffer.from("hidden\n"));
    const tree = await stored(sql, "tree", encodeTree([{ mode: "100644", name: Buffer.from("x"), oid: blob }]));
    const c: Commit = { tree, parents: [], author: WHO, committer: WHO, message: "hidden\n" };
    const commit = await stored(sql, "commit", encodeCommit(c));

    await repo.commit({ expect: "any", changes: { a: "a" }, message: "a" });

    assert.deepEqual(
      [await repo.readBlob(blob), await repo.readTree(tree), await repo.readCommit(commit), await repo.read(commit, "x")],
      [null, null, null, null],
    );
    await assert.rejects(repo.log("main", { after: commit }), NotFoundError);
  });

  it("a log on a database without the parents index reads one commit a statement after its first page, and finds what an indexed log finds", async () => {
    const sql = memorySql();
    let statements = 0;
    const repo = await newRepo(spied(sql, () => void statements++));

    for (let i = 0; i < 30; i++) await repo.commit({ expect: "any", changes: { f: String(i) }, message: String(i), time: { seconds: 1_700_000_000 + i } });

    const indexed = await repo.log("main", { limit: 20 });

    await sql.execute("DELETE FROM parents");
    statements = 0;

    const unindexed = await repo.log("main", { limit: 20 });

    assert.deepEqual({ statements, unindexed }, { statements: 22, unindexed: indexed });
  });
});
