// Writes crates/format/tests/connect-vectors.bin: graphs of objects, each with the TypeScript's
// verdict on each of its roots, so the Rust crate's walk::Check can be held to the same verdicts,
// in the same words, without the store. Each graph is checked as moveRefs checks a call's moves:
// one root after another with checkConnected on one Graph, and what a whole root checked
// published (taken out of quarantine) before the next. Graphs made by hand for each kind of
// problem, then seeded random ones.
//
// Every number is 4 bytes, lowest first; a string is its length and its bytes; an id is 40 hex
// digits as a string. A graph is:
//
//   its name
//   objects: a count, then each one's place (0 the push's own, in PushedObjects; 1 stored in
//     quarantine; 2 out of quarantine), its type (0 commit, 1 tree, 2 blob, 3 tag) and its bytes
//   verdicts the store keeps before the call: a count, then each one's id, kind (0 .gitmodules,
//     1 .gitattributes), whether it is a problem (0 or 1) and its text
//   roots: a count, then each one's id, its type (0 a branch's commit, 255 any), and the verdict:
//     0, then what it checked (a count and the ids, in order) and what it reached (a count and the
//     ids, sorted); or 1 and the refusal's text
//   the verdicts the store keeps after the call, as before it, sorted by id and kind
//
// The store's driver is the TypeScript's own: format/switch.ts's checks must be the TypeScript's
// too, so this refuses to run unless GROVE_FORMAT=ts.
//
//   GROVE_FORMAT=ts pnpm tsx packages/store/scripts/connect-vectors.ts
import { writeFileSync } from "node:fs";
import { Graph, PushedObjects, checkConnected, publish } from "../src/connected.js";
import { type ObjectType, encodeCommit, encodeTree, hashObject } from "../src/format/objects.js";
import { inForce } from "../src/format/switch.js";
import { compress } from "../src/format/zlib.js";
import { migrate, setMeta } from "../src/storage.js";
import { raw, tree as rawTree } from "../test/fsck-oracle.js";
import { dbOf } from "../test/repos.js";
import { memorySql } from "../test/sqlite.js";

if (inForce.mode !== "ts") throw new Error(`the format layer is ${inForce.mode}: run with GROVE_FORMAT=ts, so every verdict is the TypeScript's`);

const OUT = new URL("../../../crates/format/tests/connect-vectors.bin", import.meta.url);

type At = "pushed" | "quarantined" | "out";

type Kind = "gitmodules" | "gitattributes";

const AT: Record<At, number> = { pushed: 0, quarantined: 1, out: 2 };
const TYPE: Record<ObjectType, number> = { commit: 0, tree: 1, blob: 2, tag: 3 };
const KIND: Record<Kind, number> = { gitmodules: 0, gitattributes: 1 };

const WHO = "a <a> 1 +0000";

/** A graph being made: its objects by id, the verdicts kept before the call, and its roots. */
class Graphed {
  readonly objects = new Map<string, { type: ObjectType; data: Buffer; at: At }>();
  readonly kept: [string, Kind, string | null][] = [];
  readonly roots: { oid: string; type: "commit" | null }[] = [];

  constructor(readonly what: string) {}

  put(type: ObjectType, data: Buffer, at: At = "pushed"): string {
    const oid = hashObject(type, data);

    this.objects.set(oid, { type, data, at });

    return oid;
  }

  blob(text: string | Buffer, at: At = "pushed") {
    return this.put("blob", Buffer.isBuffer(text) ? text : raw(text), at);
  }

  /** A tree of `entries` (mode, name, id), sorted as git sorts them. */
  tree(entries: [string, string, string][], at: At = "pushed") {
    return this.put("tree", encodeTree(entries.map(([mode, name, oid]) => ({ mode, name: raw(name), oid }))), at);
  }

  /** A tree of `entries` in the order given: unsorted, or with modes and names git refuses. */
  rawTree(entries: [string, string, string][], at: At = "pushed") {
    return this.put("tree", rawTree(entries), at);
  }

