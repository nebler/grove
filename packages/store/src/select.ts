// Which objects a fetch sends: the commits the client lacks, and the trees and blobs it lacks
// beyond the trees of the commits it has at the border.
import { parseCommit, parseTree, tagTarget } from "./format/objects.js";
import { type Sql, inBatches, marks } from "./sql.js";
import { getMany, getRefs, inflate } from "./storage.js";

/**
 * How many of a request's `have` lines are looked at; the rest are ignored, as if the client
 * hadn't sent them, which costs it only a larger pack. git's client sends at most 32 a round
 * over a connection it keeps, more over stateless HTTP; 256 holds a client's usual recent commits.
 */
export const MAX_HAVES = 256;

/**
 * Of a fetch's `haves`, the first MAX_HAVES (without repeats), the commits a ref reaches: our
 * common ground with the client. Looked up by id alone (no object is read), and no object no
 * ref reaches is acknowledged, so a client learns nothing of a refused push or a dropped branch.
 */
export async function commonCommits(d: Sql, haves: string[]): Promise<string[]> {
  const asked = [...new Set(haves)].slice(0, MAX_HAVES);
  const commits: string[] = [];

  await inBatches(asked, async (part) => {
    const rows = await d.execute<{ oid: string }>(
      `SELECT oid FROM objects WHERE type = 'commit' AND oid IN (${marks(part.length)}) AND oid NOT IN (SELECT oid FROM quarantine)`, ...part);

    for (const r of rows) commits.push(r.oid);
  });

  const found = await reached(d, commits);

  return commits.filter((c) => found.has(c));
}

/** Every commit the client has: the common haves and their ancestors. */
async function commitsHad(d: Sql, common: string[]): Promise<Set<string>> {
  const have = new Set<string>();
  let frontier = common;

  while (frontier.length) {
    const objs = await getMany(d, frontier.filter((o) => !have.has(o)), ["commit"]);
    const next: string[] = [];

    for (const [oid, o] of objs) {
      if (have.has(oid)) continue;

      have.add(oid);

      // A loop, not push(...): a commit's parents can outnumber what a call takes as arguments.
      for (const p of parseCommit(inflate(o)).parents) next.push(p);
    }

    frontier = next;
  }

  return have;
}

/** Visits trees breadth-first; `visit` returns false to skip an object (and a tree's contents). */
async function walkTrees(d: Sql, roots: string[], visit: (oid: string) => boolean) {
  let frontier = roots.filter(visit);

  while (frontier.length) {
    const objs = await getMany(d, frontier);
    const next: string[] = [];

    for (const o of objs.values()) {
      for (const e of parseTree(inflate(o))) {
        if (e.mode === "160000" || !visit(e.oid)) continue;

        if (e.mode === "40000") next.push(e.oid);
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

/**
 * The objects reachable from `wants` that the client doesn't have: commits not reachable from
 * the common `haves`, and trees and blobs not already in the trees of the commits at that border.
 */
export async function selectObjects(d: Sql, wants: string[], common: string[]): Promise<Selection> {
  const have = await commitsHad(d, common);
  const list: string[] = [];
  const seen = new Set<string>();

  const add = (o: string) => {
    if (seen.has(o)) return false;

    seen.add(o);
    list.push(o);

    return true;
  };

  const roots: string[] = [];
  const border = new Set<string>();
  let frontier = wants;

  while (frontier.length) {
    const objs = await getMany(d, frontier.filter((o) => !seen.has(o) && !have.has(o)));
    const next: string[] = [];

    for (const [oid, o] of objs) {
      if (o.type === "tree") {
        roots.push(oid);
        continue;
      }

      if (!add(oid)) continue;

      if (o.type === "tag") {
        const target = tagTarget(inflate(o));

        if (target) next.push(target);
      } else if (o.type === "commit") {
        const cm = parseCommit(inflate(o));

        roots.push(cm.tree);

        for (const p of cm.parents) {
          if (have.has(p)) border.add(p);
          else next.push(p);
        }
      }
    }

    frontier = next;
  }

  const known = new Set<string>();
  const borderTrees = [...(await getMany(d, [...border])).values()].map((o) => parseCommit(inflate(o)).tree);

  await walkTrees(d, borderTrees, (oid) => {
    if (known.has(oid)) return false;

    known.add(oid);

    return true;
  });
  await walkTrees(d, roots.filter((t) => !known.has(t)), (oid) => !known.has(oid) && add(oid));

  return { oids: list, known };
}

/** Annotated tags (from refs) pointing at objects in `oids` that aren't in it yet: git's auto-follow. */
export async function followTags(d: Sql, oids: string[]): Promise<string[]> {
  const sent = new Set(oids);
  const tagRefs = [...(await getRefs(d))].flatMap(([n, o]) => (n.startsWith("refs/tags/") ? [o] : []));
  const out: string[] = [];

  for (const [oid, o] of await getMany(d, tagRefs, ["tag"])) {
    const target = tagTarget(inflate(o));

    if (target && sent.has(target) && !sent.has(oid)) {
      out.push(oid);
      sent.add(oid);
    }
  }

  return out;
}

/**
 * Which of `targets` the refs reach: a ref's own object, what an annotated tag there points at,
 * or a commit in their history. The walk reads commits and tags only, and stops once every
 * target is found.
 */
async function reached(d: Sql, targets: string[]): Promise<Set<string>> {
  const tips = [...(await getRefs(d)).values()];
  const seen = new Set(tips);
  const left = new Set(targets.filter((w) => !seen.has(w)));
  let frontier = tips;

  while (left.size && frontier.length) {
    const next: string[] = [];

    // A ref may name a blob: only commits and tags are read.
    for (const [, o] of await getMany(d, frontier, ["commit", "tag"])) {
      const named = o.type === "commit" ? parseCommit(inflate(o)).parents : o.type === "tag" ? [tagTarget(inflate(o)) ?? ""] : [];

      for (const n of named) {
        if (!n || seen.has(n)) continue;

        seen.add(n);
        left.delete(n);
        next.push(n);
      }
    }

    frontier = next;
  }

  return new Set(targets.filter((t) => !left.has(t)));
}

/** The first of `wants` no ref reaches, if any (trees and blobs are wanted only through their commits). */
export async function unreachable(d: Sql, wants: string[]): Promise<string | undefined> {
  const found = await reached(d, wants);

  return wants.find((w) => !found.has(w));
}
