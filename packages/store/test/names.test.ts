import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NAME_STRICTER as STRICTER, nameCases } from "./check-cases.js";
import { type Base, base, disagreements } from "./fsck-oracle.js";
import { Git } from "./oracle.js";
import { newRepo, push } from "./repos.js";

describe("names and special files a tree may hold, judged by git fsck --strict", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  it("agrees with git on every spelling of .git, .gitmodules and .gitattributes, and on what the last two say", async () => {
    assert.deepEqual(await disagreements(template, b, nameCases(b), STRICTER), []);
  });
});

const BAD_MODULES = '[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n';

const ALIASES: [string, Record<string, string>][] = [
  ["in one tree", { ".gitmodules": BAD_MODULES, ".gitattributes": BAD_MODULES }],
  [".gitmodules at the root, .gitattributes below", { ".gitmodules": BAD_MODULES, "sub/.gitattributes": BAD_MODULES }],
  [".gitattributes at the root, .gitmodules below", { ".gitattributes": BAD_MODULES, "sub/.gitmodules": BAD_MODULES }],
];

const gitAccepts = async (git: Git) => (await git.exitAsync(Buffer.alloc(0), "fsck", "--strict", "--no-dangling")).status === 0;

describe("a blob named .gitmodules in a new tree is checked as one, whatever else names it, judged by git fsck --strict", () => {
  for (const [what, files] of ALIASES) {
    it(`the same blob as .gitmodules and .gitattributes, ${what}: git refuses it, and so do a push and a commit`, async () => {
      const git = new Git();

      try {
        for (const [path, content] of Object.entries(files)) git.write(path, content);

        git.commit("aliases");
        assert.equal(await gitAccepts(git), false);

        const pushed = await push(git, await newRepo(), ["main"]);

        assert.match(pushed.results[0]?.ok === false ? pushed.results[0].reason : "landed", /disallowed submodule name/);
        await assert.rejects((await newRepo()).commit({ expect: "any", changes: files, message: "m" }), /disallowed submodule name/);
      } finally {
        git.remove();
      }
    });
  }

  it("a blob stored before as a plain file, then named .gitmodules: git refuses it, and so do a push and a commit", async () => {
    const git = new Git();
    const repo = await newRepo();
    const other = await newRepo();

    try {
      git.write("notes.txt", BAD_MODULES);
      git.commit("a plain file");
      assert.equal(await gitAccepts(git), true);
      assert.ok((await push(git, repo, ["main"])).results[0]?.ok);
      await other.commit({ expect: "any", changes: { "notes.txt": BAD_MODULES }, message: "a plain file" });

      git.write(".gitmodules", BAD_MODULES);
      git.commit("the same blob as .gitmodules");
      assert.equal(await gitAccepts(git), false);

      const main = git.run("rev-parse", "main");
      const { results } = await repo.receive(git.pack(["main", "^main~1"]), [{ name: "refs/heads/main", expect: git.run("rev-parse", "main~1"), to: main }]);

      assert.match(results[0]?.ok === false ? results[0].reason : "landed", /disallowed submodule name/);
      await assert.rejects(other.commit({ expect: "any", changes: { ".gitmodules": BAD_MODULES }, message: "m" }), /disallowed submodule name/);
    } finally {
      git.remove();
    }
  });

  it("a bad .gitmodules pushed without its blob, then with it: refused for the missing blob, then for what the blob says", async () => {
    const git = new Git();
    const repo = await newRepo();

    try {
      git.write(".gitmodules", BAD_MODULES);
      git.commit("bad modules");
      assert.equal(await gitAccepts(git), false);

      const [main, tree] = [git.run("rev-parse", "main"), git.run("rev-parse", "main^{tree}")];
      const move = [{ name: "refs/heads/main", expect: null, to: main }];
      const reason = (r: Awaited<ReturnType<typeof repo.receive>>) => (r.results[0]?.ok === false ? r.results[0].reason : "landed");
      const withoutBlob = git.bytes(Buffer.from(`${main}\n${tree}\n`), "pack-objects", "--stdout", "-q");

      assert.match(reason(await repo.receive(withoutBlob, move)), /missing blob/);
      assert.match(reason(await repo.receive(git.pack(["main"]), move)), /disallowed submodule name/);
    } finally {
      git.remove();
    }
  });
});
