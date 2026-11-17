// Git as the oracle for tree entry names and what .gitmodules and .gitattributes say: each tree
// below is judged by `git fsck --strict` (git 2.50 checks the special files' contents as
// `receive.fsckObjects` does) and by grove's quarantine check, and the verdicts must agree.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { callBudget, pushBudget } from "../src/budget.js";
import { type Base, type Judged, base, disagreements, tree } from "./fsck-oracle.js";
import { Git } from "./oracle.js";
import { newRepo, push } from "./repos.js";

const utf8 = (s: string) => Buffer.from(s, "utf8");
const blobOid = (data: Buffer) => createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

// .gitmodules spellings: as symlinks, which git refuses (gitmodulesSymlink) only for the real aliases.
const MODULES_NAMES = [
  ".gitmodules", ".GITMODULES", ".gitmodules.", ".gitmodules . ", ".gitmodules::$DATA", ".gitmodules:x", "a\\.gitmodules",
  "gitmod~1", "GITMOD~4", "gitmod~5", "gi7eba~1", "gi7eba~9", "gi7eb~12", "gi7e~123", "gi~12345", "~1234567", "gi7e~123. .",
  "gi7eb~1x", "gi7e~0", "gitmod~1x", "gitmodules", ".gitmodulesx",
];

// .git spellings: as directories, which git refuses (hasDotgit) only for the real aliases.
const GIT_NAMES: (string | Buffer)[] = [
  "GIT~1", "git~1.", "git~2", ".git::$INDEX_ALLOCATION", ".git:x", ".git . .", "x\\.git", "x\\git~1", ".gitx", "a.git",
  utf8("﻿.git"), utf8(".gi‍t"), utf8(".g⁪it"), Buffer.from(".git\xff", "latin1"), Buffer.from(".gi\xc0\xaf", "latin1"),
];

// .gitattributes spellings: as directories, which git refuses (gitattributesBlob).
const ATTRIBUTES_NAMES = [".gitattributes", ".GitAttributes.", "gi7d29~1", "gitatt~2", "gi7d2~19", ".gitattributes::$DATA", "gitatt~5"];

const MODULES = [
  ['[submodule "lib"]\n\tpath = lib\n\turl = https://example.com/lib.git\n\tupdate = rebase\n', "a submodule"],
  ['[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n', "a name with .."],
  ['[submodule "a/../b"]\n\tpath = x\n', "a name with a .. component"],
  ['[submodule "a\\\\..\\\\b"]\n\tpath = x\n', "a name with a .. component between backslashes"],
  ['[submodule "a..b"]\n\tpath = x\n', "a name with .. inside a component"],
  ['[submodule "\\.\\."]\n\tpath = x\n', "a name of escaped dots"],
  ['[submodule ""]\n\tpath = x\n', "an empty name"],
  ['[submodule ".."]\n\tactive\n', "a name with .. on a key alone"],
  ['[submodule "x"]\n\turl = --upload-pack=touch /tmp/pwned\n', "a url that is an option"],
  ['[submodule "x"]\n\turl = "-x"\n', "a quoted url that is an option"],
  ['[submodule "x"]\n\tpath = -x\n', "a path that is an option"],
  ['[submodule "x"]\n\tupdate = !rm -rf /\n', "an update command"],
  ['[submodule "x"]\n\turl = ../lib.git\n', "a relative url"],
  ['[submodule "x"]\n\turl = ../:evil\n', "a relative url escaping to a scheme"],
  ['[submodule "x"]\n\turl = ./../..//x\n', "a relative url escaping to a host"],
  ['[submodule "x"]\n\turl = ../x%0aevil\n', "a relative url with an escaped newline"],
  ['[submodule "x"]\n\turl = git://example.com/x%0a\n', "a git:// url with an escaped newline"],
  ['[submodule "x"]\n\turl = https://exa mple.com/x\n', "a url with a space in the host"],
  ['[submodule "x"]\n\turl = https://example.com:99999/x\n', "a url with a port over 65535"],
  ['[submodule "x"]\n\turl = https://example.com:0/x\n', "a url with port 0"],
  ['[submodule "x"]\n\turl = https://example.com:443/x\n', "a url with https's own port"],
  ['[submodule "x"]\n\turl = https://example.com/%zz\n', "a url with a bad escape"],
  ['[submodule "x"]\n\turl = https://u%zz@example.com/x\n', "a url with a bad escape in its user"],
  ['[submodule "x"]\n\turl = https://example.com/../x\n', "a url going above its root"],
  ['[submodule "x"]\n\turl = https://example.com/a/%2e%2e/../x\n', "a url going above its root through escaped dots"],
  ['[submodule "x"]\n\turl = https://example.com/a/../x?q=%41#f\n', "a url with .. that stays under its root"],
  ['[submodule "x"]\n\turl = https://example.com/%0aevil\n', "an https url with an escaped newline"],
  ['[submodule "x"]\n\turl = "https://example.com/\\nevil"\n', "an https url with a newline"],
  ['[submodule "x"]\n\turl = http::example.com/x\n', "an http:: url without a scheme after it"],
  ['[submodule "x"]\n\turl = https://[::1]:8080/x\n', "an IPv6 url"],
  ['[submodule "x"]\n\turl = https:///x\n', "an https url without a host"],
  ['[submodule "x"]\n\turl = ssh://-oProxyCommand=x/y\n', "an ssh url (git leaves those to ssh's own check)"],
  ['[submodule "x"]\n\turl = https://example.com/x ; --upload-pack\n', "an option behind a comment"],
  ['[submodule.Foo]\n\tpath = -x\n', "an old-style section with a bad path"],
  ['[submodule "a"]\r\n\tpath = -x\r\n', "CRLF lines with a bad path"],
  ['﻿[submodule ".."]\n\tpath = x\n', "a BOM, then a bad name"],
  ['﻿[submodule "x"]\n\tpath = x\n\turl = https://example.com/x\n', "a BOM, then a good config"],
  ['[submodule]\n\turl = -x\n', "no subsection"],
  ['[submodule "a"]\n\tpath = "unterminated\n[submodule ".."]\n\turl = x\n', "a bad name after a line git can't parse"],
  ['[core]\n\teditor = -x\n', "another section"],
];

