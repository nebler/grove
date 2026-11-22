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
      "try: one writer landed <id>",
      "try: the other was refused, refs/heads/try had moved",
      "try: retried on the new tip, <id>; plan.md has 2 lines",
      "forked: copied the database file, copy-on-write where the file system can (on Rivet, the actor's fork)",
      "original: plan.md says \"Monday: read / Wednesday: rest\"; Original goes on < Plan the week < Start the notes",
      "fork: plan.md says \"Monday: write\"; Fork goes its own way < Plan the week < Start the notes",
      "",
    ].join("\n"),
  });
});
