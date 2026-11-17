// Which objects a fetch sends: the commits the client lacks, and the trees and blobs it lacks
// beyond the trees of the commits it has at the border.
import type { Budget } from "./budget.js";
import { MAX_PEEL } from "./files.js";
import { SUBMODULE_MODE, TREE_MODE, parseCommit, rawEntries, tagTarget } from "./format/objects.js";
import { type Sized, eachObject, readObjects, sizesOf } from "./reads.js";
import { READ_BATCH, type Sql, chunks } from "./sql.js";
import { inflate, refPages } from "./storage.js";

/** Every commit the client has: the common haves and their ancestors. */
async function commitsHad(d: Sql, common: string[], budget: Budget): Promise<Set<string>> {
  const have = new Set<string>();
  let frontier = common;

  while (frontier.length) {
    const next: string[] = [];

    for await (const o of eachObject(d, frontier.filter((c) => !have.has(c)), budget, ["commit"])) {
      if (have.has(o.oid)) continue;

      have.add(o.oid);

      // A loop, not push(...): a commit's parents can outnumber what a call takes as arguments.
      for (const p of parseCommit(inflate(o)).parents) next.push(p);
    }

    frontier = next;
  }

  return have;
}

/** Visits trees breadth-first; `visit` returns false to skip an object (and a tree's contents). */
async function walkTrees(d: Sql, roots: string[], budget: Budget, visit: (oid: string) => boolean) {
  let frontier = roots.filter(visit);

  while (frontier.length) {
    const next: string[] = [];

    for await (const o of eachObject(d, frontier, budget)) {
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

/**
 * The objects reachable from `wants` that the client doesn't have: commits not reachable from
 * the common `haves`, and trees and blobs not already in the trees of the commits at that border.
 * Trees are walked after the commits; nothing is read but commits, tags and trees, a run at a time.
 */
export async function selectObjects(d: Sql, wants: string[], common: string[], budget: Budget): Promise<Selection> {
  const have = await commitsHad(d, common, budget);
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
    const next: string[] = [];

    for (const part of chunks(frontier.filter((o) => !seen.has(o) && !have.has(o)), READ_BATCH)) {
      const toRead: Sized[] = [];

      // A tree is a root of the tree walk below, read there; a blob is sent as it is.
      for (const s of await sizesOf(d, part, budget, { bodies: "nonblob" })) {
        if (s.type === "tree") roots.push(s.oid);
        else if (add(s.oid) && s.type !== "blob") toRead.push(s);
      }

      for await (const o of readObjects(d, toRead, budget)) {
        if (o.type === "tag") {
          const target = tagTarget(inflate(o));

          if (target) next.push(target);
        } else {
          const cm = parseCommit(inflate(o));

          roots.push(cm.tree);

          for (const p of cm.parents) {
            if (have.has(p)) border.add(p);
            else next.push(p);
          }
        }
      }
    }

    frontier = next;
  }

  const known = new Set<string>();
  const borderTrees: string[] = [];

  for await (const o of eachObject(d, [...border], budget, ["commit"])) borderTrees.push(parseCommit(inflate(o)).tree);

  await walkTrees(d, borderTrees, budget, (oid) => {
    if (known.has(oid)) return false;

    known.add(oid);

    return true;
  });
  await walkTrees(d, roots.filter((t) => !known.has(t)), budget, (oid) => !known.has(oid) && add(oid));

  return { oids: list, known };
}

/**
 * git's auto-follow (include-tag): every annotated tag a tag ref reaches through tags of tags,
 * the inner ones too, whose chain ends at an object in `oids`, and that isn't in it yet. Read a
 * level of the chains at a time; the result doesn't depend on the refs' order.
 */
export async function followTags(d: Sql, oids: string[], budget: Budget): Promise<string[]> {
  const sent = new Set(oids);
  const target = new Map<string, string>();
  const tips = new Set<string>();

  for await (const page of refPages(d, budget, "refs/tags/")) for (const r of page) tips.add(r.oid);

  let frontier = [...tips];

  for (let depth = 0; frontier.length && depth < MAX_PEEL; depth++) {
    const next: string[] = [];

    for await (const o of eachObject(d, frontier, budget, ["tag"])) {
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
