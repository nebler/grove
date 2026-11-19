// The cases git judges in fsck.test.ts and names.test.ts: commits, tags and trees, well formed
// and not, and tree entry names and special files. Shared with scripts/check-vectors.ts, which
// writes the TypeScript's verdict on each for the Rust crate's test.
import { createHash } from "node:crypto";
import type { ObjectType } from "../src/format/objects.js";
import { type Base, type Judged, raw, tree } from "./fsck-oracle.js";

export type Case = [string, ObjectType, (b: Base) => Buffer];

// Git only notes these (fsck's badFilemode is info level) and reads the mode as 100644.
export const OBJECT_STRICTER = new Set(["mode 100645"]);

const who = "t <t@t> 0 +0000";
const commit = (head: string, body = "\nm\n") => raw(`${head}\n${body}`);

export const OBJECT_CASES: Case[] = [
  ["a commit", "commit", (b) => commit(`tree ${b.tree}\nauthor ${who}\ncommitter ${who}`)],
  ["a merge with extra headers", "commit", (b) => commit(`tree ${b.tree}\nparent ${b.commit}\nparent ${b.commit}\nauthor ${who}\ncommitter ${who}\nencoding latin1\ngpgsig x\n y`)],
  ["a commit that is only its header", "commit", (b) => raw(`tree ${b.tree}\nauthor ${who}\ncommitter ${who}\n`)],
  ["two tree lines", "commit", (b) => commit(`tree ${b.tree}\ntree ${b.tree}\nauthor ${who}\ncommitter ${who}`)],
  ["a parent before the tree", "commit", (b) => commit(`parent ${b.commit}\ntree ${b.tree}\nauthor ${who}\ncommitter ${who}`)],
  ["a short tree id", "commit", (b) => commit(`tree ${b.tree.slice(1)}\nauthor ${who}\ncommitter ${who}`)],
  ["no author", "commit", (b) => commit(`tree ${b.tree}\ncommitter ${who}`)],
  ["two authors", "commit", (b) => commit(`tree ${b.tree}\nauthor ${who}\nauthor ${who}\ncommitter ${who}`)],
  ["no committer", "commit", (b) => commit(`tree ${b.tree}\nauthor ${who}`)],
  ["a parent after the author", "commit", (b) => commit(`tree ${b.tree}\nauthor ${who}\nparent ${b.commit}\ncommitter ${who}`)],
  ["an author without an email", "commit", (b) => commit(`tree ${b.tree}\nauthor t 0 +0000\ncommitter ${who}`)],
  ["an author without a space before the email", "commit", (b) => commit(`tree ${b.tree}\nauthor t<t@t> 0 +0000\ncommitter ${who}`)],
  ["a > in the author's name", "commit", (b) => commit(`tree ${b.tree}\nauthor t> <t@t> 0 +0000\ncommitter ${who}`)],
  ["a zero-padded date", "commit", (b) => commit(`tree ${b.tree}\nauthor t <t@t> 01 +0000\ncommitter ${who}`)],
  ["a short time zone", "commit", (b) => commit(`tree ${b.tree}\nauthor t <t@t> 0 +00\ncommitter ${who}`)],
  ["a date past 2^63", "commit", (b) => commit(`tree ${b.tree}\nauthor t <t@t> 99999999999999999999 +0000\ncommitter ${who}`)],
  ["a NUL in the message", "commit", (b) => commit(`tree ${b.tree}\nauthor ${who}\ncommitter ${who}`, "\nm\0m\n")],
  ["an unterminated header", "commit", (b) => raw(`tree ${b.tree}\nauthor ${who}\ncommitter ${who}`)],
  ["a tree id that is a blob", "commit", (b) => commit(`tree ${b.blob}\nauthor ${who}\ncommitter ${who}`)],

  ["a tag", "tag", (b) => raw(`object ${b.commit}\ntype commit\ntag v1\ntagger ${who}\n\nt\n`)],
  ["a tag without a tagger", "tag", (b) => raw(`object ${b.commit}\ntype commit\ntag v1\n\nt\n`)],
  ["a tag without a type", "tag", (b) => raw(`object ${b.commit}\ntag v1\n\nt\n`)],
  ["a tag of type nonsense", "tag", (b) => raw(`object ${b.commit}\ntype nonsense\ntag v1\n\nt\n`)],
  ["a tag without an object", "tag", () => raw("type commit\ntag v1\n\nt\n")],
  ["a tag without a name", "tag", (b) => raw(`object ${b.commit}\ntype commit\n\nt\n`)],
  ["a tag with a bad tagger", "tag", (b) => raw(`object ${b.commit}\ntype commit\ntag v1\ntagger t 0 +0000\n\nt\n`)],
  ["a tag whose type isn't its object's", "tag", (b) => raw(`object ${b.commit}\ntype tree\ntag v1\n\nt\n`)],

  ["a tree", "tree", (b) => tree([["100644", "a", b.blob], ["100755", "b", b.blob], ["120000", "c", b.blob], ["40000", "d", b.tree], ["160000", "e", b.commit]])],
  ["an empty tree", "tree", () => Buffer.alloc(0)],
  ["entries out of order", "tree", (b) => tree([["100644", "b", b.blob], ["100644", "a", b.blob]])],
  ["a name twice", "tree", (b) => tree([["100644", "a", b.blob], ["100644", "a", b.blob]])],
  ["a file and a directory of one name", "tree", (b) => tree([["100644", "a", b.blob], ["40000", "a", b.tree]])],
  ["a name twice, apart", "tree", (b) => tree([["100644", "a", b.blob], ["100644", "a-b", b.blob], ["40000", "a", b.tree]])],
  ["mode 100664", "tree", (b) => tree([["100664", "a", b.blob]])],
  ["a zero-padded mode", "tree", (b) => tree([["040000", "a", b.tree]])],
  ["mode 100645", "tree", (b) => tree([["100645", "a", b.blob]])],
  ["an entry named .", "tree", (b) => tree([["100644", ".", b.blob]])],
  ["an entry named ..", "tree", (b) => tree([["40000", "..", b.tree]])],
  ["an entry named .git", "tree", (b) => tree([["40000", ".git", b.tree]])],
  ["an entry named .GIT", "tree", (b) => tree([["40000", ".GIT", b.tree]])],
  ["an entry named .git. (NTFS)", "tree", (b) => tree([["40000", ".git.", b.tree]])],
  ["an entry named git~1 (NTFS)", "tree", (b) => tree([["40000", "git~1", b.tree]])],
  ["an entry named .g‌it (HFS+)", "tree", (b) => tree([["40000", Buffer.from(".g‌it", "utf8").toString("latin1"), b.tree]])],
  ["a name with a slash", "tree", (b) => tree([["100644", "a/b", b.blob]])],
  ["an empty name", "tree", (b) => tree([["100644", "", b.blob]])],
  ["a .gitmodules symlink", "tree", (b) => tree([["120000", ".gitmodules", b.blob]])],
  ["a .gitmodules directory", "tree", (b) => tree([["40000", ".gitmodules", b.tree]])],
  ["a null oid", "tree", () => tree([["100644", "a", "0".repeat(40)]])],
  ["a name that isn't UTF-8", "tree", (b) => tree([["100644", "\xff", b.blob]])],
  ["a truncated entry", "tree", (b) => tree([["100644", "a", b.blob]]).subarray(0, 20)],
];