  commit(tree: string, parents: string[] = [], at: At = "pushed", message = "m\n") {
    return this.put("commit", encodeCommit({ tree, parents, author: WHO, committer: WHO, message }), at);
  }

  tag(object: string, type: string, at: At = "pushed") {
    return this.put("tag", raw(`object ${object}\ntype ${type}\ntag v\ntagger ${WHO}\n\nm\n`), at);
  }

  /** Keeps a verdict on `oid` as `kind`, unless one is kept already (two blobs of the same bytes are one). */
  keep(oid: string, kind: Kind, problem: string | null) {
    if (!this.kept.some(([o, k]) => o === oid && k === kind)) this.kept.push([oid, kind, problem]);

    return this;
  }

  root(oid: string, type: "commit" | null = "commit") {
    this.roots.push({ oid, type });

    return this;
  }
}

/** An id no object has. */
const nothing = (n: number) => n.toString(16).padStart(2, "0").repeat(20);

const GOOD_MODULES = '[submodule "lib"]\n\tpath = lib\n\turl = https://example.com/lib\n';
const BAD_URL = '[submodule "lib"]\n\tpath = lib\n\turl = -x\n';
const BAD_NAME = '[submodule ".."]\n\tpath = lib\n';
const BAD_PATH = '[submodule "lib"]\n\tpath = -p\n';
const BAD_UPDATE = '[submodule "lib"]\n\tpath = lib\n\tupdate = !rm -rf /\n';
const GOOD_ATTRIBUTES = "*.c text\n*.bin binary\n";
const LONG_ATTRIBUTES = `${"a".repeat(2048)} text\n`;

const graphs: Graphed[] = [];

/** A graph made by `make`, under `what`. */
function graph(what: string, make: (g: Graphed) => void) {
  const g = new Graphed(what);

  make(g);
  graphs.push(g);
}

// Whole graphs.
for (const at of ["pushed", "quarantined"] as const) {
  graph(`a commit, its tree and a blob, ${at}`, (g) => g.root(g.commit(g.tree([["100644", "a", g.blob("x\n", at)]], at), [], at)));
  graph(`a history of three commits with subtrees, ${at}`, (g) => {
    const sub = g.tree([["100644", "b", g.blob("b\n", at)], ["100755", "run", g.blob("#!/bin/sh\n", at)], ["120000", "link", g.blob("b", at)]], at);
    const top = g.tree([["40000", "src", sub], ["100644", "README", g.blob("r\n", at)], ["160000", "lib", nothing(0x5b)]], at);
    const c1 = g.commit(top, [], at, "1\n");
    const c2 = g.commit(g.tree([["40000", "src", sub]], at), [c1], at, "2\n");

    g.root(g.commit(top, [c2, c1], at, "3\n"));
  });
}

graph("an empty tree", (g) => g.root(g.commit(g.tree([]))));

graph("annotated tags: of a commit, of a tag, of a tree and of a blob", (g) => {
  const blob = g.blob("x\n");
  const tree = g.tree([["100644", "x", blob]]);
  const commit = g.commit(tree);
  const tag = g.tag(commit, "commit");

  g.root(tag, null).root(g.tag(tag, "tag"), null).root(g.tag(tree, "tree"), null).root(g.tag(blob, "blob"), null);
});

graph("roots that may be anything: a tree, a blob", (g) => {
  const blob = g.blob("x\n");

  g.root(g.tree([["100644", "x", blob]]), null).root(blob, null);
});

graph("tags of tags: three deep, of a missing commit, and one whose type says commit", (g) => {
  const commit = g.commit(g.tree([]));
  const once = g.tag(commit, "commit");
  const twice = g.tag(once, "tag");

  g.root(g.tag(twice, "tag"), null).root(g.tag(g.tag(nothing(0x41), "commit"), "tag"), null).root(g.tag(once, "commit"), null);
});

