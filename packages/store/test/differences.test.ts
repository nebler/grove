// The named exceptions of the Rust's tests of the checks that a push reaches: the cases where the
// Rust follows git and the TypeScript does not (crates/format/tests/check_vectors.rs, DIFFERS),
// and those where grove is stricter than git in every mode (crates/format/tests/fsck_git.rs,
// STRICTER and BY_PLATFORM). Each is pushed through Repository.receive with a ref move onto it,
// beside git's verdict (`git fsck --strict`, as fsck-oracle.ts asks it), for a .gitmodules with
// 0xff the verdict for this platform's char. Under GROVE_FORMAT=both, each where the two differ is one of the
// differences docs/development.md lists in its table. The cases of fsck.test.ts and names.test.ts
// that are such exceptions (mode 100645, a .gitmodules with a BOM) are pushed there.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { hashObject } from "../src/format/objects.js";
import { inForce } from "../src/format/switch.js";
import { type Base, type Judged, base, gitAccepts, pushAccepts, raw, tree } from "./fsck-oracle.js";
import { Git } from "./oracle.js";

const RUST = inForce.mode !== "ts";

// Whether a push lands that the Rust takes and the TypeScript refuses: under the Rust alone. Under
// both a ref moves only where both say ok.
const RUST_TAKES = inForce.mode === "rust";

/** A tree whose `.gitmodules` (or another name) holds `content`, as latin1. */
const file = (content: string | Buffer, name = ".gitmodules"): Judged => {
  const data = Buffer.isBuffer(content) ? content : raw(content);

  return { type: "tree", data: tree([["100644", name, hashObject("blob", data)]]), blobs: [data] };
};

describe("pushes the TypeScript and the Rust judge differently", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  // check_vectors.rs's DIFFERS, by the names it gives them, with the bytes check-vectors.ts writes.
  const followsGit: [string, string][] = [
    // git's isspace is not ASCII's: a vertical tab or a form feed is any other byte.
    ["a vertical tab before a path that is an option", '[submodule "x"]\n\tpath =\x0b-x\n'],
    ["a form feed before a section header", '\x0c[submodule ".."]\n\tpath = x\n'],
    // git's url_decode leaves what is before the first colon as it is.
    ["an escaped newline before a relative url's colon", '[submodule "x"]\n\turl = ../x%0a:evil\n'],
    // git's url_normalize allows a file:// URL without a host.
    ["an http:: url of a file:// url without a host", '[submodule "x"]\n\turl = http::file:///x\n'],
    ["an http:: url of file:// alone", '[submodule "x"]\n\turl = http::file://\n'],
    // git looks for a newline in the URL normalized, which drops a segment a .. removes.
    ["an escaped newline in a segment a .. removes", '[submodule "x"]\n\turl = https://h/a%0a/../x\n'],
    ["an escaped newline in the last segment but a .. that removes it", '[submodule "x"]\n\turl = https://h/a%0a/..\n'],
  ];

  for (const [what, content] of followsGit) {
    it(`.gitmodules, ${what}: git accepts it, as the Rust does; the TypeScript refuses it`, async () => {
      const o = file(content);

      assert.deepEqual({ git: await gitAccepts(template, o), grove: await pushAccepts(b, o) }, { git: true, grove: RUST_TAKES });
    });
  }
});

