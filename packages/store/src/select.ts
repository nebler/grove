// Which objects a fetch sends, in the order a fetch asks:
//   1. `commonCommits`: which of the client's haves we share (the negotiation's acknowledgments).
//   2. `unreachable`: a want no ref reaches is refused, as git's "not our ref".
//   3. `selectObjects`: the commits the wants reach that the client lacks, then the trees and
//      blobs of those commits that aren't in the trees of the commits it has at the border.
//   4. `followTags` (include-tag): annotated tags of what is sent.
// send.ts then writes the pack. Every walk here reads commits, tags and trees a batch of ids at a
// time through db.ts, never a blob, and each read is charged to the fetch's meter.
import type { Db, Sized } from "./db.js";
import { MAX_PEEL } from "./files.js";
import { SUBMODULE_MODE, TREE_MODE, parseCommit, rawEntries, tagTarget } from "./format/objects.js";
import { READ_BATCH, chunks } from "./sql.js";
import { inflate } from "./storage.js";

/**
 * How many of a request's `have` lines are looked at. The rest are ignored, as if the client
 * hadn't sent them, which costs it only a larger pack. git's client sends 32 a round over a
 * connection it keeps and more over stateless HTTP; 256 holds a client's usual recent commits.
 */
export const MAX_HAVES = 256;

/**
 * Of a fetch's `haves` (the first MAX_HAVES), the commits a ref reaches: what we have in common
 * with the client. Only an object a ref reaches is acknowledged, so a client learns nothing of a
 * refused push or a deleted branch.
 */
export async function commonCommits(d: Db, haves: string[]): Promise<string[]> {
  const stored = await d.publishedCommits(haves);
  const commits = haves.filter((h) => stored.has(h));
  const found = await reached(d, commits);

  return commits.filter((c) => found.has(c));
}

/**
 * The first of `wants` no ref reaches, if any. A want that isn't stored out of quarantine costs
 * one lookup and no walk. A tree or a blob counts only as a ref's own object or a tag's target:
 * the walk reads commits and tags, so one inside a reachable commit's tree is refused.
 */
export async function unreachable(d: Db, wants: string[]): Promise<string | undefined> {
  const published = await d.published([...new Set(wants)]);
  const absent = wants.find((w) => !published.has(w));

  if (absent !== undefined) return absent;

  const found = await reached(d, wants);

  return wants.find((w) => !found.has(w));
}

/**
 * Which of `targets` the refs reach: a ref's own object, what an annotated tag points at, or a
 * commit in their history. The refs are read a page at a time, stopping once every target is
 * among them. Then the walk reads commits and tags only, each charged to the meter's `reach`
 * before it is read, and stops when every target is found or `reach` is spent: past it, what is
 * left counts as unreachable. A deleted branch's commit would otherwise cost a walk of the whole
 * history. No statement here is in a transaction, so no write waits for the walk.
 */
async function reached(d: Db, targets: string[]): Promise<Set<string>> {
  const left = new Set(targets);

  if (!left.size) return left;

  const seen = new Set<string>();
  let frontier: string[] = [];
  let spent = false;

  for await (const page of d.refPages()) {
    for (const { oid } of page) {
      if (seen.has(oid)) continue;

      seen.add(oid);
      left.delete(oid);
      frontier.push(oid);
    }

    if (!left.size) break;
  }

  while (left.size && frontier.length && !spent) {
    const next: string[] = [];

    for (const part of chunks(frontier, READ_BATCH)) {
      // A ref may name a tree or a blob: only commits and tags are read.
      const found = await d.lookUpCommitsAndTags(part);
      const i = found.findIndex((s) => !d.meter.take("reach", s.size));

      spent = i >= 0;

      for await (const o of d.objects(spent ? found.slice(0, i) : found)) {
        const pointsAt = o.type === "commit" ? parseCommit(inflate(o)).parents : [tagTarget(inflate(o)) ?? ""];

        for (const n of pointsAt) {
          if (!n || seen.has(n)) continue;

          seen.add(n);
          left.delete(n);
          next.push(n);
        }
      }

      if (spent) break;
    }

    frontier = next;
  }

  return new Set(targets.filter((t) => !left.has(t)));
}

export interface Selection {
  oids: string[];
  /** Trees and blobs the client has: what a thin pack's deltas may use as bases. */
  known: Set<string>;
}