graph("the same root twice: whole, refused, missing, a tag", (g) => {
  const tree = g.tree([["100644", "x", g.blob("x\n")]]);
  const good = g.commit(tree, [], "pushed", "good\n");
  const bad = g.commit(tree, [nothing(0x42)], "pushed", "bad\n");
  const tag = g.tag(good, "commit");

  g.root(good).root(good).root(bad).root(bad).root(nothing(0x43)).root(nothing(0x43)).root(tag, null).root(tag, null);
});

// Deeper and wider than one step of 400.
for (const at of ["pushed", "quarantined"] as const) {
  graph(`a line of 450 commits, ${at}`, (g) => {
    let tip = g.commit(g.tree([["100644", "f", g.blob("0\n", at)]], at), [], at, "0\n");

    for (let i = 1; i < 450; i++) tip = g.commit(g.tree([["100644", "f", g.blob(`${i}\n`, at)]], at), [tip], at, `${i}\n`);

    g.root(tip);
  });
  graph(`a line of 450 commits, ${at}, the first one's blob missing`, (g) => {
    let tip = g.commit(g.tree([["100644", "f", nothing(0x44)]], at), [], at, "0\n");

    for (let i = 1; i < 450; i++) tip = g.commit(g.tree([], at), [tip], at, `${i}\n`);

    g.root(tip).root(tip);
  });
  graph(`a tree of 1,000 blobs and a subtree, ${at}, the subtree's blob missing`, (g) => {
    const entries: [string, string, string][] = Array.from({ length: 1000 }, (_, i) => ["100644", `f${String(i).padStart(4, "0")}`, g.blob(`${i}\n`, at)]);

    g.root(g.commit(g.tree(entries, at), [], at)).root(g.commit(g.tree([...entries, ["40000", "z", g.tree([["100644", "y", nothing(0x45)]], at)]], at), [], at));
  });
}

// Missing objects, at each place a name can be.
graph("a missing tree", (g) => g.root(g.commit(nothing(1))));

graph("a missing parent", (g) => g.root(g.commit(g.tree([]), [nothing(2)])));

graph("a missing blob", (g) => g.root(g.commit(g.tree([["100644", "a", nothing(3)]]))));

graph("a missing subtree", (g) => g.root(g.commit(g.tree([["40000", "d", nothing(4)]]))));

graph("a missing link's blob", (g) => g.root(g.commit(g.tree([["120000", "l", nothing(5)]]))));

graph("a submodule's commit, which is never there", (g) => g.root(g.commit(g.tree([["160000", "m", nothing(6)]]))));

for (const type of ["commit", "tree", "blob", "tag"]) graph(`a tag of a missing ${type}`, (g) => g.root(g.tag(nothing(7), type), null));

graph("a missing root, of a branch and of another ref", (g) => g.root(nothing(8)).root(nothing(8), null));

graph("a missing object deep below", (g) => {
  let tree = g.tree([["100644", "f", nothing(9)]]);

  for (let i = 0; i < 4; i++) tree = g.tree([["40000", `d${i}`, tree], ["100644", "g", g.blob(`${i}\n`)]]);

  g.root(g.commit(tree));
});

// Objects of another type than their name says.
graph("a parent that is a tree", (g) => {
  const tree = g.tree([]);

  g.root(g.commit(tree, [tree]));
});

graph("a commit's tree that is a blob", (g) => g.root(g.commit(g.blob("x\n"))));

graph("a commit's tree that is a commit", (g) => g.root(g.commit(g.commit(g.tree([])))));

graph("a directory that is a blob", (g) => g.root(g.commit(g.tree([["40000", "d", g.blob("x\n")]]))));

graph("a file that is a tree", (g) => g.root(g.commit(g.tree([["100644", "f", g.tree([])]]))));

graph("a link that is a commit", (g) => g.root(g.commit(g.tree([["120000", "l", g.commit(g.tree([]))]]))));

