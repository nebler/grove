import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { processDir } from "./process-dir.js";

test("a directory left by a process that has exited is removed when the next one is made, and others are kept", () => {
  const root = mkdtempSync(join(tmpdir(), "grove-process-dir-"));
  const gone = spawnSync("true").pid;

  try {
    mkdirSync(join(root, `run-${gone}-abc`));
    mkdirSync(join(root, `run-${process.ppid}-def`));
    mkdirSync(join(root, "run-unstamped"));
    mkdirSync(join(root, `other-${gone}-ghi`));

    const made = processDir("run-", root);

    assert.deepEqual(readdirSync(root).sort(), [`other-${gone}-ghi`, `run-${process.pid}-${made.slice(-6)}`, `run-${process.ppid}-def`, "run-unstamped"].sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
