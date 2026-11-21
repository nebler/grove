// What hostile input makes grove do, counted as work rather than timed (design.md, invariant 5):
// the blocks of grove-store's code a request runs, as V8's precise coverage counts them. A loop's
// body runs once per iteration. The walk drivers also report the Rust work to each test.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { Session } from "node:inspector/promises";
import { deflateSync } from "node:zlib";
import { PushedObjects } from "../src/connected.js";
import { addon, checksOf, hashObject, selectsOf, walksOf } from "../src/format/addon.js";
import { rustChecks } from "../src/format/checked.js";
import { rustMark } from "../src/format/marked.js";
import { encodeCommit, encodeTree } from "../src/format/objects.js";
import { rustReached } from "../src/format/reached.js";
import { rustSelected } from "../src/format/selected.js";
import { collectGarbage } from "../src/gc.js";
import { fetchMeter, pushMeter } from "../src/meter.js";
import { type RefMove, moveRefs } from "../src/refs.js";
import { silent } from "../src/seams.js";
import { Git } from "./oracle.js";
import { entryHead, pack } from "./packs.js";
import { dbOf, fetchInto, newRepo } from "./repos.js";
import { memorySql } from "./sqlite.js";

const WHO = "t <t@t> 0 +0000";

// On from the start: V8 counts blocks only in functions compiled after it is.
const session = new Session();

session.connect();

await session.post("Profiler.enable");

await session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });

after(() => session.disconnect());

/** What `fn` resolves to, and the blocks of grove-store's own code it ran. */
async function counted<T>(fn: () => Promise<T>): Promise<{ value: T; blocks: number }> {
  // Taking the counts resets them: what ran before `fn` isn't counted.
  await session.post("Profiler.takePreciseCoverage");

  const value = await fn();
  const { result } = await session.post("Profiler.takePreciseCoverage");

  const blocks = result
    .filter((s) => s.url.includes("/packages/store/src/"))
    .reduce((n, s) => n + s.functions.reduce((m, f) => m + f.ranges.reduce((k, r) => k + r.count, 0), 0), 0);

  return { value, blocks };
}

const PACK_KIND = { commit: 1, tree: 2, blob: 3 } as const;

/** A pack of `objects`, each whole. */
const packOf = (objects: [keyof typeof PACK_KIND, Buffer][]) => pack(objects.map(([type, data]) => [entryHead(PACK_KIND[type], data.length), deflateSync(data)]));

/** Stores a pack and counts the work of moving its refs with the push's bodies in memory. */
async function checkedMoves(objects: [keyof typeof PACK_KIND, Buffer][], moves: RefMove[]) {
  const sql = memorySql();
  const repo = await newRepo(sql);
  const pushed = new PushedObjects();
  const meter = pushMeter();
  let work = 0;

  assert.equal((await repo.receive(packOf(objects), [], meter)).unpack, "ok");

  for (const [kind, data] of objects) pushed.add(hashObject(kind, data), kind, data);

  const checks = rustChecks(checksOf(addon), (n) => {
    work += n;
  });

  const measured = await counted(() => dbOf(sql, meter).transaction((tx) => moveRefs(tx, moves, pushed, checks)));

  return { ...measured, work };
}

/** `commits` commits, each with a parent that doesn't exist, all of one tree of `entries` entries naming one blob: the tree first. */
function brokenCommits(commits: number, entries: number) {
  const blob = Buffer.from("x\n");
  const blobOid = hashObject("blob", blob);
  const tree = encodeTree(Array.from({ length: entries }, (_, i) => ({ mode: "100644", name: Buffer.from(`f${String(i).padStart(7, "0")}`), oid: blobOid })));
  const treeOid = hashObject("tree", tree);
  const bodies = Array.from({ length: commits }, (_, i) => encodeCommit({ tree: treeOid, parents: ["1".repeat(40)], author: WHO, committer: WHO, message: `${i}\n` }));

  return {
    objects: [["tree", tree], ["blob", blob], ...bodies.map((b): [keyof typeof PACK_KIND, Buffer] => ["commit", b])] satisfies [keyof typeof PACK_KIND, Buffer][],
    tips: bodies.map((b) => hashObject("commit", b)),
    tree: treeOid,
  };
}

/**
 * Runs `fetch` and says how much work every reachability walk it made did: each walk's work is
 * read as the walk is closed. Counting a walk made beside the fetch would miss one the fetch
 * made twice.
 */
