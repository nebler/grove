// The addon's object and special-file checks on a handful of the cases in
// packages/store/test/check-cases.ts, each with git's verdict (`git fsck --strict`, as
// fsck.test.ts and names.test.ts ask it) written beside what the addon throws. Skipped, saying
// so, until scripts/build-addon.sh has built the addon.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import type { Kind } from "../index.js";

const built = existsSync(new URL("../grove-format.node", import.meta.url));
const addon = built ? await import("../index.js") : undefined;
const skip = built ? false : "the addon is not built: run scripts/build-addon.sh";

const raw = (s: string) => Buffer.from(s, "latin1");
const blobId = (data: Buffer) => createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

// The objects the cases name, as fsck-oracle.ts makes them: a blob "x\n", a tree holding it as
// `a`, a commit of that tree.
const blob = blobId(raw("x\n"));
const tree = (entries: [string, string, string][]) => Buffer.concat(entries.flatMap(([mode, name, id]) => [raw(`${mode} ${name}\0`), Buffer.from(id, "hex")]));
const baseTree = createHash("sha1").update(Buffer.concat([raw("tree 29\0"), tree([["100644", "a", blob]])])).digest("hex");
const who = "t <t@t> 0 +0000";
const commit = (head: string) => raw(`${head}\n\nm\n`);
const aCommit = commit(`tree ${baseTree}\nauthor ${who}\ncommitter ${who}`);
const aCommitId = createHash("sha1").update(raw(`commit ${aCommit.length}\0`)).update(aCommit).digest("hex");

/** What a check throws: its code and message, or null when it passes. */
function verdict(check: () => void): { code: unknown; message: string } | null {
  try {
    check();

    return null;
  } catch (e) {
    if (!(e instanceof Error)) throw e;

    return { code: "code" in e ? e.code : undefined, message: e.message };
  }
}

describe("the addon's object checks", { skip }, () => {
  // [case, kind, object, git's verdict, what the addon throws]
  const cases: [string, Kind, Buffer, "accepts" | "refuses", { code: string; message: string } | null][] = [
    ["a commit", "commit", aCommit, "accepts", null],
    ["no author", "commit", commit(`tree ${baseTree}\ncommitter ${who}`), "refuses", { code: "fsck.missing_author", message: "missing author line" }],
    ["a zero-padded date", "commit", commit(`tree ${baseTree}\nauthor t <t@t> 01 +0000\ncommitter ${who}`), "refuses", { code: "fsck.zero_padded_date", message: "zero-padded date" }],
    ["a tag without a tagger", "tag", raw(`object ${aCommitId}\ntype commit\ntag v1\n\nt\n`), "accepts", null],
    ["entries out of order", "tree", tree([["100644", "b", blob], ["100644", "a", blob]]), "refuses", { code: "fsck.not_sorted", message: "entries not sorted" }],
    ["an entry named .GIT", "tree", tree([["40000", ".GIT", baseTree]]), "refuses", { code: "fsck.dot_git", message: "an entry named .git" }],
    // grove is stricter: git only notes a mode it does not write, and reads it as 100644.
    ["mode 100645", "tree", tree([["100645", "a", blob]]), "accepts", { code: "fsck.bad_mode", message: "bad mode" }],
    ["a blob of anything", "blob", raw("\0\xff"), "accepts", null],
  ];

  for (const [what, kind, data, git, want] of cases) {
    test(`${what}: git ${git}`, () => {
      assert.deepEqual(verdict(() => addon?.checkObject(kind, data)), want);
    });
  }
});

