import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { hashObject } from "../src/format/addon.js";
import { type Base, type Judged, base, gitAccepts, pushAccepts, raw, tree } from "./fsck-oracle.js";
import { Git } from "./oracle.js";

const file = (content: string | Buffer, name = ".gitmodules"): Judged => {
  const data = Buffer.isBuffer(content) ? content : raw(content);

  return { type: "tree", data: tree([["100644", name, hashObject("blob", data)]]), blobs: [data] };
};

describe("pushes of .gitmodules edge cases that git accepts", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  const followsGit: [string, string][] = [
    ["a vertical tab before a path that is an option", '[submodule "x"]\n\tpath =\x0b-x\n'],
    ["a form feed before a section header", '\x0c[submodule ".."]\n\tpath = x\n'],
    ["an escaped newline before a relative url's colon", '[submodule "x"]\n\turl = ../x%0a:evil\n'],
    ["an http:: url of a file:// url without a host", '[submodule "x"]\n\turl = http::file:///x\n'],
    ["an http:: url of file:// alone", '[submodule "x"]\n\turl = http::file://\n'],
    ["an escaped newline in a segment a .. removes", '[submodule "x"]\n\turl = https://h/a%0a/../x\n'],
    ["an escaped newline in the last segment but a .. that removes it", '[submodule "x"]\n\turl = https://h/a%0a/..\n'],
  ];

  for (const [what, content] of followsGit) {
    it(`.gitmodules, ${what}: git accepts it, as grove does`, async () => {
      const o = file(content);

      assert.deepEqual({ git: await gitAccepts(template, o), grove: await pushAccepts(b, o) }, { git: true, grove: true });
    });
  }
});

describe("pushes git accepts and grove deliberately refuses", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  const who = "t <t@t> 0 +0000";
  const commit = (head: string) => raw(`${head}\n\nm\n`);

  const stricter: [string, (b: Base) => Judged][] = [
    ["mode 1100644, which git keeps in 16 bits as 100644", (b) => ({ type: "tree", data: tree([["1100644", "a", b.blob]]) })],
    ["mode 140000", (b) => ({ type: "tree", data: tree([["140000", "a", b.blob]]) })],
    ["an uppercase tree id", (b) => ({ type: "commit", data: commit(`tree ${b.tree.toUpperCase()}\nauthor ${who}\ncommitter ${who}`) })],
    ["an uppercase parent id", (b) => ({ type: "commit", data: commit(`tree ${b.tree}\nparent ${b.commit.toUpperCase()}\nauthor ${who}\ncommitter ${who}`) })],
    ["a tag of an uppercase object id", (b) => ({ type: "tag", data: raw(`object ${b.commit.toUpperCase()}\ntype commit\ntag v1\n\nt\n`) })],
    ["a date after two spaces", (b) => ({ type: "commit", data: commit(`tree ${b.tree}\nauthor t <t@t>  5 +0000\ncommitter ${who}`) })],
    ["a date after a tab", (b) => ({ type: "commit", data: commit(`tree ${b.tree}\nauthor t <t@t> \t5 +0000\ncommitter ${who}`) })],
    ["a .gitattributes symlink", (b) => ({ type: "tree", data: tree([["120000", ".gitattributes", b.blob]]) })],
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

const SIGNED_CHAR = !(process.platform === "linux" && ["arm", "arm64", "ppc64", "s390x", "riscv64"].includes(process.arch));

describe("pushes of a .gitmodules with 0xff, which git judges by its platform's char", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  const cases: [string, string, boolean, boolean][] = [
    ["0xff in a comment", "#\xff\n", true, true],
    ["0xff at the end of a path", '[submodule "x"]\n\tpath = x\xff\n', true, true],
    ["0xff after a url going above its root", '[submodule "x"]\n\turl = https://h/..\xff\n', false, true],
    ["0xff after a backslash, then a path that is an option", '[submodule "x"]\n\tpath = \\\xff-x\n', false, true],
    ["0xff after a CR, then a bad name", '[submodule "x"]\n\r\xff\n[submodule ".."]\n\tpath = y\n', false, true],
    ["0xff after a bare key, under a bad name", '[submodule ".."]\n\tpath\xff\n', false, true],
    ["0xff, then a bad name", '[submodule "a"]\n\tpath = x\xff\n[submodule ".."]\n\tpath = x\n', true, false],
    ["0xff in a quoted path that is an option", '[submodule "x"]\n\tpath = "-x\xff"\n', true, false],
  ];

  for (const [what, content, signed, unsigned] of cases) {
    const grove = signed && unsigned;

    it(`.gitmodules, ${what}: git ${signed ? "accepts" : "refuses"} it where char is signed, ${unsigned ? "accepts" : "refuses"} it where unsigned; grove ${grove ? "accepts" : "refuses"} it`, async () => {
      const o = file(content);

      assert.deepEqual({ git: await gitAccepts(template, o), grove: await pushAccepts(b, o) }, { git: SIGNED_CHAR ? signed : unsigned, grove });
    });
  }
});
