import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CommitInput } from "../src/commit.js";
import { InputError } from "../src/errors.js";
import { Git } from "./oracle.js";
import { copiedIntoGit, newRepo } from "./repos.js";

const alice = { name: "Alice Author", email: "alice@example.com" };
const carol = { name: "Carol Committer", email: "carol@example.com" };

async function inGit(input: CommitInput, format: string): Promise<string> {
  const repo = await newRepo();

  await repo.commit(input);

  const git = await copiedIntoGit(repo);

  try {
    git.run("fsck", "--full", "--strict", "--no-dangling");

    return git.run("log", "-1", `--format=${format}`, "main");
  } finally {
    git.remove();
  }
}

async function fsckOfRaw(author: string, committer: string): Promise<string> {
  const git = new Git();

  try {
    const tree = git.run("mktree");
    const oid = git.bytes(Buffer.from(`tree ${tree}\nauthor ${author}\ncommitter ${committer}\n\nm\n`), "hash-object", "-t", "commit", "--literally", "-w", "--stdin").toString().trim();
    const { status } = await git.exitAsync(Buffer.alloc(0), "fsck", "--strict", oid);

    return status === 0 ? "accepted" : "refused";
  } finally {
    git.remove();
  }
}

describe("a commit's author, committer and time", () => {
  it("are what the caller set, as git log reads them, with git fsck --strict content", async () => {
    const shown = await inGit({ expect: "any", changes: { a: "a\n" }, message: "m", author: alice, committer: carol, time: { seconds: 1_700_000_000, offset: 330 } }, "%an|%ae|%ad|%cn|%ce|%cd");

    assert.equal(shown, "Alice Author|alice@example.com|Wed Nov 15 03:43:20 2023 +0530|Carol Committer|carol@example.com|Wed Nov 15 03:43:20 2023 +0530");
  });

  it("a negative offset is west of UTC, and a committer left out is the author", async () => {
    assert.equal(await inGit({ expect: "any", changes: { a: "a\n" }, message: "m", author: alice, time: { seconds: 86_400, offset: -480 } }, "%an|%ad|%cn|%cd"), "Alice Author|Thu Jan 1 16:00:00 1970 -0800|Alice Author|Thu Jan 1 16:00:00 1970 -0800");
  });

  it("make the commit git fast-import makes from the same tree, idents and time, so two stores given the same input make the same id", async () => {
    const input = { expect: "any", changes: { "notes.md": "same\n" }, message: "same\n", author: alice, committer: carol, time: { seconds: 1_234_567_890, offset: -150 } };
    const [one, two] = [await newRepo(), await newRepo()];
    const git = new Git();

    try {
      git.bytes(Buffer.from(`blob\nmark :1\ndata 5\nsame\ncommit refs/heads/main\nauthor Alice Author <alice@example.com> 1234567890 -0230\ncommitter Carol Committer <carol@example.com> 1234567890 -0230\ndata 5\nsame\nM 100644 :1 notes.md\n\n`), "fast-import", "--quiet");

      assert.deepEqual([(await one.commit(input)).commit, (await two.commit(input)).commit], [git.run("rev-parse", "main"), git.run("rev-parse", "main")]);
    } finally {
      git.remove();
    }
  });

  it("at the edges git fsck --strict accepts are accepted: second 0 and 2^53 - 1, offsets of -99:59 and +99:59", async () => {
    const shown = [];

    for (const time of [{ seconds: 0, offset: 5999 }, { seconds: Number.MAX_SAFE_INTEGER, offset: -5999 }]) {
      shown.push(await inGit({ expect: "any", changes: { a: "a\n" }, message: "m", time }, "%at %ai|%ct %ci"));
    }

    assert.deepEqual(shown, ["0 1970-01-05 03:59:00 +9959|0 1970-01-05 03:59:00 +9959", "9007199254740991 285428751-11-08 03:37:31 -9959|9007199254740991 285428751-11-08 03:37:31 -9959"]);
  });

  it("are refused where git fsck --strict refuses what they would write", async () => {
    const repo = await newRepo();
    const ident = (who: { name: string; email: string }, seconds: string, zone: string) => `${who.name} <${who.email}> ${seconds} ${zone}`;

    const refused = [
      { git: ident(alice, "-1", "+0000"), input: { time: { seconds: -1 } } },
      { git: ident(alice, "0", "+10000"), input: { time: { seconds: 0, offset: 6000 } } },
      { git: ident(alice, "0", "-10000"), input: { time: { seconds: 0, offset: -6000 } } },
      { git: ident({ name: "a>b", email: "e" }, "0", "+0000"), input: { committer: { name: "a>b", email: "e" } } },
      { git: ident({ name: "a", email: "e<f" }, "0", "+0000"), input: { committer: { name: "a", email: "e<f" } } },
      { git: ident({ name: "a\nb", email: "e" }, "0", "+0000"), input: { committer: { name: "a\nb", email: "e" } } },
    ];

    const verdicts = [];

    for (const r of refused) {
      const store = await repo.commit({ expect: "any", changes: { a: "a\n" }, message: "m", ...r.input }).then(() => "accepted", (e: Error) => (e instanceof InputError ? "refused" : String(e)));

      verdicts.push([await fsckOfRaw(ident(alice, "0", "+0000"), r.git), store]);
    }

    assert.deepEqual(verdicts, refused.map(() => ["refused", "refused"]));
  });

  it("refuses a time that is not a whole number of seconds and minutes, or not a number", async () => {
    const repo = await newRepo();
    const times: unknown[] = [{ seconds: 1.5 }, { seconds: 0, offset: 0.5 }, { seconds: Number.MAX_SAFE_INTEGER + 1 }, { seconds: Number.NaN }, { seconds: "0" }, { seconds: 0, offset: "+0000" }, 0, null];
    const outcomes = [];

    for (const time of times) {
      // SAFETY: the test hands the store values a caller's JavaScript could, which the types would refuse.
      outcomes.push(await repo.commit({ expect: "any", changes: { a: "a\n" }, message: "m", time } as CommitInput).then(() => "landed", (e: Error) => (e instanceof InputError ? "InputError" : String(e))));
    }

    assert.deepEqual(outcomes, times.map(() => "InputError"));
  });
});