graph("tags whose type is not their object's", (g) => {
  const tree = g.tree([]);
  const commit = g.commit(tree);

  g.root(g.tag(commit, "tree"), null).root(g.tag(tree, "commit"), null).root(g.tag(g.blob("x\n"), "tag"), null).root(g.tag(commit, "blob"), null);
});

graph("a branch at a tree, a tag and a blob", (g) => {
  const blob = g.blob("x\n");
  const tree = g.tree([["100644", "x", blob]]);

  g.root(tree).root(g.tag(g.commit(tree), "commit")).root(blob);
});

// Objects git's fsck refuses, at each depth.
const brokenTrees: [string, [string, string, string][]][] = [
  ["unsorted", [["100644", "b", "x"], ["100644", "a", "x"]]],
  ["a bad mode", [["100645", "a", "x"]]],
  ["a zero-padded mode", [["0100644", "a", "x"]]],
  ["an entry named .git", [["100644", ".git", "x"]]],
  ["an entry named .GIT", [["40000", ".GIT", "x"]]],
  ["a .gitmodules that is a link", [["120000", ".gitmodules", "x"]]],
  ["a .gitattributes that is a directory", [["40000", ".gitattributes", "x"]]],
  ["a null id", [["100644", "a", "0".repeat(40)]]],
  ["a name twice", [["100644", "a", "x"], ["100644", "a", "x"]]],
  ["an empty name", [["100644", "", "x"]]],
];

for (const [what, entries] of brokenTrees) {
  for (const depth of [0, 1, 3]) {
    graph(`a tree with ${what}, ${depth} below the commit`, (g) => {
      const x = g.blob("x\n");
      let tree = g.rawTree(entries.map(([mode, name, oid]) => [mode, name, oid === "x" ? x : oid]));

      for (let i = 0; i < depth; i++) tree = g.tree([["40000", "d", tree]]);

      g.root(g.commit(tree));
    });
  }
}

graph("a commit with no author", (g) => g.root(g.put("commit", raw(`tree ${g.tree([])}\ncommitter ${WHO}\n\nm\n`))));

graph("a commit with a parent line that is not hex", (g) => g.root(g.put("commit", raw(`tree ${g.tree([])}\nparent xyz\nauthor ${WHO}\ncommitter ${WHO}\n\nm\n`))));

graph("a commit with a NUL in its header", (g) => g.root(g.put("commit", raw(`tree ${g.tree([])}\nauthor a\0 <a> 1 +0000\ncommitter ${WHO}\n\nm\n`))));

graph("a parent with a bad date, two below", (g) => {
  const tree = g.tree([]);
  const bad = g.put("commit", raw(`tree ${tree}\nauthor a <a> 01 +0000\ncommitter ${WHO}\n\nm\n`));

  g.root(g.commit(tree, [g.commit(tree, [bad])]));
});

graph("a tag with no tag line", (g) => g.root(g.put("tag", raw(`object ${g.commit(g.tree([]))}\ntype commit\n\nm\n`)), null));

graph("a tag with a bad type", (g) => g.root(g.put("tag", raw(`object ${g.commit(g.tree([]))}\ntype thing\ntag v\n\nm\n`)), null));

// Several problems: the first in name order.
graph("a tree's problem before a missing parent", (g) => g.root(g.commit(g.tree([["100644", "a", nothing(10)]]), [nothing(11)])));

graph("a first parent missing, a second of another type", (g) => g.root(g.commit(g.tree([]), [nothing(12), g.tree([["100644", "x", g.blob("x\n")]])])));

graph("an object's own problem before the names below it", (g) => g.root(g.put("commit", raw(`tree ${nothing(13)}\nauthor ${WHO}\n\nm\n`))));

graph("entries with problems, in name order", (g) => g.root(g.commit(g.tree([["100644", "c", nothing(14)], ["40000", "a", g.blob("x\n")], ["100644", "b", g.tree([])]]))));

