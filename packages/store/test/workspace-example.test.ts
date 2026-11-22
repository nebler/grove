import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("the workspace example runs and prints its whole story", () => {
  const out = spawnSync(process.execPath, ["--disable-warning=DEP0205", "--disable-warning=ExperimentalWarning", "--import", "tsx", "examples/workspace/workspace.ts"], {
    cwd: new URL("../../..", import.meta.url), encoding: "utf8", timeout: 30_000,
  });

  assert.deepEqual({ status: out.status, stderr: out.stderr, stdout: out.stdout.replaceAll(/\b[0-9a-f]{7}\b/g, "<id>") }, {
    status: 0,
    stderr: "",
    stdout: [
      "committed <id>; notes/ holds ideas.md, todo.md",
      "notes/todo.md says: - read the paper",
      "log of main:",
      "  <id> Plan the week",
      "  <id> Start the notes",
      "what changed:",
      "  deleted notes/ideas.md",
      "  modified notes/todo.md",
      "  added plan.md",
      "try: 1 writer landed, 1 was refused because refs/heads/try had moved",
      "try: after the retry, plan.md has 2 lines and notes/todo.md has 3",
      "forked: VACUUM INTO wrote a consistent copy of the database (on Rivet, the actor's fork, which copies on write)",
      "original: plan.md says \"Monday: read / Wednesday: rest\"; Original goes on < Plan the week < Start the notes",
      "fork: plan.md says \"Monday: write\"; Fork goes its own way < Plan the week < Start the notes",
      "",
    ].join("\n"),
  });
});
