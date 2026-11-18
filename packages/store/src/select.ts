// Which objects a fetch sends. First the negotiation: which of the client's haves we share, and
// whether the refs reach its wants. Then the commits the client lacks, and the trees and blobs it
// lacks beyond the trees of the commits it has at the border.
import type { Db, Sized } from "./db.js";
import { MAX_PEEL } from "./files.js";
import { SUBMODULE_MODE, TREE_MODE, parseCommit, rawEntries, tagTarget } from "./format/objects.js";
import { READ_BATCH, chunks } from "./sql.js";
import { inflate } from "./storage.js";

/**
 * How many of a request's `have` lines are looked at; the rest are ignored, as if the client
 * hadn't sent them, which costs it only a larger pack. git's client sends at most 32 a round
 * over a connection it keeps, more over stateless HTTP; 256 holds a client's usual recent commits.
 */
export const MAX_HAVES = 256;

/**
 * Of a fetch's `haves` (the door kept the first MAX_HAVES), the commits a ref reaches: our
 * common ground with the client. Looked up by id alone (no object is read), and no object no
 * ref reaches is acknowledged, so a client learns nothing of a refused push or a dropped branch.
 */
export async function commonCommits(d: Db, haves: string[]): Promise<string[]> {
  const stored = await d.published(haves, "commit");
  const commits = haves.filter((h) => stored.has(h));
  const found = await reached(d, commits);

  return commits.filter((c) => found.has(c));
}

/**
 * Which of `targets` the refs reach: a ref's own object, what an annotated tag there points at,
 * or a commit in their history. The refs are read a page at a time until every target is among
 * them, or all are read; then the walk reads commits and tags only, each taken from the meter's
 * `reach` before it is read, and stops once every target is found, or `reach` is spent. Each
 * statement is its own: a write waits for none of it.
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
      // A ref may name a blob: only commits and tags are read. Past `reach`, what is left counts
      // as unreachable.
      const sized = await d.sizes(part, { types: ["commit", "tag"] });
      const i = sized.findIndex((s) => !d.meter.take("reach", s.size));

      spent = i >= 0;

      for await (const o of d.objects(spent ? sized.slice(0, i) : sized)) {
        const named = o.type === "commit" ? parseCommit(inflate(o)).parents : [tagTarget(inflate(o)) ?? ""];

        for (const n of named) {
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

/**
 * The first of `wants` no ref reaches, if any (trees and blobs are wanted only through their
 * commits). One that isn't stored out of quarantine is found by one lookup, with no walk.
 */
export async function unreachable(d: Db, wants: string[]): Promise<string | undefined> {
  const published = await d.published([...new Set(wants)]);
  const absent = wants.find((w) => !published.has(w));

  if (absent !== undefined) return absent;

  const found = await reached(d, wants);

  return wants.find((w) => !found.has(w));
}

/** Visits trees breadth-first; `visit` returns false to skip an object (and a tree's contents). */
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

export interface Selection {
  oids: string[];
  /** Trees and blobs the client has: possible bases of a thin pack. */
  known: Set<string>;
}

/** A commit the walk read: its parents, its tree and its committer time. */
interface Read {
  parents: string[];
  tree: string;
  time: number;
}

/** The seconds of a committer line (`name <email> 1700000000 +0100`); 0 if it has none. */
const timeOf = (committer: string) => Number(committer.split(" ").at(-2)) || 0;

/**
 * The commits `wants` reach that the client doesn't have, walked from the wants and from the
 * `common` commits at once, a level of each a round, each commit read once. Reaching a commit
 * from `common` marks it had, and every commit already read below it, so the walk from the wants
 * stops where it meets the client's history, as git's does. Once the wants' walk ends, the
 * client's goes on only while it is newer than the oldest commit about to be sent: below that it
 * can reach none of them, unless their times lie, as git's walk judges by commit times too.
 * Had is only ever what `common` reaches; a commit the walks stop before telling apart is sent
 * though the client may have it, which costs only bytes.
 */