// Shared subtrees: each walked once, each verdict the same.
graph("one subtree named twice at every level", (g) => {
  let tree = g.tree([["100644", "x", g.blob("x\n")]]);

  for (let i = 0; i < 8; i++) tree = g.tree([["40000", "a", tree], ["40000", "b", tree]]);

  g.root(g.commit(tree));
});

graph("one broken subtree named twice at every level", (g) => {
  let tree = g.tree([["100644", "x", nothing(15)]]);

  for (let i = 0; i < 8; i++) tree = g.tree([["40000", "a", tree], ["40000", "b", tree]]);

  g.root(g.commit(tree));
});

graph("a diamond of commits", (g) => {
  const tree = g.tree([["100644", "x", g.blob("x\n")]]);
  const base = g.commit(tree, [], "pushed", "base\n");
  const left = g.commit(tree, [base], "pushed", "left\n");
  const right = g.commit(g.tree([]), [base], "pushed", "right\n");

  g.root(g.commit(tree, [left, right], "pushed", "merge\n"));
});

// Several roots on one graph, good and bad, in each order.
{
  const make = (g: Graphed) => {
    const tree = g.tree([["100644", "x", g.blob("x\n")]]);

    return { good: g.commit(tree, [], "pushed", "good\n"), bad: g.commit(tree, [nothing(16)], "pushed", "bad\n"), tag: g.tag(g.commit(tree, [], "pushed", "tagged\n"), "commit") };
  };

  for (const order of ["good bad", "bad good", "good good", "bad bad", "good bad good", "bad good bad", "tag good", "good tag bad tag"]) {
    graph(`roots ${order}`, (g) => {
      const c = make(g);

      for (const which of order.split(" ")) g.root(which === "good" ? c.good : which === "bad" ? c.bad : c.tag, which === "tag" ? null : "commit");
    });
  }

  graph("a root whose history an earlier root took out of quarantine", (g) => {
    const tree = g.tree([["100644", "x", g.blob("x\n")]]);
    const first = g.commit(tree, [], "pushed", "1\n");

    g.root(first).root(g.commit(tree, [first], "pushed", "2\n"));
  });
  graph("a root an earlier root reached through, then one beside it", (g) => {
    const tree = g.tree([["100644", "x", g.blob("x\n")]]);
    const below = g.commit(tree, [], "pushed", "below\n");
    const above = g.commit(tree, [below], "pushed", "above\n");

    g.root(above).root(below).root(g.commit(tree, [below], "pushed", "beside\n"));
  });
}

// Objects out of quarantine at each depth: the walk stops there.
graph("a root out of quarantine", (g) => g.root(g.commit(g.tree([], "out"), [], "out")));

graph("a tree out of quarantine whose blob is missing", (g) => g.root(g.commit(g.tree([["100644", "a", nothing(17)]], "out"))));

graph("a parent out of quarantine whose tree is missing", (g) => g.root(g.commit(g.tree([]), [g.commit(nothing(18), [], "out")])));

graph("a subtree out of quarantine two below", (g) => g.root(g.commit(g.tree([["40000", "d", g.tree([["40000", "e", g.tree([["100644", "f", nothing(19)]], "out")]])]]))));

graph("a blob out of quarantine", (g) => g.root(g.commit(g.tree([["100644", "a", g.blob("x\n", "out")]]))));

graph("an object out of quarantine of another type than its name says", (g) => g.root(g.commit(g.tree([["40000", "d", g.blob("x\n", "out")]]))));

graph("a broken tree out of quarantine", (g) => g.root(g.commit(g.rawTree([["100644", "b", nothing(20)], ["100644", "a", nothing(20)]], "out"))));