describe("pushes git accepts and grove refuses in every mode", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  const who = "t <t@t> 0 +0000";
  const commit = (head: string) => raw(`${head}\n\nm\n`);

  // fsck_git.rs's STRICTER, but for mode 100645 (fsck.test.ts) and a BOM (names.test.ts).
  const stricter: [string, (b: Base) => Judged][] = [
    // git only notes these modes, or keeps the mode in 16 bits.
    ["mode 1100644, which git keeps in 16 bits as 100644", (b) => ({ type: "tree", data: tree([["1100644", "a", b.blob]]) })],
    ["mode 140000", (b) => ({ type: "tree", data: tree([["140000", "a", b.blob]]) })],
    // git reads an id's hex digits in either case; grove writes and expects lowercase.
    ["an uppercase tree id", (b) => ({ type: "commit", data: commit(`tree ${b.tree.toUpperCase()}\nauthor ${who}\ncommitter ${who}`) })],
    ["an uppercase parent id", (b) => ({ type: "commit", data: commit(`tree ${b.tree}\nparent ${b.commit.toUpperCase()}\nauthor ${who}\ncommitter ${who}`) })],
    ["a tag of an uppercase object id", (b) => ({ type: "tag", data: raw(`object ${b.commit.toUpperCase()}\ntype commit\ntag v1\n\nt\n`) })],
    // git skips any spaces before a date.
    ["a date after two spaces", (b) => ({ type: "commit", data: commit(`tree ${b.tree}\nauthor t <t@t>  5 +0000\ncommitter ${who}`) })],
    ["a date after a tab", (b) => ({ type: "commit", data: commit(`tree ${b.tree}\nauthor t <t@t> \t5 +0000\ncommitter ${who}`) })],
    // git refuses a .gitmodules link, not a .gitattributes one.
    ["a .gitattributes symlink", (b) => ({ type: "tree", data: tree([["120000", ".gitattributes", b.blob]]) })],
    // A NUL git reads past, and a file git would read only the first 1 MiB of.
    [".gitmodules: a NUL in a value", () => file('[submodule "x"]\n\tpath = x\0y\n')],
    [".gitmodules: 1 MiB and a byte of spaces", () => file(Buffer.alloc((1 << 20) + 1, 0x20))],
  ];

  for (const [what, make] of stricter) {
    it(`${what}: git accepts it; grove refuses it`, async () => {
      const o = make(b);

      assert.deepEqual({ git: await gitAccepts(template, o), grove: await pushAccepts(b, o) }, { git: true, grove: false });
    });
  }
});

// git reads a blob's config through a C `char`. Where it is signed (x86, Apple's arm64) 0xff is
// EOF: git takes it for the end of the file but reads on past it, and after a backslash it is a
// line continuation; where it is unsigned (Linux on arm64, and the other Linux targets below) it
// is a byte. The Rust refuses what either reading refuses (special.rs); the TypeScript reads it
// as a byte. Git's verdict here is held to the one for this platform's char (fsck_git.rs,
// BY_PLATFORM, has the other from a git built with -funsigned-char).
const SIGNED_CHAR = !(process.platform === "linux" && ["arm", "arm64", "ppc64", "s390x", "riscv64"].includes(process.arch));

describe("pushes of a .gitmodules with 0xff, which git judges by its platform's char", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  // [what, the content, git's verdict where char is signed, where unsigned]
  const cases: [string, string, boolean, boolean][] = [
    // Every git reads these alike.
    ["0xff in a comment", "#\xff\n", true, true],
    ["0xff at the end of a path", '[submodule "x"]\n\tpath = x\xff\n', true, true],
    // Signed: the url ends at 0xff, above its root. Unsigned: a segment "..\xff".
    ["0xff after a url going above its root", '[submodule "x"]\n\turl = https://h/..\xff\n', false, true],
    // Signed: a line continuation, then a path "-x". Unsigned: an escape git does not know.
    ["0xff after a backslash, then a path that is an option", '[submodule "x"]\n\tpath = \\\xff-x\n', false, true],
    // Signed: a CR drops the 0xff after it, and git reads on to the name. Unsigned: a line git
    // cannot parse.
    ["0xff after a CR, then a bad name", '[submodule "x"]\n\r\xff\n[submodule ".."]\n\tpath = y\n', false, true],
    // Signed: 0xff ends a key's name, so `path` is a bare key and the bad name is checked.
    // Unsigned: a line git cannot parse, which it only notes.
    ["0xff after a bare key, under a bad name", '[submodule ".."]\n\tpath\xff\n', false, true],
    // Signed: the end of the file, or a quote left open. Unsigned: the bad name, the path "-x\xff".
    ["0xff, then a bad name", '[submodule "a"]\n\tpath = x\xff\n[submodule ".."]\n\tpath = x\n', true, false],
    ["0xff in a quoted path that is an option", '[submodule "x"]\n\tpath = "-x\xff"\n', true, false],
  ];

  for (const [what, content, signed, unsigned] of cases) {
    const rust = signed && unsigned;
    const grove = RUST ? rust : unsigned;
    const differs = rust !== unsigned ? `; the Rust ${rust ? "accepts" : "refuses"} it, the TypeScript ${unsigned ? "accepts" : "refuses"} it` : `; grove ${grove ? "accepts" : "refuses"} it`;

    it(`.gitmodules, ${what}: git ${signed ? "accepts" : "refuses"} it where char is signed, ${unsigned ? "accepts" : "refuses"} it where unsigned${differs}`, async () => {
      const o = file(content);

      assert.deepEqual({ git: await gitAccepts(template, o), grove: await pushAccepts(b, o) }, { git: SIGNED_CHAR ? signed : unsigned, grove });
    });
  }
});
