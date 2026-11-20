// Writes crates/format/tests/check-vectors.bin: the TypeScript's verdict on every case of
// fsck.test.ts, names.test.ts and numbers.test.ts (check-cases.ts holds the first two), and on
// seeded mutations of them, so the Rust crate's checks can be held to the same verdicts without
// git. Each case is a name, a kind, bytes and the answer, each string after its length as 4
// bytes, lowest first; the kind is one byte:
//
//   0 commit, 1 tree, 2 tag     answer: fsckObject's problem, or empty for none
//   3 .gitmodules, 4 .gitattributes   answer: specialFileProblem's, or empty
//   5 a tree entry's name       answer: which of .git, .gitmodules, .gitattributes it reads as
//   6 a ref name                answer: "valid" or empty
//
//   pnpm tsx packages/store/scripts/check-vectors.ts
import { writeFileSync } from "node:fs";
import { isDotGit, isDotGitattributes, isDotGitmodules } from "../src/format/dotnames.js";
import { fsckObject, specialFiles } from "../src/format/fsck.js";
import { specialFileProblem } from "../src/format/gitmodules.js";
import { type ObjectType, hashObject } from "../src/format/objects.js";
import { validRefName } from "../src/format/refname.js";
import { GIT_NAMES, MODULES_NAMES, ATTRIBUTES_NAMES, OBJECT_CASES, nameCases } from "../test/check-cases.js";
import { type Base, raw, tree } from "../test/fsck-oracle.js";

const OUT = new URL("../../../crates/format/tests/check-vectors.bin", import.meta.url);

const KIND = { commit: 0, tree: 1, tag: 2, gitmodules: 3, gitattributes: 4, name: 5, ref: 6 } as const;

type Kind = keyof typeof KIND;

/** `bytes` after its length as 4 bytes, lowest first. */
function sized(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);

  length.writeUInt32LE(bytes.length);

  return Buffer.concat([length, bytes]);
}

const records: Buffer[] = [];
let count = 0;

/** Writes one case: what it is, its kind, its bytes and the TypeScript's answer. */
function add(what: string, kind: Kind, bytes: Buffer, answer: string | null): void {
  records.push(sized(Buffer.from(what)), Buffer.from([KIND[kind]]), sized(bytes), sized(Buffer.from(answer ?? "", "latin1")));
  count++;
}

function objectKind(type: ObjectType): Kind {
  if (type === "blob") throw new Error("a blob is a case only as a special file");

  return type;
}

/** An object and, if it is a tree, each special file it names that `blobs` holds. */
function addObject(what: string, type: ObjectType, data: Buffer, blobs: Map<string, Buffer>): void {
  add(what, objectKind(type), data, fsckObject(type, data));

  if (type !== "tree" || fsckObject(type, data) !== null) return;

  for (const f of specialFiles(data)) {
    const blob = blobs.get(f.oid);

    if (blob !== undefined) add(`${what}, its ${f.kind}`, f.kind, blob, specialFileProblem(f.kind, blob));
  }
}

const names = (name: Buffer) => [isDotGit(name) && ".git", isDotGitmodules(name) && ".gitmodules", isDotGitattributes(name) && ".gitattributes"].filter(Boolean).join(" ");

// The base every case may name, as fsck-oracle.ts makes it with git, here without git.
const blob = Buffer.from("x\n");
const blobOid = hashObject("blob", blob);
const baseTree = hashObject("tree", tree([["100644", "a", blobOid]]));
const base: Base = { blob: blobOid, tree: baseTree, commit: hashObject("commit", raw(`tree ${baseTree}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nc\n`)) };
const known = new Map<string, Buffer>([[blobOid, blob]]);

// Every case of the tables, and the bytes each mutation starts from.
const seeds: [string, Kind, Buffer][] = [];

for (const [what, type, make] of OBJECT_CASES) {
  addObject(what, type, make(base), known);
  seeds.push([what, objectKind(type), make(base)]);
}

for (const [what, judged] of nameCases(base)) {
  const blobs = new Map(known);

  for (const b of judged.blobs ?? []) blobs.set(hashObject("blob", b), b);

  addObject(what, judged.type, judged.data, blobs);
  seeds.push([what, objectKind(judged.type), judged.data]);

  for (const f of specialFiles(judged.data)) {
    const b = blobs.get(f.oid);

    if (b !== undefined) seeds.push([`${what}, its ${f.kind}`, f.kind, b]);
  }
}