const utf8 = (s: string) => Buffer.from(s, "utf8");
const blobOid = (data: Buffer) => createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

// .gitmodules spellings: as symlinks, which git refuses (gitmodulesSymlink) only for the real aliases.
export const MODULES_NAMES = [
  ".gitmodules", ".GITMODULES", ".gitmodules.", ".gitmodules . ", ".gitmodules::$DATA", ".gitmodules:x", "a\\.gitmodules",
  "gitmod~1", "GITMOD~4", "gitmod~5", "gi7eba~1", "gi7eba~9", "gi7eb~12", "gi7e~123", "gi~12345", "~1234567", "gi7e~123. .",
  "gi7eb~1x", "gi7e~0", "gitmod~1x", "gitmodules", ".gitmodulesx",
];

// .git spellings: as directories, which git refuses (hasDotgit) only for the real aliases.
export const GIT_NAMES: (string | Buffer)[] = [
  "GIT~1", "git~1.", "git~2", ".git::$INDEX_ALLOCATION", ".git:x", ".git . .", "x\\.git", "x\\git~1", ".gitx", "a.git",
  utf8("﻿.git"), utf8(".gi‍t"), utf8(".g⁪it"), Buffer.from(".git\xff", "latin1"), Buffer.from(".gi\xc0\xaf", "latin1"),
];

// .gitattributes spellings: as directories, which git refuses (gitattributesBlob).
export const ATTRIBUTES_NAMES = [".gitattributes", ".GitAttributes.", "gi7d29~1", "gitatt~2", "gi7d2~19", ".gitattributes::$DATA", "gitatt~5"];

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
export const NAME_STRICTER = new Set([".gitmodules: a BOM, then a bad name", ".gitmodules: a BOM, then a good config"]);

export function nameCases(b: Base): [string, Judged][] {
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
