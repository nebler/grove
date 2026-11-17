// No step rewrites every object in one transaction: Rivet refuses a transaction of over 128 MiB of
// changed pages. Measured in rows changed per transaction (each changes at most a page of a table
// and one of its index), on a repository of 12,000 objects, so a step that touched them all at
// once would show.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { callBudget } from "../src/budget.js";
import { MOVE_ROWS } from "../src/connected.js";
import { Git } from "./oracle.js";
import { newRepo, push } from "./repos.js";
import { memorySql } from "./sqlite.js";

const FILES = 12_000;

/** main with one file, and `big` with FILES more. */
function bigBranch(): Git {
  const git = new Git();

  git.write("README.md", "hello\n");
  git.commit("first");

  const blobs = Array.from({ length: FILES }, (_, i) => `blob\nmark :${i + 1}\ndata ${String(i).length}\n${i}\n`).join("");
  const files = Array.from({ length: FILES }, (_, i) => `M 100644 :${i + 1} f${i}\n`).join("");

  git.bytes(Buffer.from(`${blobs}commit refs/heads/big\ncommitter t <t@t> 0 +0000\ndata 3\nbig\nfrom refs/heads/main\n${files}\n`), "fast-import", "--quiet");

  return git;
}

/** A repository whose transactions' row counts go to `rows` while `on.measuring` is set. */
async function measured() {
  const on = { measuring: false };
  const rows: number[] = [];
  const repo = await newRepo(memorySql({ committed: (n) => on.measuring && rows.push(n) }));

  const measure = async <T>(step: () => Promise<T>): Promise<{ max: number; total: number }> => {
    rows.length = 0;
    on.measuring = true;

    try {
      await step();
    } finally {
      on.measuring = false;
    }

    return { max: Math.max(...rows), total: rows.reduce((a, b) => a + b, 0) };
  };

  return { repo, measure };
}

describe("transactions stay small whatever the repository holds", () => {
  it(`a seal that drops a branch of ${FILES} files, and the gc of one: at most MOVE_ROWS rows a transaction`, async () => {
    const git = bigBranch();
    const fork = await measured();
    const third = await measured();

    try {
      await push(git, fork.repo, ["main", "big"]);

      const sealed = await fork.measure(() => fork.repo.seal({ readOnly: false, defaultBranchOnly: true }));

      await push(git, third.repo, ["main", "big"]);
      await third.repo.updateRefs([{ name: "refs/heads/big", expect: git.run("rev-parse", "big"), to: null }], callBudget(third.repo.limits));

      const gc = await third.measure(() => third.repo.gc());

      for (const [what, m] of Object.entries({ seal: sealed, gc })) {
        assert.ok(m.total > 3 * MOVE_ROWS, `${what} changed ${m.total} rows: enough to need batches`);
        assert.ok(m.max <= MOVE_ROWS + 10, `${what}: a transaction changed ${m.max} rows`);
      }

      assert.equal((await fork.repo.metrics()).objects, 3);
      assert.equal((await third.repo.metrics()).objects, 3);
    } finally {
      git.remove();
    }
  });
});