const spellings = [...MODULES_NAMES, ...GIT_NAMES, ...ATTRIBUTES_NAMES].map((n) => (Buffer.isBuffer(n) ? n : Buffer.from(n, "latin1")));

for (const n of spellings) add(`the name ${JSON.stringify(n.toString("latin1"))}`, "name", n, names(n));

// numbers.test.ts: dates (one of 1,000 digits for its million, which the Rust tests read in
// full) and ref names at the limit.
const dated = (date: string) => raw(`tree ${"1".repeat(40)}\nauthor a <a> ${date} +0000\ncommitter a <a> 0 +0000\n`);

for (const date of ["9".repeat(1000), "9223372036854775807", "9223372036854775806"]) add(`a date of ${date.slice(0, 20)} (${date.length} digits)`, "commit", dated(date), fsckObject("commit", dated(date)));

const REFS = [`refs/heads/${"a".repeat(4086)}`, `refs/heads/${"a".repeat(4085)}`, "refs/heads/main", "refs/heads/a.lock", "refs/heads/.a", "refs/heads/a..b", "refs/heads/a@{b", "refs/heads/a b", "refs/heads/a/", "refs/heads/a.", "refs//a", "heads/a", "refs/heads/é", "refs/heads/a\x7f", "refs/heads/a~", "refs/x"];

for (const r of REFS) add(`the ref ${r.slice(0, 40)} (${Buffer.byteLength(r)} bytes)`, "ref", Buffer.from(r), validRefName(r) ? "valid" : null);

// Trees out of order where the entry out of order has a name seen before: the TypeScript calls
// that a duplicate, which the Rust must find too.
const x = base.blob;

for (const [what, entries] of [
  ["a name twice, out of order between", [["100644", "a", x], ["100644", "b", x], ["100644", "a", x]]],
  ["a directory's name again, out of order", [["40000", "a", base.tree], ["100644", "c", x], ["100644", "b", x], ["100644", "a", x]]],
  ["out of order, every name new", [["100644", "a", x], ["100644", "c", x], ["100644", "b", x]]],
] satisfies [string, [string, string, string][]][]) addObject(what, "tree", tree(entries), known);

// Where the Rust follows git and the TypeScript does not: the Rust test names each of these.
const modules = (s: string) => Buffer.from(s, "latin1");

const DIFFERS: [string, Buffer][] = [
  ["git differs: a vertical tab before a path that is an option", modules('[submodule "x"]\n\tpath =\x0b-x\n')],
  ["git differs: a form feed before a section header", modules('\x0c[submodule ".."]\n\tpath = x\n')],
  ["git differs: an escaped newline before a relative url's colon", modules('[submodule "x"]\n\turl = ../x%0a:evil\n')],
  // A 0xff some git reads as the end of the file, where the Rust refuses what either reading refuses.
  ["git differs: 0xff after a url going above its root", modules('[submodule "x"]\n\turl = https://h/..\xff\n')],
  ["git differs: 0xff after a backslash, then a path that is an option", modules('[submodule "x"]\n\tpath = \\\xff-x\n')],
  ["git differs: 0xff after a CR, then a bad name", modules('[submodule "x"]\n\r\xff\n[submodule ".."]\n\tpath = y\n')],
  ["git differs: 0xff after a bare key, under a bad name", modules('[submodule ".."]\n\tpath\xff\n')],
  ["git differs: 0xff after the spaces after a key, under a bad name", modules('[submodule ".."]\n\tx \xff\n')],
  ["git differs: 0xff after a backslash in a value, under a bad name", modules('[submodule ".."]\n\tx = \\\xff\n')],
  ["git differs: an http:: url of a file:// url without a host", modules('[submodule "x"]\n\turl = http::file:///x\n')],
  ["git differs: an http:: url of file:// alone", modules('[submodule "x"]\n\turl = http::file://\n')],
  ["git differs: an escaped newline in a segment a .. removes", modules('[submodule "x"]\n\turl = https://h/a%0a/../x\n')],
  ["git differs: an escaped newline in the last segment but a .. that removes it", modules('[submodule "x"]\n\turl = https://h/a%0a/..\n')],
];