const ATTRIBUTES = [[`${"a".repeat(2047)}\n`, "a line of 2,047 bytes"], [`*.c text\n${"a".repeat(2048)}\n`, "a line of 2,048 bytes"], [`x\0${"a".repeat(3000)}`, "a long line after a NUL"]];

// git reads a blob's config through a `char`: where that is signed (x86, Apple's arm64) a BOM is
// a parse error (only noted) and git reads nothing more; where unsigned (Linux on arm64) the BOM
// is skipped and the rest read. grove refuses a BOM everywhere.
const STRICTER = new Set([".gitmodules: a BOM, then a bad name", ".gitmodules: a BOM, then a good config"]);

function cases(b: Base): [string, Judged][] {
  const entry = (mode: string, name: string | Buffer, oid: string): Judged => ({ type: "tree", data: tree([[mode, name, oid]]) });

  const file = (name: string, content: string): Judged => {
    const data = utf8(content);

    return { type: "tree", data: tree([["100644", name, blobOid(data)]]), blobs: [data] };
  };

  return [
    ...MODULES_NAMES.map((n): [string, Judged] => [`a symlink named ${n}`, entry("120000", n, b.blob)]),
    ...GIT_NAMES.map((n): [string, Judged] => [`a directory named ${JSON.stringify(n.toString("latin1"))}`, entry("40000", n, b.tree)]),
    ...ATTRIBUTES_NAMES.map((n): [string, Judged] => [`a directory named ${n}`, entry("40000", n, b.tree)]),
    ["a name of 4,096 bytes", entry("100644", "a".repeat(4096), b.blob)],
    ["a name of 4,097 bytes", entry("100644", "a".repeat(4097), b.blob)],
    ...MODULES.map(([content = "", what]): [string, Judged] => [`.gitmodules: ${what}`, file(".gitmodules", content)]),
    ["gi7eba~1 (.gitmodules on NTFS) with a name with ..", file("gi7eba~1", '[submodule ".."]\n\tpath = x\n')],
    ...ATTRIBUTES.map(([content = "", what]): [string, Judged] => [`.gitattributes: ${what}`, file(".gitattributes", content)]),
  ];
}

describe("names and special files a tree may hold, judged by git fsck --strict", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  it("agrees with git on every spelling of .git, .gitmodules and .gitattributes, and on what the last two say", async () => {
    assert.deepEqual(await disagreements(template, b, cases(b), STRICTER), []);
  });
});

// One blob can be both a .gitmodules and a .gitattributes; git checks it as each name it has.
const BAD_MODULES = '[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n';

const ALIASES: [string, Record<string, string>][] = [
  ["in one tree", { ".gitmodules": BAD_MODULES, ".gitattributes": BAD_MODULES }],
  [".gitmodules at the root, .gitattributes below", { ".gitmodules": BAD_MODULES, "sub/.gitattributes": BAD_MODULES }],
  [".gitattributes at the root, .gitmodules below", { ".gitattributes": BAD_MODULES, "sub/.gitmodules": BAD_MODULES }],
];

/** Git's verdict on everything `git` holds. */
const gitAccepts = (git: Git) => git.runAsync("fsck", "--strict", "--no-dangling").then(() => true, () => false);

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
        await assert.rejects((await newRepo()).commit({ changes: files, message: "m" }, callBudget(((await newRepo())).limits)), /disallowed submodule name/);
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
      await other.commit({ changes: { "notes.txt": BAD_MODULES }, message: "a plain file" }, callBudget(other.limits));

      git.write(".gitmodules", BAD_MODULES);
      git.commit("the same blob as .gitmodules");
      assert.equal(await gitAccepts(git), false);

      const main = git.run("rev-parse", "main");
      const { results } = await repo.receive(git.pack(["main", "^main~1"]), [{ name: "refs/heads/main", expect: git.run("rev-parse", "main~1"), to: main }], pushBudget(repo.limits));

      assert.match(results[0]?.ok === false ? results[0].reason : "landed", /disallowed submodule name/);
      await assert.rejects(other.commit({ changes: { ".gitmodules": BAD_MODULES }, message: "m" }, callBudget(other.limits)), /disallowed submodule name/);
    } finally {
      git.remove();
    }
  });
});