graph("objects the push holds and the store holds, mixed", (g) => {
  const blob = g.blob("x\n", "quarantined");
  const sub = g.tree([["100644", "x", blob], ["100644", "y", g.blob("y\n")]], "quarantined");
  const top = g.tree([["40000", "s", sub], ["100644", "z", g.blob("z\n", "out")]]);

  g.root(g.commit(top, [g.commit(sub, [], "quarantined")]));
});

// Special files.
const SPECIAL: [string, string, string][] = [
  ["a good .gitmodules", ".gitmodules", GOOD_MODULES],
  ["a .gitmodules with an option for a url", ".gitmodules", BAD_URL],
  ["a .gitmodules with a name going up", ".gitmodules", BAD_NAME],
  ["a .gitmodules with an option for a path", ".gitmodules", BAD_PATH],
  ["a .gitmodules with a command to update", ".gitmodules", BAD_UPDATE],
  ["a .gitmodules spelled .GITMODULES", ".GITMODULES", BAD_URL],
  ["a .gitmodules spelled gitmod~1", "gitmod~1", BAD_URL],
  ["a .gitmodules with a BOM", ".gitmodules", "\xef\xbb\xbf[core]\n"],
  ["a .gitmodules with a NUL", ".gitmodules", "[core]\0\n"],
  ["a good .gitattributes", ".gitattributes", GOOD_ATTRIBUTES],
  ["a .gitattributes with a line too long", ".gitattributes", LONG_ATTRIBUTES],
];

for (const [what, name, text] of SPECIAL) {
  for (const at of ["pushed", "quarantined", "out"] as const) {
    graph(`${what}, ${at}`, (g) => g.root(g.commit(g.tree([[name.startsWith(".gitmodules") ? "100644" : "100755", name, g.blob(text, at)]]))));
  }

  graph(`${what}, kept as whole`, (g) => {
    const blob = g.blob(text);

    g.keep(blob, name.endsWith("attributes") ? "gitattributes" : "gitmodules", null).root(g.commit(g.tree([["100644", name, blob]])));
  });
  graph(`${what}, kept as a problem`, (g) => {
    const blob = g.blob(text);

    g.keep(blob, name.endsWith("attributes") ? "gitattributes" : "gitmodules", "a problem kept: -x").root(g.commit(g.tree([["100644", name, blob]])));
  });
}

graph("a .gitmodules that is missing", (g) => g.root(g.commit(g.tree([["100644", ".gitmodules", nothing(21)]]))));

graph("a .gitmodules that is a tree", (g) => g.root(g.commit(g.tree([["100644", ".gitmodules", g.tree([["100644", "a", g.blob("x\n")]])]]))));

graph("a .gitmodules that is a tree out of quarantine", (g) => g.root(g.commit(g.tree([["100644", ".gitmodules", g.tree([], "out")]]))));

graph("a bad .gitmodules before a missing entry", (g) => g.root(g.commit(g.tree([["100644", "!a", nothing(22)], ["100644", ".gitmodules", g.blob(BAD_URL)]]))));

graph("a bad .gitmodules in a subtree, after a missing entry above", (g) => {
  const sub = g.tree([["100644", ".gitmodules", g.blob(BAD_URL)]]);

  g.root(g.commit(g.tree([["100644", "a", nothing(23)], ["40000", "z", sub]])));
});

graph("one blob, both special files, in one tree", (g) => {
  const blob = g.blob(BAD_URL);

  g.root(g.commit(g.tree([["100644", ".gitattributes", blob], ["100644", ".gitmodules", blob]])));
});

graph("one blob, both special files, in two trees", (g) => {
  const blob = g.blob(LONG_ATTRIBUTES);

  g.root(g.commit(g.tree([["100644", ".gitmodules", blob], ["40000", "d", g.tree([["100644", ".gitattributes", blob]])]])));
});

graph("a bad .gitmodules named by the trees of two roots", (g) => {
  const blob = g.blob(BAD_NAME);

  g.root(g.commit(g.tree([["100644", ".gitmodules", blob]]))).root(g.commit(g.tree([["100644", ".gitmodules", blob], ["100644", "b", g.blob("b\n")]])));
});

