import assert from "node:assert/strict";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { CommitInput } from "../src/commit.js";
import { InputError } from "../src/errors.js";
import { ATTRIBUTES_NAMES, MODULES_NAMES } from "./check-cases.js";
import { Git } from "./oracle.js";
import { copiedIntoGit, newRepo } from "./repos.js";

const gitAccepts = async (git: Git) => (await git.exitAsync(Buffer.alloc(0), "fsck", "--strict", "--no-dangling")).status === 0;

function symlinkInGit(name: string): Git {
  const git = new Git();
  const blob = git.bytes(Buffer.from("README.md"), "hash-object", "-w", "--stdin").toString().trim();
  const entry = Buffer.concat([Buffer.from(`120000 ${name}\0`), Buffer.from(blob, "hex")]);
  const tree = git.bytes(entry, "hash-object", "-t", "tree", "--literally", "-w", "--stdin").toString().trim();

  git.run("update-ref", "refs/heads/main", git.run("commit-tree", tree, "-m", "m"));

  return git;
}

async function symlinkVerdicts(names: string[]): Promise<{ name: string; git: string; store: string }[]> {
  const verdicts = [];

  for (const name of names) {
    const git = symlinkInGit(name);

    try {
      const store = await (await newRepo()).commit({ expect: "any", changes: { [name]: { mode: "120000", content: "README.md" } }, message: "m" }).then(() => "accepted", (e: Error) => (e instanceof InputError ? "refused" : e.message));

      verdicts.push({ name, git: (await gitAccepts(git)) ? "accepted" : "refused", store });
    } finally {
      git.remove();
    }
  }

  return verdicts;
}

describe("a commit's file modes", () => {
  it("an executable and a symbolic link are checked out by git as such, beside a regular file", async () => {
    const repo = await newRepo();

    await repo.commit({ expect: "any", changes: { "run.sh": { mode: "100755", content: "#!/bin/sh\necho hi\n" }, "docs/link": { mode: "120000", content: "../run.sh" }, "plain.txt": "plain\n" }, message: "modes" });

    const git = await copiedIntoGit(repo);

    try {
      git.run("fsck", "--full", "--strict", "--no-dangling");
      git.run("checkout", "-q", "-f", "main");

      const at = (path: string) => join(git.dir, path);

      assert.deepEqual({
        tree: git.run("ls-tree", "-r", "--format=%(objectmode) %(path)", "main"),
        executable: (lstatSync(at("run.sh")).mode & 0o111) !== 0,
        plain: (lstatSync(at("plain.txt")).mode & 0o111) !== 0,
        link: lstatSync(at("docs/link")).isSymbolicLink(),
        target: readlinkSync(at("docs/link")),
        through: readFileSync(at("docs/link"), "utf8"),
      }, {
        tree: "120000 docs/link\n100644 plain.txt\n100755 run.sh",
        executable: true,
        plain: false,
        link: true,
        target: "../run.sh",
        through: "#!/bin/sh\necho hi\n",
      });
    } finally {
      git.remove();
    }
  });

  it("a change with no mode keeps an executable executable and makes a symbolic link a file; a change with one sets it", async () => {
    const repo = await newRepo();
    const modes = async () => Promise.all(["x", "l", "y"].map(async (p) => (await repo.stat("main", p))?.mode));

    await repo.commit({ expect: "any", changes: { x: { mode: "100755", content: "1" }, l: { mode: "120000", content: "x" }, y: "1" }, message: "set" });

    const set = await modes();

    await repo.commit({ expect: "any", changes: { x: "2", l: "now a file", y: { mode: "100755", content: "2" } }, message: "plain" });

    const plain = await modes();

    await repo.commit({ expect: "any", changes: { x: { mode: "100644", content: "3" } }, message: "cleared" });

    assert.deepEqual({ set, plain, cleared: await modes() }, {
      set: ["100755", "120000", "100644"],
      plain: ["100755", "100644", "100755"],
      cleared: ["100644", "100644", "100755"],
    });
  });

  it("a symbolic link named as git takes .gitmodules is refused where git fsck --strict refuses it, under every spelling, .gitmodules and GITMOD~1 among them", async () => {
    const verdicts = await symlinkVerdicts(MODULES_NAMES.filter((n) => !n.includes("\\")));
    const refused = verdicts.filter((v) => v.store === "refused").map((v) => v.name);

    assert.deepEqual({ disagreements: verdicts.filter((v) => v.git !== v.store), some: [".gitmodules", "GITMOD~4", "gi7eba~1"].every((n) => refused.includes(n)) }, { disagreements: [], some: true });
  });

  it("a symbolic link named as git takes .gitattributes is refused under every spelling git takes for it, where git fsck --strict only notes it, as the store's check refuses one pushed; gitatt~5, no short name of it, is a link like any other", async () => {
    const takenFor = ATTRIBUTES_NAMES.filter((n) => n !== "gitatt~5");

    assert.deepEqual(await symlinkVerdicts(ATTRIBUTES_NAMES), [...takenFor.map((name) => ({ name, git: "accepted", store: "refused" })), { name: "gitatt~5", git: "accepted", store: "accepted" }]);
  });

  it("refuses a mode that is not a file's, an executable's or a link's, and a mode with no content", async () => {
    const repo = await newRepo();
    const changes: unknown[] = [{ mode: "100664", content: "x" }, { mode: "040000", content: "x" }, { mode: "160000", content: "x" }, { mode: 0o100755, content: "x" }, { content: "x" }, { mode: "100644", content: null }, { mode: "100644" }];
    const outcomes = [];

    for (const change of changes) {
      // SAFETY: the test hands the store values a caller's JavaScript could, which the types would refuse.
      const input = { expect: "any", changes: { f: change }, message: "m" } as CommitInput;

      outcomes.push(await repo.commit(input).then(() => "landed", (e: Error) => (e instanceof InputError ? "InputError" : e.message)));
    }

    assert.deepEqual({ outcomes, main: await repo.resolve("main") }, { outcomes: changes.map(() => "InputError"), main: null });
  });
});