describe("the addon's special files and names", { skip }, () => {
  test("names each .gitmodules and .gitattributes a tree holds, in any spelling git reads as one, and no link", () => {
    const listed = tree([["100644", ".GITMODULES", blob], ["100644", ".gitattributes", "2".repeat(40)], ["120000", ".gitmodules", "3".repeat(40)], ["100644", "gitmod~1", "4".repeat(40)]]);

    assert.deepEqual(addon?.specialFiles(listed), [
      { id: blob, kind: "gitmodules" },
      { id: "2".repeat(40), kind: "gitattributes" },
      { id: "4".repeat(40), kind: "gitmodules" },
    ]);
  });

  // [case, file, content, git's verdict, what the addon throws]
  const cases: [string, "gitmodules" | "gitattributes", string, "accepts" | "refuses", { code: string; message: string } | null][] = [
    ["a submodule", "gitmodules", '[submodule "lib"]\n\tpath = lib\n\turl = https://example.com/lib.git\n\tupdate = rebase\n', "accepts", null],
    ["a name with ..", "gitmodules", '[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n', "refuses", { code: "fsck.submodule_name", message: "disallowed submodule name" }],
    ["a url that is an option", "gitmodules", '[submodule "x"]\n\turl = --upload-pack=touch /tmp/pwned\n', "refuses", { code: "fsck.submodule_url", message: "disallowed submodule url" }],
    ["an update command", "gitmodules", '[submodule "x"]\n\tupdate = !rm -rf /\n', "refuses", { code: "fsck.submodule_update", message: "disallowed submodule update setting" }],
    ["a line of 2,048 bytes", "gitattributes", `*.c text\n${"a".repeat(2048)}\n`, "refuses", { code: "fsck.gitattributes_long_line", message: ".gitattributes has too long lines to parse" }],
  ];

  for (const [what, kind, content, git, want] of cases) {
    test(`.${kind}: ${what}: git ${git}`, () => {
      assert.deepEqual(verdict(() => addon?.checkSpecial(kind, Buffer.from(content))), want);
    });
  }

  test("reads .git as git does on NTFS and HFS+: .GIT, git~1 and .g‌it (a joiner inside) are .git, .gitx is not", () => {
    const names = [".git", ".GIT", "git~1", ".g‌it", ".gitx", "a.git"];

    assert.deepEqual(names.map((n) => addon?.isDotGit(Buffer.from(n, "utf8"))), [true, true, true, true, false, false]);
  });

  test("an unknown kind and an unknown special file are refused with the addon's codes", () => {
    // SAFETY: the types say what JavaScript may pass; these pass what they may not.
    assert.deepEqual(verdict(() => addon?.checkObject("blobx" as Kind, Buffer.alloc(0))), { code: "napi.bad_kind", message: "an object's type is blob, tree, commit or tag" });
    // SAFETY: as above.
    assert.deepEqual(verdict(() => addon?.checkSpecial("gitconfig" as "gitmodules", Buffer.alloc(0))), { code: "napi.bad_special", message: "a special file is gitmodules or gitattributes" });
  });
});

describe("bytes over a SharedArrayBuffer", { skip }, () => {
  test("are refused at every export that takes bytes, with napi.shared_buffer blamed on the host; the same bytes in an ArrayBuffer, or a Buffer, are read", () => {
    if (!addon) return;

    const { PackIngest } = addon;
    const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };

    const calls: [string, (b: Uint8Array) => void][] = [
      ["hashObject", (b) => void addon.hashObject("blob", b)],
      ["checkObject", (b) => addon.checkObject("blob", b)],
      ["specialFiles", (b) => void addon.specialFiles(b)],
      ["checkSpecial", (b) => addon.checkSpecial("gitattributes", b)],
      ["isDotGit", (b) => void addon.isDotGit(b)],
      ["new PackIngest", (b) => new PackIngest(limits, b).close()],
      ["giveBase", (b) => new PackIngest(limits, Buffer.alloc(0)).giveBase("blob", b)],
    ];

    const outcome = (call: () => void): string => {
      try {
        call();

        return "read";
      } catch (e) {
        if (!(e instanceof Error)) throw e;

        // giveBase on a reader that asked for nothing: the core's own refusal, past the bytes.
        if ("code" in e && e.code !== "napi.shared_buffer") return "read";

        return `${"code" in e ? String(e.code) : "no code"}, blamed on ${"blame" in e ? String(e.blame) : "nobody"}, ${"isLimit" in e && e.isLimit === false ? "not " : ""}a limit`;
      }
    };

    const shared = new Uint8Array(new SharedArrayBuffer(1));

    assert.deepEqual(
      calls.map(([what, call]) => [what, outcome(() => call(shared)), outcome(() => call(new Uint8Array(1))), outcome(() => call(Buffer.from([1])))]),
      calls.map(([what]) => [what, "napi.shared_buffer, blamed on host, not a limit", "read", "read"]),
    );
  });
});
