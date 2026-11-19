// The named exceptions of the Rust's tests of the checks that a push reaches: the cases where the
// Rust follows git and the TypeScript does not (crates/format/tests/check_vectors.rs, DIFFERS),
// and those where grove is stricter than git in every mode (crates/format/tests/fsck_git.rs,
// STRICTER and BY_PLATFORM). Each is pushed through Repository.receive with a ref move onto it,
// beside git's verdict (`git fsck --strict`, as fsck-oracle.ts asks it) where that verdict does
// not depend on the platform. Under GROVE_FORMAT=both, each where the two differ is one of the
// differences docs/development.md lists in its table. The cases of fsck.test.ts and names.test.ts
// that are such exceptions (mode 100645, a .gitmodules with a BOM) are pushed there.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { hashObject } from "../src/format/objects.js";
import { modeOf } from "../src/format/switch.js";
import { type Base, type Judged, base, gitAccepts, pushAccepts, raw, tree } from "./fsck-oracle.js";
import { Git } from "./oracle.js";

const RUST = modeOf(process.env.GROVE_FORMAT) !== "ts";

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

      assert.deepEqual({ git: await gitAccepts(template, o), grove: await pushAccepts(b, o) }, { git: true, grove: RUST });
    });
  }

  // git reads a blob's config through a `char`. Where it is signed (x86, Apple's arm64) 0xff is
  // the end of the file, and git refuses the url as it stands; where it is unsigned (Linux on
  // arm64) the byte is data, a segment "..\xff", and git takes the url (fsck_git.rs, BY_PLATFORM).
  it(".gitmodules, 0xff after a url going above its root: git refuses it or not by the platform; the Rust refuses it, the TypeScript accepts it", async () => {
    assert.equal(await pushAccepts(b, file('[submodule "x"]\n\turl = https://h/..\xff\n')), !RUST);
  });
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

  // As 0xff after a url above: where git's char is signed it stops at 0xff and never reads the
  // bad name; where unsigned it reads on and refuses it (fsck_git.rs, BY_PLATFORM).
  it(".gitmodules, 0xff then a bad name: git refuses it or not by the platform; grove refuses it", async () => {
    assert.equal(await pushAccepts(b, file('[submodule "a"]\n\tpath = x\xff\n[submodule ".."]\n\tpath = x\n')), false);
  });
});
