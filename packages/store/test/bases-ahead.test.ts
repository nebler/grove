import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { BASES_AHEAD_BYTES } from "../src/limits.js";
import type { Repository } from "../src/repository.js";
import type { Git } from "./oracle.js";
import { Git as NewGit } from "./oracle.js";
import { clonedAsGitHas, newRepo } from "./repos.js";
import { memorySql, spied } from "./sqlite.js";

const MAIN = "refs/heads/main";

async function withGit(work: (git: Git) => Promise<void>) {
  const git = new NewGit();

  try {
    await work(git);
  } finally {
    git.remove();
  }
}

const body = (f: number, edit: string) => Array.from({ length: 120 }, (_, k) => `file ${f} line ${k} ${(f * 7919 + k * 104_729) % 1_000_003} ${k === 60 ? edit : ""}`).join("\n");

function editEvery(git: Git, files: number, edit: string): string {
  for (let f = 0; f < files; f++) git.write(`d${f % 5}/f${f}.txt`, body(f, edit));

  return git.commit(edit);
}

const landed = async (repo: Repository, pack: Buffer | AsyncIterable<Uint8Array>, from: string | null, to: string) => {
  assert.deepEqual((await repo.receive(pack, [{ name: MAIN, expect: from, to }])).results.map((r) => r.ok), [true]);
};

const thin = (git: Git, from: string, to: string) => git.pack([to, `^${from}`], "--thin", "--delta-base-offset");

async function* inPieces(pack: Buffer, bytes: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < pack.length; at += bytes) yield pack.subarray(at, at + bytes);
}

describe("the bases a push's deltas name", () => {
  it("are looked up together: a push that edits 100 files asks SQLite about as often as one that edits 10", () => withGit(async (git) => {
    const asked: number[] = [];

    for (const files of [10, 100]) {
      let n = 0;
      const repo = await newRepo(spied(memorySql(), () => void n++));
      const first = editEvery(git, files, `before ${files}`);

      await landed(repo, git.pack([first], "--delta-base-offset"), null, first);

      const second = editEvery(git, files, `after ${files}`);
      const pack = thin(git, first, second);

      n = 0;
      await landed(repo, pack, first, second);
      asked.push(n);
      await clonedAsGitHas(repo, git);
    }

    const [few = 0, many = 0] = asked;

    assert.ok(many <= few + 10, `${many} statements for 100 files, ${few} for 10`);
  }));

  it("are the same however the pack is cut into pieces", () => withGit(async (git) => {
    const first = editEvery(git, 40, "before");
    const second = editEvery(git, 40, "after");
    const pack = thin(git, first, second);

    for (const bytes of [1, 19, 20, 21, 333, 1024, pack.length]) {
      const repo = await newRepo();

      await landed(repo, git.pack([first], "--delta-base-offset"), null, first);
      await landed(repo, inPieces(pack, bytes), first, second);
      await clonedAsGitHas(repo, git);
    }
  }));

  it("are held within their bytes, one larger than all of them read alone", () => withGit(async (git) => {
    const repo = await newRepo();
    const bodies = Array.from({ length: 6 }, (_, f) => randomBytes(f === 2 ? BASES_AHEAD_BYTES + 1 : BASES_AHEAD_BYTES / 4));

    const write = (edit: string) => {
      for (const [f, b] of bodies.entries()) git.write(`big${f}.bin`, Buffer.concat([b, Buffer.from(edit)]));

      return git.commit(edit);
    };

    const first = write("before");

    await landed(repo, git.pack([first], "--delta-base-offset"), null, first);

    const second = write("after!");

    await landed(repo, thin(git, first, second), first, second);
    await clonedAsGitHas(repo, git);
  }));

  it("a base no object has is refused, and the push after it lands", () => withGit(async (git) => {
    const repo = await newRepo();
    const first = editEvery(git, 10, "before");
    const second = editEvery(git, 10, "between");
    const third = editEvery(git, 10, "after");

    await landed(repo, git.pack([first], "--delta-base-offset"), null, first);

    const missing = await repo.receive(thin(git, second, third), [{ name: MAIN, expect: first, to: third }]);

    assert.deepEqual(missing.results.map((r) => r.ok), [false]);
    await landed(repo, thin(git, first, third), first, third);
    await clonedAsGitHas(repo, git);
  }));
});