async function walkCommits(d: Db, wants: string[], common: string[]) {
  const commits = new Map<string, Read>();
  const had = new Set<string>();
  // Objects the walk from the wants met, in order, each once: commits, tags, trees, blobs.
  const met = new Map<string, Sized["type"]>();
  let haveNext: string[] = [];

  /** Marks `oid` and what it reaches had: in memory through commits read, the first unread ones read next round. */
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

  /** The time of the oldest commit the wants reached that isn't had; undefined for none. */
  const oldestSent = () => {
    let t: number | undefined;

    for (const [oid, type] of met) if (type === "commit" && !had.has(oid)) t = Math.min(t ?? Infinity, commits.get(oid)?.time ?? 0);

    return t;
  };

  let wantNext = wants;
  const tagOf = new Map<string, string | null>();
  const types = new Map<string, Sized["type"]>();

  for (;;) {
    // Each once: a commit two children name would otherwise double what is under it each level.
    const wantRound = [...new Set(wantNext)].filter((o) => !had.has(o) && !met.has(o));
    const oldest = wantRound.length ? -Infinity : oldestSent();
    const haveRound = oldest === undefined ? [] : haveNext;

    if (!wantRound.length && !haveRound.length) break;

    let unread = [...new Set([...haveRound, ...wantRound])].filter((o) => !commits.has(o));

    // With nothing of the client's to stop at (a clone), the wants' whole history is sent: the
    // parents index names it in one query, so it is read a batch at a time, not a level.
    if (!had.size && unread.length) unread = (await d.ancestors(unread)).filter((o) => !commits.has(o));

    haveNext = [];

    for (const part of chunks(unread, READ_BATCH)) {
      const sized = await d.sizes(part, { bodies: "nonblob" });

      for (const s of sized) types.set(s.oid, s.type);

      for await (const o of d.objects(sized.filter((s) => s.type === "commit" || s.type === "tag"))) {
        if (o.type === "tag") tagOf.set(o.oid, tagTarget(inflate(o)));
        else {
          const c = parseCommit(inflate(o));

          commits.set(o.oid, { parents: c.parents, tree: c.tree, time: timeOf(c.committer) });
        }
      }
    }

    if (oldest !== undefined && !wantRound.length && haveRound.every((c) => (commits.get(c)?.time ?? 0) < oldest)) break;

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

/**
 * The objects reachable from `wants` that the client doesn't have: commits not reachable from
 * the common `haves`, and trees and blobs not already in the trees of the commits at that border.
 * Trees are walked after the commits; nothing is read but commits, tags and trees, a run at a time.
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

  // A tree is a root of the tree walk below; a commit's tree is one too; a blob is sent as it is.
  const roots: string[] = [];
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

  for await (const o of d.eachObject(unreadBorder, ["commit"])) borderTrees.push(parseCommit(inflate(o)).tree);

  await walkTrees(d, borderTrees, (oid) => {
    if (known.has(oid)) return false;

    known.add(oid);

    return true;
  });
  await walkTrees(d, roots.filter((t) => !known.has(t)), (oid) => !known.has(oid) && add(oid));

  return { oids: list, known };
}

/**
 * git's auto-follow (include-tag): every annotated tag a tag ref reaches through tags of tags,
 * the inner ones too, whose chain ends at an object in `oids`, and that isn't in it yet. Read a
 * level of the chains at a time; the result doesn't depend on the refs' order.
 */
export async function followTags(d: Db, oids: string[]): Promise<string[]> {
  const sent = new Set(oids);
  const target = new Map<string, string>();
  const tips = new Set<string>();

  for await (const page of d.refPages("refs/tags/")) for (const r of page) tips.add(r.oid);

  let frontier = [...tips];

  for (let depth = 0; frontier.length && depth < MAX_PEEL; depth++) {
    const next: string[] = [];

    for await (const o of d.eachObject(frontier, ["tag"])) {
      const t = tagTarget(inflate(o));

      if (t === null || target.has(o.oid)) continue;

      target.set(o.oid, t);
      next.push(t);
    }

    frontier = next.filter((t) => !target.has(t));
  }

  /** Where a tag's chain ends, or undefined past MAX_PEEL. */
  const peeled = (tag: string): string | undefined => {
    let at: string | undefined = tag;

    for (let i = 0; at !== undefined && target.has(at); i++) at = i < MAX_PEEL ? target.get(at) : undefined;

    return at;
  };

  const out: string[] = [];

  for (const tag of target.keys()) {
    const end = peeled(tag);

    if (end !== undefined && sent.has(end) && !sent.has(tag)) out.push(tag);
  }

  for (const t of out) sent.add(t);

  return out;
}