graph("a good .gitmodules named by the trees of two roots", (g) => {
  const blob = g.blob(GOOD_MODULES);

  g.root(g.commit(g.tree([["100644", ".gitmodules", blob]]))).root(g.commit(g.tree([["100644", ".gitmodules", blob], ["100644", "b", g.blob("b\n")]])));
});

graph("a bad .gitmodules in a tree out of quarantine", (g) => g.root(g.commit(g.tree([["40000", "d", g.tree([["100644", ".gitmodules", g.blob(BAD_URL)]], "out")]]))));

graph("a .gitmodules in a broken tree", (g) => g.root(g.commit(g.rawTree([["100644", ".gitmodules", g.blob(BAD_URL)], ["100644", ".gitmodules", g.blob(GOOD_MODULES)]]))));

/** A random number in [0, 1) from `seed`: mulberry32. */
function random(seed: number): () => number {
  let a = seed >>> 0;

  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;

    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMES = [".gitmodules", ".gitattributes", ".GITMODULES", "a", "b", "c.txt", "d", "lib", "z"];
const TEXTS = ["x\n", "y\n", GOOD_MODULES, BAD_URL, BAD_NAME, GOOD_ATTRIBUTES, LONG_ATTRIBUTES];

for (let seed = 1; seed <= 400; seed++) {
  graph(`random ${seed}`, (g) => {
    const r = random(seed);

    const pick = <T>(xs: T[]): T => {
      const x = xs[Math.floor(r() * xs.length)];

      if (x === undefined) throw new Error("picked from nothing");

      return x;
    };

    const chance = (p: number) => r() < p;
    const at = (): At => pick(["pushed", "pushed", "quarantined", "out"]);
    const absent = () => nothing(0x30 + Math.floor(r() * 4));
    const blobs = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => g.blob(`${pick(TEXTS)}${chance(0.5) ? "" : `${seed} ${i}\n`}`, at()));
    const trees: string[] = [];

    for (let i = 0, n = 1 + Math.floor(r() * 5); i < n; i++) {
      const names = [...new Set(Array.from({ length: Math.floor(r() * 4) }, () => pick(NAMES)))];

      const entries = names.map((name): [string, string, string] => {
        const kind = r();

        if (kind < 0.5) return [pick(["100644", "100644", "100755", "120000"]), name, chance(0.1) ? absent() : chance(0.1) && trees.length ? pick(trees) : pick(blobs)];

        if (kind < 0.85) return ["40000", name, trees.length && !chance(0.1) ? pick(trees) : chance(0.5) ? absent() : pick(blobs)];

        return ["160000", name, absent()];
      });

      const broken = chance(0.06);

      trees.push(broken ? g.rawTree([...entries.reverse(), ["100645", "zz", pick(blobs)]], at()) : g.tree(entries, at()));
    }

    const commits: string[] = [];

    for (let i = 0, n = 1 + Math.floor(r() * 4); i < n; i++) {
      const tree = chance(0.08) ? (chance(0.5) ? absent() : pick(blobs)) : pick(trees);
      const parents = Array.from({ length: Math.floor(r() * 3) }, () => (chance(0.1) ? absent() : chance(0.05) ? pick(trees) : commits.length ? pick(commits) : absent()));
      const where = at();

      commits.push(chance(0.05) ? g.put("commit", raw(`tree ${tree}\ncommitter ${WHO}\n\n${seed} ${i}\n`), where) : g.commit(tree, parents, where, `${seed} ${i}\n`));
    }

    const tags: string[] = [];

    for (let i = 0, n = Math.floor(r() * 3); i < n; i++) {
      const targets: [string, string][] = [
        [pick(commits), "commit"],
        [pick(trees), "tree"],
        [pick(blobs), "blob"],
        [pick(commits), chance(0.5) ? "tree" : "blob"],
        [absent(), "commit"],
      ];

      // A tag of a tag, named as one or as a commit.
      if (tags.length) targets.push([pick(tags), chance(0.8) ? "tag" : "commit"]);

      const [object, type] = pick(targets);

      tags.push(g.tag(object, type, at()));
    }

    for (const b of blobs) if (chance(0.15)) g.keep(b, pick<Kind>(["gitmodules", "gitattributes"]), chance(0.5) ? null : "a problem kept");

    for (let i = 0, n = 1 + Math.floor(r() * 4); i < n; i++) {
      const root = pick([...commits, ...commits, ...tags, ...trees, absent()]);

      // Mostly as a push names them: a branch at a commit, another ref at anything.
      const type = chance(commits.includes(root) ? 0.9 : 0.15) ? "commit" : null;

      g.root(root, type);

      // The same root again, as a push of two refs at one commit names it.
      if (chance(0.1)) g.root(root, type);
    }
  });
}