/**
 * The objects reachable from `wants` that the client doesn't have: the commits no `common` commit
 * reaches, and the trees and blobs not already in the trees of the commits at that border. The
 * commits are walked first, then the trees.
 */
export async function selectObjects(d: Db, wants: string[], common: string[]): Promise<Selection> {
  const { commits, had, met } = await walkCommits(d, wants, common);
  const list: string[] = [];
  const seen = new Set<string>();

  const add = (o: string) => {
    if (seen.has(o)) return false;

    seen.add(o);
    list.push(o);

    return true;
  };

  // The trees to walk: each sent commit's, and any tree wanted (through a tag). A blob wanted is sent as it is.
  const roots: string[] = [];
  // Commits the client has whose children are sent: their trees are what it has.
  const border = new Set<string>();

  for (const [oid, type] of met) {
    if (had.has(oid)) continue;

    if (type === "tree") roots.push(oid);
    else if (add(oid) && type === "commit") {
      const c = commits.get(oid);

      if (!c) continue;

      roots.push(c.tree);

      for (const p of c.parents) if (had.has(p)) border.add(p);
    }
  }

  const known = new Set<string>();
  const borderTrees = [...border].flatMap((c) => commits.get(c)?.tree ?? []);
  const unreadBorder = [...border].filter((c) => !commits.has(c));

  for await (const o of d.eachOfType(unreadBorder, "commit")) borderTrees.push(parseCommit(inflate(o)).tree);

  await walkTrees(d, borderTrees, (oid) => {
    if (known.has(oid)) return false;

    known.add(oid);

    return true;
  });
  await walkTrees(d, roots.filter((t) => !known.has(t)), (oid) => !known.has(oid) && add(oid));

  return { oids: list, known };
}

/** A commit the walk read: its parents, its tree and its committer time. */
interface ReadCommit {
  parents: string[];
  tree: string;
  time: number;
}

/** The seconds of a committer line (`name <email> 1700000000 +0100`); 0 if it has none. */
const timeOf = (committer: string) => Number(committer.split(" ").at(-2)) || 0;

/**
 * Walks two histories at once, a level of each per round, reading each commit once: down from
 * the wants (what may be sent) and down from the `common` commits (what the client has, `had`).
 * A commit the client's walk reaches is marked had, and so is everything already read below it,
 * so the wants' walk stops where it meets the client's history, as git's does.
 *
 * Once the wants' walk ends, the client's goes on only while its commits are newer than the
 * oldest commit about to be sent: an older commit can't reach a newer one unless the commit times
 * lie, and git's walk trusts them too. A commit sent though the client has it costs only bytes;
 * a commit is marked had only when `common` reaches it, so nothing the client lacks is left out.
 *
 * With no common commit (a clone) there is nothing to meet: the whole history of the wants is
 * named by one query of the parents index and read a batch at a time.
 */