async function reachWork<T>(fetch: () => Promise<T>): Promise<{ value: T; work: number }> {
  const proto = addon.ReachWalk.prototype;
  const close = proto.close;
  let work = 0;

  proto.close = function (this: InstanceType<typeof addon.ReachWalk>) {
    work += Number(this.work());

    return close.call(this);
  };

  try {
    return { value: await fetch(), work };
  } finally {
    proto.close = close;
  }
}

describe("work per byte of hostile input", () => {
  it("a push's check walks each object once: 1,000 refused ref commands on one tree of 20,000 entries cost about what one does", { timeout: 120_000 }, async () => {
    const push = async (n: number, entries: number) => {
      const { objects, tips } = brokenCommits(1000, entries);
      const { value, blocks, work } = await checkedMoves(objects, tips.slice(0, n).map((to, i) => ({ name: `refs/heads/b${i}`, expect: null, to })));

      assert.equal(value.length, n);
      assert.ok(value.every((r) => !r.ok));

      return { blocks, work };
    };

    const one = await push(1, 20_000);
    const many = await push(1000, 20_000);

    assert.ok(many.work < 2 * one.work, `the Rust work is ${one.work} for 1 command and ${many.work} for 1,000`);

    // Each additional command costs ref lookups, so the driver work does not grow with the tree: 1,000 commands on it
    // cost the JavaScript about what they cost on a tree of 2 entries.
    const small = await push(1000, 2);

    assert.ok(many.blocks < 1.5 * small.blocks + one.blocks, `${many.blocks} blocks for 1,000 commands on 20,000 entries, ${small.blocks} on 2, ${one.blocks} for one`);
  });

  it("a push's check of a tree naming one subtree twice at every level is a walk of its trees: 2^30 paths cost twice what 2^15 do", { timeout: 120_000 }, async () => {
    const push = async (levels: number) => {
      const blob = Buffer.from("x\n");
      let tree = encodeTree([{ mode: "100644", name: Buffer.from("f"), oid: hashObject("blob", blob) }]);
      const trees = [tree];

      for (let i = 0; i < levels; i++) {
        const oid = hashObject("tree", tree);

        tree = encodeTree([{ mode: "40000", name: Buffer.from("a"), oid }, { mode: "40000", name: Buffer.from("b"), oid }]);
        trees.push(tree);
      }

      const commit = encodeCommit({ tree: hashObject("tree", tree), parents: [], author: WHO, committer: WHO, message: "deep\n" });
      const objects: [keyof typeof PACK_KIND, Buffer][] = [["commit", commit], ...trees.map((t): [keyof typeof PACK_KIND, Buffer] => ["tree", t]), ["blob", blob]];
      const { value, blocks, work } = await checkedMoves(objects, [{ name: "refs/heads/main", expect: null, to: hashObject("commit", commit) }]);

      assert.ok(value.every((r) => r.ok));

      return { blocks, work };
    };

    const half = await push(15);
    const whole = await push(30);

    assert.ok(whole.blocks < 3 * half.blocks, `${half.blocks} blocks for 2^15 paths, ${whole.blocks} for 2^30`);
    assert.ok(whole.work > half.work && whole.work < 3 * half.work, `the Rust work is ${half.work} for 2^15 paths and ${whole.work} for 2^30`);
  });

  it("a fetch's selection over many paths to the same commits and trees reads each once: 2^30 paths cost twice what 2^15 do", { timeout: 120_000 }, async () => {
    /** Blocks run by a clone and an incremental fetch of a history of `levels` levels of two commits, each naming both of the level below, all of one tree that names one subtree twice at every level. */
    const fetched = async (levels: 15 | 30) => {
      const blob = Buffer.from("x\n");
      let tree = encodeTree([{ mode: "100644", name: Buffer.from("f"), oid: hashObject("blob", blob) }]);
      const objects: [keyof typeof PACK_KIND, Buffer][] = [["blob", blob], ["tree", tree]];

      for (let i = 0; i < levels; i++) {
        const oid = hashObject("tree", tree);

        tree = encodeTree([{ mode: "40000", name: Buffer.from("a"), oid }, { mode: "40000", name: Buffer.from("b"), oid }]);
        objects.push(["tree", tree]);
      }

      const root = hashObject("tree", tree);
      const commits: string[] = [];
      let below: string[] = [];

      for (let i = 0; i < levels; i++) {
        below = ["a", "b"].map((side) => {
          const c = encodeCommit({ tree: root, parents: below, author: WHO, committer: WHO, message: `${side} ${i}\n` });

          objects.push(["commit", c]);
          commits.push(hashObject("commit", c));

          return hashObject("commit", c);
        });
      }

      const sql = memorySql();
      const repo = await newRepo(sql);
      const [top = "", half = ""] = [below[0], commits[levels]];
      const pushed = await repo.receive(packOf(objects), [{ name: "refs/heads/main", expect: null, to: top }]);

      assert.ok(pushed.results.every((r) => r.ok));

      const { value, blocks } = await counted(async () => [(await fetchInto(repo, [top])).objects, (await fetchInto(repo, [top], [half])).objects]);

      // The clone: every commit but the other top, each tree and the blob. The fetch, from the
      // commit pushed after the first half: what is above it and beside it, and no tree.
      assert.deepEqual(value, { 15: [46, 14], 30: [91, 28] }[levels]);

      let work = 0;

      const select = rustSelected(selectsOf(addon), (n) => {
        work += n;
      });

      for (const common of [[], [half]]) {
        const plan = await select(dbOf(sql, fetchMeter()), [top], common, { includeTag: false, thin: false });

        try {
          for (const part of plan.parts()) void part;
        } finally {
          plan.close();
        }
      }

      return { blocks, work };
    };

    const half = await fetched(15);
    const whole = await fetched(30);

    assert.ok(whole.blocks < 3 * half.blocks, `${half.blocks} blocks for 2^15 paths, ${whole.blocks} for 2^30`);
    assert.ok(whole.work > half.work && whole.work < 3 * half.work, `the Rust work is ${half.work} for 2^15 paths and ${whole.work} for 2^30`);
  });

  it("a fetch's negotiation is linear: two unrelated histories whose dates lie, at two sizes", { timeout: 120_000 }, async () => {
    /** Blocks run by `have a`, `want b`, where a's NA commits are all newer than b's NB. */
    const negotiate = async (na: number, nb: number) => {
      const git = new Git();

      try {
        let script = "";

        for (const [branch, n, time, mark] of [["a", na, 4e9, 0], ["b", nb, 1000, 1e7]] as const) {
          for (let i = 1; i <= n; i++) script += `commit refs/heads/${branch}\nmark :${mark + i}\ncommitter t <t@t> ${time + i} +0000\ndata 2\n${i % 10}\n${i > 1 ? `from :${mark + i - 1}\n` : ""}\n`;
        }

        git.write(".git/work-input", script);
        git.runWithInputFile(".git/work-input", "fast-import", "--quiet");

        const [a, b] = [git.run("rev-parse", "a"), git.run("rev-parse", "b")];
        const sql = memorySql();
        const repo = await newRepo(sql);
        const pushed = await repo.receive(git.pack(["a", "b"], "--delta-base-offset"), [{ name: "refs/heads/a", expect: null, to: a }, { name: "refs/heads/b", expect: null, to: b }]);

        assert.ok(pushed.results.every((r) => r.ok));

        const { value: { value, work }, blocks } = await counted(() => reachWork(async () => fetchInto(repo, [b], await repo.have([a]), true)));

        assert.equal(value.objects, nb + 1, "b's commits and its one tree: nothing left out");
        // The have and the want are the refs themselves, so each of the fetch's two walks reads just the two refs.
        assert.equal(work, 4);

        return blocks;
      } finally {
        git.remove();
      }
    };

    const small = await negotiate(2000, 1000);
    const large = await negotiate(4000, 2000);

    // Twice the commits, about twice the work; a quadratic walk does four times.
    assert.ok(large < 2.6 * small, `${small} blocks, then ${large} for twice the commits`);
  });

  it("a fetch's walk for a want no ref reaches is linear: a deleted branch's commit below a history of merges, at two sizes", { timeout: 120_000 }, async () => {
    /** Blocks run by a fetch of `gone`, a deleted branch's commit, beside `n` commits each merging the two before it. */
    const walk = async (n: number) => {
      const git = new Git();

      try {
        let script = "";

        for (let i = 1; i <= n; i++) {
          script += `commit refs/heads/main\nmark :${i}\ncommitter t <t@t> ${1000 + i} +0000\ndata 2\n${i % 10}\n`;
          script += i > 1 ? `from :${i - 1}\n` : "";
          script += i > 2 ? `merge :${i - 2}\n` : "";
          script += "\n";
        }

        script += `commit refs/heads/gone\nmark :${n + 1}\ncommitter t <t@t> ${2000 + n} +0000\ndata 5\ngone\nfrom :${n}\n\n`;
        git.write(".git/work-input", script);
        git.runWithInputFile(".git/work-input", "fast-import", "--quiet");

        const [main, gone] = [git.run("rev-parse", "main"), git.run("rev-parse", "gone")];
        const sql = memorySql();
        const repo = await newRepo(sql);
        const pushed = await repo.receive(git.pack(["main", "gone"], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: main }, { name: "refs/heads/gone", expect: null, to: gone }]);

        assert.ok(pushed.results.every((r) => r.ok));
        await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

        const { value: { value, work }, blocks } = await counted(() => reachWork(() => fetchInto(repo, [gone]).then(() => "sent", (e: Error) => e.message)));

        assert.equal(value, `not our ref ${gone}`);

        return { blocks, work };
      } finally {
        git.remove();
      }
    };

    const small = await walk(1000);
    const large = await walk(2000);

    // Twice the commits, about twice the work; a walk that went down each path would double it each level.
    assert.ok(large.blocks < 2.6 * small.blocks, `${small.blocks} blocks, then ${large.blocks} for twice the commits`);
    // One tip, n commits and 2n - 3 parent lines.
    assert.deepEqual([small.work, large.work], [2998, 5998]);
  });

  it("gc's marking is linear: a history of commits each with a tree and a file of its own, beside a deleted branch, at two sizes", { timeout: 120_000 }, async () => {
    /** Blocks run by a gc of `n` such commits on main. */
    const gc = async (n: number) => {
      const git = new Git();

      try {
        let script = "";

        for (let i = 1; i <= n; i++) {
          script += `commit refs/heads/main\nmark :${i}\ncommitter t <t@t> ${1000 + i} +0000\ndata 2\n${i % 10}\n`;
          script += i > 1 ? `from :${i - 1}\n` : "";
          script += `M 644 inline f\ndata ${String(i).length}\n${i}\n\n`;
        }

        script += `commit refs/heads/gone\nmark :${n + 1}\ncommitter t <t@t> ${2000 + n} +0000\ndata 5\ngone\nfrom :${n}\nM 644 inline g\ndata 4\ngone\n\n`;
        git.write(".git/work-input", script);
        git.runWithInputFile(".git/work-input", "fast-import", "--quiet");

        const [main, gone] = [git.run("rev-parse", "main"), git.run("rev-parse", "gone")];
        const sql = memorySql();
        const repo = await newRepo(sql);
        const pushed = await repo.receive(git.pack(["main", "gone"], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: main }, { name: "refs/heads/gone", expect: null, to: gone }]);

        assert.ok(pushed.results.every((r) => r.ok));
        await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

        let work = 0;

        const mark = rustMark(walksOf(addon), (n) => {
          work += n;
        });

        const { value, blocks } = await counted(() => collectGarbage(sql, silent, mark));

        // The deleted branch's commit, its tree and its file.
        assert.equal(value.deleted, 3);

        return { blocks, work };
      } finally {
        git.remove();
      }
    };

    const small = await gc(1000);
    const large = await gc(2000);

    assert.ok(large.blocks < 2.6 * small.blocks, `${small.blocks} blocks, then ${large.blocks} for twice the commits`);
    // The walk costs 5n. It then gives one verdict per stored object, 3n + 3.
    assert.deepEqual([small.work, large.work], [5000 + 3003, 10_000 + 6003]);
  });

  it("the moves of one push share their walks, and each is still judged on its own", async () => {
    const { objects, tips: [bad = ""], tree } = brokenCommits(1, 3);
    const good = encodeCommit({ tree, parents: [], author: WHO, committer: WHO, message: "good\n" });
    const goodOid = hashObject("commit", good);
    const p = packOf([...objects, ["commit", good]]);

    for (const order of [["bad", "good"], ["good", "bad"]]) {
      const repo = await newRepo();
      const moves = order.map((which) => ({ name: `refs/heads/${which}`, expect: null, to: which === "bad" ? bad : goodOid }));
      const { results } = await repo.receive(p, moves);

      assert.deepEqual(results.map((r) => (r.ok ? "ok" : r.reason)), order.map((which) => (which === "bad" ? `missing commit ${"1".repeat(40)}` : "ok")), order.join(" "));
      assert.equal(await repo.readCommit(bad), null, "the refused commit stays in quarantine");
      assert.equal((await fetchInto(repo, [goodOid])).objects, 3, "the good branch's commit, tree and blob were published");
    }
  });
});