for (const [what, b] of DIFFERS) add(what, "gitmodules", b, specialFileProblem("gitmodules", b));

// A 0xff where the Rust's two readings give the TypeScript's verdict, which reads 0xff as a byte.
const FF: [string, Buffer][] = [
  ["0xff in a comment", modules("#\xff\n")],
  ["0xff at the end of a path", modules('[submodule "x"]\n\tpath = x\xff\n')],
  ["0xff in a section's name", modules('[submodule "..\xff"]\n\tpath = x\n')],
  ["0xff, the first byte, then a bad name", modules('\xff[submodule ".."]\n\tpath = x\n')],
  ["0xff, the last byte, after an update command", modules('[submodule "x"]\n\tupdate = !x\xff')],
  ["0xff, then a path that is an option", modules('[submodule "x"]\n\tpath = x\xffpath = -x\n')],
  ["0xff, then a section with a bad name", modules('[submodule "x"]\n\tpath = x\xff[submodule ".."]\n\tpath = y\n')],
  ["0xff, then a bad name", modules('[submodule "a"]\n\tpath = x\xff\n[submodule ".."]\n\tpath = x\n')],
  ["0xff in a quoted path that is an option", modules('[submodule "x"]\n\tpath = "-x\xff"\n')],
];

for (const [what, b] of FF) add(what, "gitmodules", b, specialFileProblem("gitmodules", b));

// Seeded mutations: a byte flipped, a line dropped, a tree entry's name respelled.
let seed = 1;

const random = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;

  return seed % n;
};

/** Bytes the Rust reads as git does and the TypeScript does not (DIFFERS): a mutation with them is not made. */
const differs = (kind: Kind, b: Buffer) => kind === "gitmodules" && (b.includes(0x0b) || b.includes(0x0c) || b.includes(0xff) || /%0a/i.test(b.toString("latin1")));

function flipped(b: Buffer): Buffer {
  const out = Buffer.from(b);
  const at = random(out.length);

  out[at] = (out[at] ?? 0) ^ (1 + random(255));

  return out;
}

function dropped(b: Buffer): Buffer {
  const lines = b.toString("latin1").split("\n");

  lines.splice(random(lines.length), 1);

  return Buffer.from(lines.join("\n"), "latin1");
}

/** `b`, a tree, with one entry's name replaced by a spelling of a special name. Null if it isn't one. */
function respelled(b: Buffer): Buffer | null {
  const parts: Buffer[] = [];
  let p = 0;

  while (p < b.length) {
    const nul = b.indexOf(0, p);

    if (nul < 0 || nul + 21 > b.length) return null;

    parts.push(b.subarray(p, nul + 21));
    p = nul + 21;
  }

  if (parts.length === 0) return null;

  const i = random(parts.length);
  const entry = parts[i] ?? Buffer.alloc(0);
  const sp = entry.indexOf(0x20);

  parts[i] = Buffer.concat([entry.subarray(0, sp + 1), spellings[random(spellings.length)] ?? Buffer.alloc(0), entry.subarray(entry.indexOf(0, sp))]);

  return Buffer.concat(parts);
}

/** The TypeScript's answer on `b` as a case of `kind`. */
function answerOf(kind: Kind, b: Buffer): string | null {
  if (kind === "gitmodules" || kind === "gitattributes") return specialFileProblem(kind, b);

  if (kind === "commit" || kind === "tree" || kind === "tag") return fsckObject(kind, b);

  throw new Error(`no mutations of a ${kind}`);
}

for (const [what, kind, b] of seeds) {
  if (b.length === 0 || b.length > 1 << 16) continue;

  const made: [string, Buffer | null][] = [["a byte flipped", flipped(b)], ["a byte flipped", flipped(b)], ["a line dropped", dropped(b)], ["a name respelled", kind === "tree" ? respelled(b) : null]];

  for (const [how, m] of made) {
    if (m === null || differs(kind, m)) continue;

    add(`${what}, ${how}`, kind, m, answerOf(kind, m));
  }
}

const bytes = Buffer.concat(records);

writeFileSync(OUT, bytes);

console.log(`${count} cases, ${bytes.length} bytes`);