async function walkCommits(d: Db, wants: string[], common: string[]) {
  const commits = new Map<string, ReadCommit>();
  const had = new Set<string>();
  // What the wants' walk met, in order, each once: commits, tags, and the trees and blobs tags name.
  const met = new Map<string, Sized["type"]>();
  let haveNext: string[] = [];

  /** Marks `oid` and what it reaches had: through the commits read so far, and the first unread ones are read next round. */
  const markHad = (oid: string) => {
    const stack = [oid];

    for (let c = stack.pop(); c !== undefined; c = stack.pop()) {
      if (had.has(c)) continue;

      had.add(c);

      const r = commits.get(c);

      if (r) for (const p of r.parents) stack.push(p);
      else haveNext.push(c);
    }
  };

  for (const c of common) markHad(c);

  /** The committer time of the oldest commit the wants reached that isn't had; undefined for none. */
  const oldestSent = () => {
    let t: number | undefined;

    for (const [oid, type] of met) if (type === "commit" && !had.has(oid)) t = Math.min(t ?? Infinity, commits.get(oid)?.time ?? 0);

    return t;
  };

  let wantNext = wants;
  const tagOf = new Map<string, string | null>();
  const types = new Map<string, Sized["type"]>();
  // When the wants' walk ends: the oldest commit to be sent, then. Taken once, not each round:
  // later rounds only mark more commits had, so the oldest of the rest is never older, and this
  // one is a safe bound (the client's walk may go a little further than it must).
  let wantsEnded = false;
  let oldest: number | undefined;

  for (;;) {
    // Each once: a commit two children name would otherwise double what is under it each level.
    const wantRound = [...new Set(wantNext)].filter((o) => !had.has(o) && !met.has(o));

    if (!wantRound.length && !wantsEnded) {
      wantsEnded = true;
      oldest = oldestSent();
    }

    const haveRound = wantsEnded && oldest === undefined ? [] : haveNext;

    if (!wantRound.length && !haveRound.length) break;

    let unread = [...new Set([...haveRound, ...wantRound])].filter((o) => !commits.has(o));

    if (!had.size && unread.length) unread = (await d.ancestors(unread)).filter((o) => !commits.has(o));

    haveNext = [];

    for (const part of chunks(unread, READ_BATCH)) {
      const found = await d.lookUp(part);

      for (const s of found) types.set(s.oid, s.type);

      for await (const o of d.objects(found.filter((s) => s.type === "commit" || s.type === "tag"))) {
        if (o.type === "tag") tagOf.set(o.oid, tagTarget(inflate(o)));
        else {
          const c = parseCommit(inflate(o));

          commits.set(o.oid, { parents: c.parents, tree: c.tree, time: timeOf(c.committer) });
        }
      }
    }

    // Only the client's walk is left, and it is now older than anything to be sent.
    const bound = oldest;

    if (wantsEnded && bound !== undefined && haveRound.every((c) => (commits.get(c)?.time ?? 0) < bound)) break;

    // The client's side first, so a commit both walks reached this round counts as had.
    for (const c of haveRound) for (const p of commits.get(c)?.parents ?? []) markHad(p);

    wantNext = [];

    for (const o of wantRound) {
      if (had.has(o)) continue;

      const type = commits.has(o) ? "commit" : types.get(o);

      if (type === undefined) continue;

      met.set(o, type);

      const target = tagOf.get(o);

      if (type === "commit") for (const p of commits.get(o)?.parents ?? []) wantNext.push(p);
      else if (type === "tag" && target) wantNext.push(target);
    }
  }

  return { commits, had, met };
}

/** Visits trees breadth first; `visit` returns false to skip an object, and a tree's contents with it. */
async function walkTrees(d: Db, roots: string[], visit: (oid: string) => boolean) {
  let frontier = roots.filter(visit);

  while (frontier.length) {
    const next: string[] = [];

    for await (const o of d.eachObject(frontier)) {
      for (const e of rawEntries(inflate(o))) {
        if (e.mode === SUBMODULE_MODE || !visit(e.oid)) continue;

        if (e.mode === TREE_MODE) next.push(e.oid);
      }
    }

    frontier = next;
  }
}

/**
 * git's include-tag: every annotated tag that a tag ref reaches through tags of tags (the inner
 * ones too), whose chain ends at an object in `oids`, and that isn't in it yet. The chains are
 * read a level at a time, so the result doesn't depend on the refs' order.
 */
export async function followTags(d: Db, oids: string[]): Promise<string[]> {
  const sent = new Set(oids);
  const target = new Map<string, string>();
  const tips = new Set<string>();

  for await (const page of d.refPages("refs/tags/")) for (const r of page) tips.add(r.oid);

  let frontier = [...tips];

  for (let depth = 0; frontier.length && depth < MAX_PEEL; depth++) {
    const next: string[] = [];

    for await (const o of d.eachOfType(frontier, "tag")) {
      const t = tagTarget(inflate(o));

      if (t === null || target.has(o.oid)) continue;

      target.set(o.oid, t);
      next.push(t);
    }

    frontier = next.filter((t) => !target.has(t));
  }

  /** Where a tag's chain ends; undefined past MAX_PEEL. */
  const peeled = (tag: string): string | undefined => {
    let at = tag;

    for (let depth = 0; depth < MAX_PEEL; depth++) {
      const next = target.get(at);

      if (next === undefined) return at;

      at = next;
    }

    return target.has(at) ? undefined : at;
  };

  const out: string[] = [];

  for (const tag of target.keys()) {
    const end = peeled(tag);

    if (end !== undefined && sent.has(end) && !sent.has(tag)) out.push(tag);
  }

  return out;
}