/** `bytes` after its length as 4 bytes, lowest first. */
function sized(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);

  length.writeUInt32LE(bytes.length);

  return Buffer.concat([length, bytes]);
}

const count = (n: number) => {
  const b = Buffer.alloc(4);

  b.writeUInt32LE(n);

  return b;
};

const text = (s: string) => sized(Buffer.from(s, "utf8"));

const verdicts = (rows: [string, Kind, string | null][]) => [count(rows.length), ...rows.flatMap(([oid, kind, problem]) => [text(oid), Buffer.from([KIND[kind], problem === null ? 0 : 1]), text(problem ?? "")])];

const out: Buffer[] = [];
let roots = 0;
let refused = 0;

for (const g of graphs) {
  const sql = memorySql();
  const d = dbOf(sql);

  await migrate(d);
  await d.transaction((tx) => tx.putObjects([...g.objects].map(([oid, o]) => ({ o: { oid, type: o.type, size: o.data.length, z: compress(o.data) } }))));

  const pushed = new PushedObjects();

  for (const [oid, o] of g.objects) {
    if (o.at === "out") await d.run("DELETE FROM quarantine WHERE oid = ?", oid);

    if (o.at === "pushed") pushed.add(oid, o.type, o.data);
  }

  for (const [oid, kind, problem] of g.kept) await d.run("INSERT INTO special (oid, kind, problem) VALUES (?, ?, ?)", oid, kind, problem);

  // The TypeScript's verdicts, as connected.ts records them, so that its check reads them.
  if (g.kept.length > 0) await setMeta(d, "verdictsBy", "ts");

  out.push(text(g.what), count(g.objects.size));

  for (const o of g.objects.values()) out.push(Buffer.from([AT[o.at], TYPE[o.type]]), sized(o.data));

  out.push(...verdicts(g.kept), count(g.roots.length));

  // As moveRefs: one root after another on one graph, a whole one's objects published before the next.
  const shared = new Graph();

  for (const root of g.roots) {
    const r = await checkConnected(d, [root], pushed, shared);

    out.push(text(root.oid), Buffer.from([root.type === null ? 255 : 0]));
    roots++;

    if (r.ok) {
      await publish(d, r.checked);
      out.push(Buffer.from([0]), count(r.checked.length), ...r.checked.map(text));

      const reached = [...r.reached].sort();

      out.push(count(reached.length), ...reached.map(text));
    } else {
      refused++;
      out.push(Buffer.from([1]), text(r.reason));
    }
  }

  const after = await sql.execute<{ oid: string; kind: Kind; problem: string | null }>("SELECT oid, kind, problem FROM special ORDER BY oid, kind");

  out.push(...verdicts(after.map((row) => [row.oid, row.kind, row.problem])));
}

writeFileSync(OUT, Buffer.concat(out));

console.log(`${graphs.length} graphs, ${roots} roots (${refused} refused) to ${OUT.pathname}`);
