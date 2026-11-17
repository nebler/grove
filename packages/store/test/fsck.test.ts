// Git as the oracle for which objects a ref may name: every object below is judged by
// `git fsck --strict` in a fresh repository and by grove's quarantine check (a ref move), and
// the two verdicts must agree, except where grove is stricter on purpose (STRICTER).
import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ObjectType } from "../src/format/objects.js";
import { Repository } from "../src/repository.js";
import { putObject } from "../src/storage.js";
import { Git } from "./oracle.js";
import { memorySql } from "./sqlite.js";

const BLOB = Buffer.from("x\n");
const raw = (s: string) => Buffer.from(s, "latin1");

/** A tree of `entries` as given (mode, name, oid), in that order: no sorting, no checks. */
function tree(entries: [string, string, string][]): Buffer {
  return Buffer.concat(entries.flatMap(([mode, name, oid]) => [raw(`${mode} ${name}\0`), Buffer.from(oid, "hex")]));
}

interface Base {
  blob: string;
  tree: string;
  commit: string;
}

/** The objects every case may name: a blob, a tree holding it, a commit of that tree. */
function base(git: Git): Base {
  const blob = git.bytes(BLOB, "hash-object", "-w", "--stdin").toString().trim();
  const t = tree([["100644", "a", blob]]);
  const treeOid = git.bytes(t, "hash-object", "-w", "-t", "tree", "--stdin").toString().trim();
  const commit = git.bytes(raw(`tree ${treeOid}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nc\n`), "hash-object", "-w", "-t", "commit", "--stdin").toString().trim();

  return { blob, tree: treeOid, commit };
}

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

/** Git's verdict: does `git fsck --strict` pass with a ref at the object, in a copy of `template`? */
async function gitAccepts(template: Git, b: Base, type: ObjectType, make: Case[2]): Promise<boolean> {
  const git = new Git();

  try {
    cpSync(join(template.dir, ".git"), join(git.dir, ".git"), { recursive: true });

    const oid = (await git.bytesAsync(make(b), "hash-object", "--literally", "-w", "-t", type, "--stdin")).toString().trim();

    await git.bytesAsync(Buffer.alloc(0), "update-ref", "refs/tags/x", oid);
    await git.bytesAsync(Buffer.alloc(0), "fsck", "--strict", "--no-dangling");

    return true;
  } catch {
    return false;
  } finally {
    git.remove();
  }
}

/** grove's verdict: does a ref move to the object pass the quarantine check? */
async function groveAccepts(b: Base, type: ObjectType, make: Case[2]): Promise<boolean> {
  const sql = memorySql();
  const repo = new Repository(sql);

  await repo.init({ defaultBranch: "main" });
  await putObject(sql, "blob", BLOB);
  await putObject(sql, "tree", tree([["100644", "a", b.blob]]));
  await putObject(sql, "commit", raw(`tree ${b.tree}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nc\n`));

  const oid = await putObject(sql, type, make(b));
  const { results } = await repo.updateRefs([{ name: "refs/tags/x", expect: null, to: oid }]);

  return results[0]?.ok === true;
}

describe("objects a ref may name, judged by git fsck --strict", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  it(`agrees with git on ${CASES.length} commits, tags and trees, well formed and not`, async () => {
    const disagree: string[] = [];
    const verdicts = await Promise.all(CASES.map(([, type, make]) => gitAccepts(template, b, type, make)));

    for (const [i, [what, type, make]] of CASES.entries()) {
      const g = verdicts[i] === true;
      const expected = g && !STRICTER.has(what);

      if ((await groveAccepts(b, type, make)) !== expected) disagree.push(`${what}: git ${g ? "accepts" : "refuses"} it`);
    }

    assert.deepEqual(disagree, []);
  });
});
