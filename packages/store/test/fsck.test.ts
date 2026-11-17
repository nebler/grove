// Git as the oracle for commits, tags and trees: each is judged by `git fsck --strict` and by
// grove's quarantine check, and the verdicts must agree, except where grove is stricter on
// purpose (STRICTER). Names and special files are in names.test.ts.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ObjectType } from "../src/format/objects.js";
import { type Base, base, disagreements, raw, tree } from "./fsck-oracle.js";
import { Git } from "./oracle.js";

type Case = [string, ObjectType, (b: Base) => Buffer];

// Git only notes these (fsck's badFilemode is info level) and reads the mode as 100644.
const STRICTER = new Set(["mode 100645"]);

const who = "t <t@t> 0 +0000";
const commit = (head: string, body = "\nm\n") => raw(`${head}\n${body}`);

const CASES: Case[] = [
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

describe("objects a ref may name, judged by git fsck --strict", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  it(`agrees with git on ${CASES.length} commits, tags and trees, well formed and not`, async () => {
    const judged = CASES.map(([what, type, make]): [string, { type: ObjectType; data: Buffer }] => [what, { type, data: make(b) }]);

    assert.deepEqual(await disagreements(template, b, judged, STRICTER), []);
  });
});
