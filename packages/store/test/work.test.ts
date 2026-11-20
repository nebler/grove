// What hostile input makes grove do, counted as work rather than timed (design.md, invariant 5):
// the blocks of grove-store's code a request runs, as V8's precise coverage counts them. A loop's
// body counts once a turn, so work that grows faster than its input shows here at any load. What
// the Rust does V8 cannot count: where a walk runs in the Rust (GROVE_FORMAT=rust or both), its own
// count of its work (`walkWork` for a fetch's, `markWork` for gc's, the core's `Reach::work`) is
// held to the same bound.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { Session } from "node:inspector/promises";
import { deflateSync } from "node:zlib";
import { encodeCommit, encodeTree, hashObject } from "../src/format/objects.js";
import { markWork, modeOf, walkWork } from "../src/format/switch.js";
import { Git } from "./oracle.js";
import { entryHead, pack } from "./packs.js";
import { fetchInto, newRepo } from "./repos.js";

const WHO = "t <t@t> 0 +0000";

// Whether a fetch's want/have walk and gc's marking run in the Rust, where V8 cannot count them.
const RUST = modeOf(process.env.GROVE_FORMAT) !== "ts";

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

describe("work per byte of hostile input", () => {
  it("a push's check walks each object once: 1,000 refused ref commands on one tree of 20,000 entries cost about what one does", { timeout: 120_000 }, async () => {
    const { objects, tips } = brokenCommits(1000, 20_000);
    const p = packOf(objects);

    const push = async (n: number) => {
      const repo = await newRepo();
      const { value, blocks } = await counted(() => repo.receive(p, tips.slice(0, n).map((to, i) => ({ name: `refs/heads/b${i}`, expect: null, to }))));

      assert.equal(value.results.length, n);
      assert.ok(value.results.every((r) => !r.ok));

      return blocks;
    };

    const one = await push(1);
    const many = await push(1000);

    // Each command beyond the first costs its ref's lookups, not another walk of the tree.
    assert.ok(many < 2 * one, `${one} blocks for 1 command, ${many} for 1,000`);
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

        git.bytes(Buffer.from(script), "fast-import", "--quiet");

        const [a, b] = [git.run("rev-parse", "a"), git.run("rev-parse", "b")];
        const repo = await newRepo();
        const pushed = await repo.receive(git.pack(["a", "b"], "--delta-base-offset"), [{ name: "refs/heads/a", expect: null, to: a }, { name: "refs/heads/b", expect: null, to: b }]);

        assert.ok(pushed.results.every((r) => r.ok));

        const before = walkWork();
        const { value, blocks } = await counted(async () => fetchInto(repo, [b], await repo.have([a]), true));

        assert.equal(value.objects, nb + 1, "b's commits and its one tree: nothing left out");
        // The have and the want are the refs' own: each walk takes the two refs and reads no commit.
        assert.equal(walkWork() - before, RUST ? 4 : 0);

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
    /** Blocks run, and the Rust's walk's work, by a fetch of `gone`, a deleted branch's commit, beside `n` commits each merging the two before it. */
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
        git.bytes(Buffer.from(script), "fast-import", "--quiet");

        const [main, gone] = [git.run("rev-parse", "main"), git.run("rev-parse", "gone")];
        const repo = await newRepo();
        const pushed = await repo.receive(git.pack(["main", "gone"], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: main }, { name: "refs/heads/gone", expect: null, to: gone }]);

        assert.ok(pushed.results.every((r) => r.ok));
        await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

        const before = walkWork();
        const { value, blocks } = await counted(async () => fetchInto(repo, [gone]).then(() => "sent", (e: Error) => e.message));

        assert.equal(value, `not our ref ${gone}`);

        return { blocks, work: walkWork() - before };
      } finally {
        git.remove();
      }
    };

    const small = await walk(1000);
    const large = await walk(2000);

    // Twice the commits, about twice the work; a walk that went down each path would double it each level.
    assert.ok(large.blocks < 2.6 * small.blocks, `${small.blocks} blocks, then ${large.blocks} for twice the commits`);

    // The Rust's: one ref, each commit answered once, and each parent line read once (none for the
    // first commit, one for the second, two for each after): 1 + 1,000 + 1,997, and 1 + 2,000 + 3,997.
    assert.deepEqual([small.work, large.work], RUST ? [2998, 5998] : [0, 0]);
  });

  it("gc's marking is linear: a history of commits each with a tree and a file of its own, beside a deleted branch, at two sizes", { timeout: 120_000 }, async () => {
    /** Blocks run, and the Rust's marking's work, by a gc of `n` such commits on main. */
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
        git.bytes(Buffer.from(script), "fast-import", "--quiet");

        const [main, gone] = [git.run("rev-parse", "main"), git.run("rev-parse", "gone")];
        const repo = await newRepo();
        const pushed = await repo.receive(git.pack(["main", "gone"], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: main }, { name: "refs/heads/gone", expect: null, to: gone }]);

        assert.ok(pushed.results.every((r) => r.ok));
        await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);

        const before = markWork();
        const { value, blocks } = await counted(() => repo.gc());

        // The deleted branch's commit, its tree and its file.
        assert.equal("deleted" in value && value.deleted, 3);

        return { blocks, work: markWork() - before };
      } finally {
        git.remove();
      }
    };

    const small = await gc(1000);
    const large = await gc(2000);

    assert.ok(large.blocks < 2.6 * small.blocks, `${small.blocks} blocks, then ${large.blocks} for twice the commits`);

    // The Rust's: one ref; each commit and each tree answered once; each commit's tree and parent
    // line read (no parent for the first) and each tree's one file: 1 + 2n + (2n - 1) + n. Then
    // one verdict for each stored object, n of each type and the deleted branch's three: 3n + 3.
    // The count holds the marking to reading nothing twice and asking of no object twice; what a
    // verdict costs inside the core (one lookup in the walk's set) it does not see: the core's
    // benchmark of that set does (scripts/bench-idmap.sh).
    assert.deepEqual([small.work, large.work], RUST ? [5000 + 3003, 10_000 + 6003] : [0, 0]);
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
