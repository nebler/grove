// Writes crates/format/tests/select-vectors.bin: stores of objects, each with a fetch's wants and
// common commits, and what the TypeScript sends for them, so the Rust crate's walk::Select and
// walk::Plan can be held to the same sets without the store. Each case runs as send.ts runs a
// fetch once its wants are known to be reachable: selectObjects, then followTags where include-tag
// is asked, then planPack. Stores made by hand for each shape a selection must get right, then
// seeded random ones.
//
// Every number is 4 bytes, lowest first; a string is its length and its bytes; an id is 40 hex
// digits as a string. A case is:
//
//   its name
//   objects: a count, then each one's type (0 commit, 1 tree, 2 blob, 3 tag) and its bytes
//   the tag refs' ids, in the refs' order: a count and the ids
//   the stored deltas: a count, then each one's id and its base's
//   the wants, then the common commits: a count and the ids each
//   whether include-tag is asked, then whether the pack may be thin: a byte each, 0 or 1
//   what is sent, in the TypeScript's order (include-tag's tags last): a count and the ids
//   what the client has (`known`), sorted: a count and the ids
//   the plan: a count, then each entry's id and its base's (empty for none), in order; then
//     how many go as deltas
//   the lookups the TypeScript made, in order: a count, then each one's kind (0 `lookUp`, 1
//     `lookUpOfType(.., "commit")`, 2 `lookUpOfType(.., "tag")`, 3 `ancestors`, 4 `refPages`,
//     5 `deltaBases`) and the ids it was given
//
// select.ts's selection reads through the store alone, but `reached`, which it imports, goes
// through format/switch.ts: this refuses to run unless GROVE_FORMAT=ts, as the other vectors do.
//
//   GROVE_FORMAT=ts pnpm tsx packages/store/scripts/select-vectors.ts
import { writeFileSync } from "node:fs";
import { type ObjectType, encodeCommit, encodeTree, hashObject } from "../src/format/objects.js";
import { inForce } from "../src/format/switch.js";
import { compress } from "../src/format/zlib.js";
import { followTags, selectObjects } from "../src/select.js";
import { planPack } from "../src/send.js";
import { migrate } from "../src/storage.js";
import { dbOf, meterOf } from "../test/repos.js";
import { memorySql } from "../test/sqlite.js";

if (inForce.mode !== "ts") throw new Error(`the format layer is ${inForce.mode}: run with GROVE_FORMAT=ts, so every answer is the TypeScript's`);

const OUT = new URL("../../../crates/format/tests/select-vectors.bin", import.meta.url);

const TYPE: Record<ObjectType, number> = { commit: 0, tree: 1, blob: 2, tag: 3 };

/** A store being made, and the fetch asked of it. */
class Case {
  readonly objects = new Map<string, { type: ObjectType; data: Buffer }>();
  readonly tagRefs: string[] = [];
  readonly bases = new Map<string, string>();
  wants: string[] = [];
  common: string[] = [];
  includeTag = false;
  thin = false;

  constructor(readonly what: string) {}

  put(type: ObjectType, data: Buffer): string {
    const oid = hashObject(type, data);

    this.objects.set(oid, { type, data });

    return oid;
  }

  blob(text: string) {
    return this.put("blob", Buffer.from(text));
  }

  /** A tree of `entries` (mode, name, id), sorted as git sorts them. */
  tree(entries: [string, string, string][]) {
    return this.put("tree", encodeTree(entries.map(([mode, name, oid]) => ({ mode, name: Buffer.from(name), oid }))));
  }

  commit(tree: string, parents: string[], time: number, message = "m\n") {
    const who = `a <a> ${time} +0000`;

    return this.put("commit", encodeCommit({ tree, parents, author: who, committer: who, message }));
  }

  tag(object: string, type: ObjectType, name = "v") {
    return this.put("tag", Buffer.from(`object ${object}\ntype ${type}\ntag ${name}\ntagger t <t> 1 +0000\n\nm\n`));
  }

  fetch(wants: string[], common: string[], opts: { includeTag?: boolean; thin?: boolean } = {}) {
    this.wants = wants;
    this.common = common;
    this.includeTag = opts.includeTag ?? false;
    this.thin = opts.thin ?? false;

    return this;
  }
}

const cases: Case[] = [];

/** A case made by `make`, under `what`, with each fetch `make` returns. */
function made(what: string, make: (c: Case) => void) {
  const c = new Case(what);

  make(c);
  cases.push(c);
}

/** `main` is C3, C2, C1; each tree holds blob `a` and a blob of its own; B3 a delta of B1. */
function line(c: Case): [string, string, string] {
  const a = c.blob("a\n");
  const b1 = c.blob("b1\n");
  const b2 = c.blob("b2\n");
  const b3 = c.blob("b3\n");
  const tree = (b: string) => c.tree([["100644", "a", a], ["100644", "b", b]]);
  const c1 = c.commit(tree(b1), [], 1);
  const c2 = c.commit(tree(b2), [c1], 2);
  const c3 = c.commit(tree(b3), [c2], 3);

  c.bases.set(b3, b1);
  c.bases.set(b2, b3);

  return [c1, c2, c3];
}

