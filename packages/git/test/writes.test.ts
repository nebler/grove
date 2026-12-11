import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Repository, type Sql } from "grove-store";
import { OBJECT_INSERT_ROWS, memorySql, newRepo, text } from "grove-store/testing";
import { clonesWhole } from "./served.js";

describe("writes", () => {
  it("a buffer its caller changes while the commit runs is never stored under another body's id: the commit is refused, nothing lands, and git clones the repository", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const before = await repo.commit({ expect: "any", changes: { "d/x": "old" }, message: "base" });
    const buffer = Buffer.from("before");
    const filling = Object.fromEntries(Array.from({ length: OBJECT_INSERT_ROWS }, (_, i) => [`d/n${i}`, `file ${i}`]));

    const changing = (s: Sql): Sql => ({
      execute: (q, ...p) => {
        if (q.startsWith("INSERT OR IGNORE INTO objects")) buffer.fill("x");

        return s.execute(q, ...p);
      },
      transaction: (fn) => s.transaction((tx) => fn(changing(tx))),
    });

    const metrics = await repo.metrics();

    await assert.rejects(new Repository(changing(sql)).commit({ expect: "any", changes: { f: buffer, "d/x": "new", ...filling }, message: "changed" }), /changed while it was committed/);
    assert.deepEqual([await repo.resolve("main"), await repo.metrics(), text(await repo.read("main", "d/x"))], [before.commit, metrics, "old"]);
    await clonesWhole(repo, before.commit);
  });
});