for (const thin of [false, true]) {
  made(`an incremental fetch of a line, ${thin ? "thin" : "whole"}`, (c) => {
    const [c1, , c3] = line(c);

    c.fetch([c3], [c1], { thin });
  });
}

made("a clone of a line", (c) => {
  const [, , c3] = line(c);

  c.fetch([c3], []);
});

made("a clone with include-tag: tags of a commit, of a tag and of a blob not sent", (c) => {
  const s = c.blob("s\n");
  const sub = c.tree([["100644", "s", s]]);
  const t1 = c.tree([["40000", "d", sub], ["100644", "one", c.blob("one\n")]]);
  const t2 = c.tree([["40000", "d", sub], ["100644", "two", c.blob("two\n")]]);
  const c1 = c.commit(t1, [], 1);
  const c2 = c.commit(t2, [c1], 2);
  const g1 = c.tag(c1, "commit", "v1");
  const g2 = c.tag(g1, "tag", "w");

  c.tagRefs.push(g1, g2, c.tag(c.blob("x\n"), "blob", "x"));
  c.fetch([c2], [], { includeTag: true });
});

made("wanted tags of a tree, of a blob and of a tag", (c) => {
  const t = c.tree([["100644", "f", c.blob("f\n")]]);
  const commit = c.commit(t, [], 1);

  c.fetch([c.tag(t, "tree"), c.tag(c.blob("x\n"), "blob"), c.tag(c.tag(commit, "commit"), "tag")], []);
});

made("a gitlink and a subtree shared by two directories", (c) => {
  const sub = c.tree([["100644", "s", c.blob("s\n")]]);
  const t = c.tree([["40000", "a", sub], ["40000", "b", sub], ["160000", "lib", "5e".repeat(20)]]);
  const base = c.commit(c.tree([["40000", "a", sub]]), [], 1);

  c.fetch([c.commit(t, [base], 2)], [base]);
});

/** The wants W, Y, Z (time 100); the client's H reaches Y through G1 to G3, all of `client`'s time. */
function behind(c: Case, client: number) {
  const tree = (name: string) => c.tree([["100644", "f", c.blob(`${name}\n`)]]);
  const z = c.commit(tree("z"), [], 100);
  const y = c.commit(tree("y"), [z], 100);
  const w = c.commit(tree("w"), [y], 100);
  const g3 = c.commit(tree("g3"), [y], client);
  const g2 = c.commit(tree("g2"), [g3], client);
  const g1 = c.commit(tree("g1"), [g2], client);

  c.fetch([w], [c.commit(tree("h"), [g1], client)]);
}

made("the client's walk reaches what the wants met, with honest times", (c) => behind(c, 200));

made("the client's walk stops early on times that lie", (c) => behind(c, 1));

made("a criss-cross merge", (c) => {
  const tree = (name: string) => c.tree([["100644", name, c.blob(`${name}\n`)]]);
  const base = c.commit(tree("base"), [], 1);
  const x1 = c.commit(tree("x1"), [base], 2);
  const y1 = c.commit(tree("y1"), [base], 2);
  const x2 = c.commit(tree("x2"), [x1, y1], 3);
  const y2 = c.commit(tree("y2"), [y1, x1], 3);

  c.fetch([c.commit(tree("m"), [x2, y2], 4)], [y2]);
});

/** A commit of one tree of `n` blobs, each stored as a delta of the one before it. */
function chain(c: Case, n: number) {
  const blobs = Array.from({ length: n + 1 }, (_, i) => c.blob(`blob ${i}\n`));

  for (let i = 1; i <= n; i++) c.bases.set(blobs[i] ?? "", blobs[i - 1] ?? "");

  return c.commit(c.tree(blobs.map((b, i) => ["100644", `f${String(i).padStart(3, "0")}`, b])), [], 1);
}

for (const n of [49, 50, 51, 120]) made(`a chain of ${n} deltas`, (c) => c.fetch([chain(c, n)], []));

made("a loop of deltas, and a delta on itself", (c) => {
  const a = c.blob("a\n");
  const b = c.blob("b\n");
  const s = c.blob("s\n");

  c.bases.set(a, b).set(b, a).set(s, s);
  c.fetch([c.commit(c.tree([["100644", "a", a], ["100644", "b", b], ["100644", "s", s]]), [], 1)], []);
});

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

// Seeded histories: merges, shared subtrees, tags of everything, times that may lie, deltas on
// anything (loops included).
for (let seed = 1; seed <= 60; seed++) {
  made(`seeded ${seed}`, (c) => {
    const r = random(seed);

    const pick = <T>(xs: T[]): T => {
      const x = xs[Math.floor(r() * xs.length)];

      if (x === undefined) throw new Error("picked from nothing");

      return x;
    };

    const chance = (p: number) => r() < p;
    const blobs = Array.from({ length: 3 + Math.floor(r() * 8) }, (_, i) => c.blob(`${seed} ${i}\n`));
    const trees: string[] = [];

    for (let i = 0, n = 2 + Math.floor(r() * 8); i < n; i++) {
      const entries: [string, string, string][] = [];

      for (let e = 0, m = 1 + Math.floor(r() * 4); e < m; e++) {
        const name = `e${e}`;

        if (trees.length && chance(0.4)) entries.push(["40000", name, pick(trees)]);
        else if (chance(0.05)) entries.push(["160000", name, "5e".repeat(20)]);
        else entries.push(["100644", name, pick(blobs)]);
      }

      trees.push(c.tree(entries));
    }

    const commits: string[] = [];

    for (let i = 0, n = 2 + Math.floor(r() * 25); i < n; i++) {
      const parents = [...new Set(commits.length ? Array.from({ length: chance(0.25) ? 2 : 1 }, () => pick(commits.slice(-6))) : [])];
      const time = chance(0.15) ? Math.floor(r() * 10) : 100 + i * 10;

      commits.push(c.commit(pick(trees), parents, time, `${i}\n`));
    }

    const tags: string[] = [];

    for (let i = 0, n = Math.floor(r() * 5); i < n; i++) {
      const targets: [string, ObjectType][] = [[pick(commits), "commit"], [pick(trees), "tree"], [pick(blobs), "blob"]];

      if (tags.length) targets.push([pick(tags), "tag"]);

      const [target, type] = pick(targets);

      tags.push(c.tag(target, type, `t${i}`));
    }

    c.tagRefs.push(...tags.filter(() => chance(0.8)));

    const all = [...c.objects.keys()];

    for (const oid of all) if (chance(0.3)) c.bases.set(oid, pick(all));

    const wants = [...new Set([pick(commits), ...(chance(0.3) ? [pick(commits)] : []), ...(tags.length && chance(0.2) ? [pick(tags)] : [])])];
    const common = chance(0.25) ? [] : [...new Set(Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick(commits)))];

    c.fetch(wants, common, { includeTag: chance(0.5), thin: chance(0.5) });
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
const ids = (xs: string[]) => [count(xs.length), ...xs.map(text)];

const out: Buffer[] = [];

// A meter that never runs out but is a number: `ancestors` binds what is left as a LIMIT.
const METER = { bytes: Number.MAX_SAFE_INTEGER, items: Number.MAX_SAFE_INTEGER, reach: Number.MAX_SAFE_INTEGER };

for (const c of cases) {
  const d = dbOf(memorySql(), meterOf(METER));

  await migrate(d);
  await d.transaction((tx) => tx.putObjects([...c.objects].map(([oid, o]) => ({ o: { oid, type: o.type, size: o.data.length, z: compress(o.data) } }))));
  await d.run("DELETE FROM quarantine");

  for (const [oid, base] of c.bases) await d.run("INSERT INTO deltas (oid, base, size, z) VALUES (?, ?, 0, ?)", oid, base, Buffer.alloc(0));

  for (const [i, oid] of c.tagRefs.entries()) await d.run("INSERT INTO refs (name, oid) VALUES (?, ?)", `refs/tags/t${String(i).padStart(3, "0")}`, oid);

  // Each lookup select.ts and send.ts make, through the methods that make one query of ids.
  const lookups: [number, string[]][] = [];
  const lookUp = d.lookUp.bind(d);
  const lookUpOfType = d.lookUpOfType.bind(d);
  const ancestors = d.ancestors.bind(d);
  const refPages = d.refPages.bind(d);
  const deltaBases = d.deltaBases.bind(d);

  d.lookUp = (oids) => (lookups.push([0, oids]), lookUp(oids));
  d.lookUpOfType = (oids, type) => (lookups.push([type === "commit" ? 1 : 2, oids]), lookUpOfType(oids, type));
  d.ancestors = (oids) => (lookups.push([3, oids]), ancestors(oids));
  d.refPages = (prefix) => (lookups.push([4, []]), refPages(prefix));
  d.deltaBases = (oids) => (lookups.push([5, oids]), deltaBases(oids));

  const selection = await selectObjects(d, c.wants, c.common);

  if (c.includeTag) for (const tag of await followTags(d, selection.oids)) selection.oids.push(tag);

  const plan = await planPack(d, selection, c.thin);

  out.push(text(c.what), count(c.objects.size));

  for (const o of c.objects.values()) out.push(Buffer.from([TYPE[o.type]]), sized(o.data));

  out.push(...ids(c.tagRefs), count(c.bases.size));

  for (const [oid, base] of c.bases) out.push(text(oid), text(base));

  out.push(...ids(c.wants), ...ids(c.common), Buffer.from([c.includeTag ? 1 : 0, c.thin ? 1 : 0]));
  out.push(...ids(selection.oids), ...ids([...selection.known].sort()), count(plan.order.length));

  for (const oid of plan.order) out.push(text(oid), text(plan.base.get(oid) ?? ""));

  out.push(count(plan.base.size), count(lookups.length));

  for (const [kind, oids] of lookups) out.push(Buffer.from([kind]), ...ids(oids));
}

writeFileSync(OUT, Buffer.concat(out));

console.log(`${cases.length} cases to ${OUT.pathname}`);
