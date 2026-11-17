// The file API's reads of history: commits along a branch, the paths two commits differ in,
// and single objects by id.
import { commitAt, pathOf, readCommitObject, resolve } from "./files.js";
import { type Commit, type ObjectType, tagTarget } from "./format/objects.js";
import type { Sql } from "./sql.js";
import { getPublished } from "./storage.js";
import { diffTrees } from "./trees.js";

export interface CommitInfo {
  oid: string;
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

export interface Change {
  path: string;
  status: "added" | "deleted" | "modified";
}

export function commitInfo(oid: string, c: Commit): CommitInfo {
  return { oid, tree: c.tree, parents: c.parents, author: c.author, committer: c.committer, message: c.message };
}

/** Commits from `ref` back along first parents, newest first. */
export async function log(d: Sql, ref: string, opts: { limit?: number; offset?: number }): Promise<CommitInfo[]> {
  const limit = opts.limit ?? 20;
  const skip = opts.offset ?? 0;
  const out: CommitInfo[] = [];
  let at = await resolve(d, ref);

  for (let i = 0; at && out.length < limit; i++) {
    const c = await readCommitObject(d, at);

    if (!c) break;

    if (i >= skip) out.push(commitInfo(at, c));

    at = c.parents[0] ?? null;
  }

  return out;
}

/** The paths that differ between two commits (or refs), sorted; LimitError past MAX_DIFF_ENTRIES (trees.ts). */
export async function diff(d: Sql, from: string, to: string): Promise<Change[]> {
  const [a, b] = await Promise.all([commitAt(d, from), commitAt(d, to)]);
  const changes = await diffTrees(d, a.commit.tree, b.commit.tree);

  return changes.map((c) => ({ path: pathOf(c.path), status: c.status })).toSorted((x, y) => (x.path < y.path ? -1 : 1));
}

/** The content of `oid` if it is an object of `type` a ref has reached (out of quarantine). */
export async function readObject(d: Sql, oid: string, type: ObjectType): Promise<Buffer | null> {
  const o = await getPublished(d, oid);

  return o?.type === type ? o.data : null;
}

// A chain of tags deeper than this isn't peeled: each level is a read.
const MAX_PEEL = 100;

/** What a published annotated tag names through any tags of tags, as git peels; null if `oid` isn't one, or is over MAX_PEEL deep. */
export async function peel(d: Sql, oid: string): Promise<string | null> {
  let target: string | null = oid;

  for (let depth = 0; target !== null && depth <= MAX_PEEL; depth++) {
    const t = await readObject(d, target, "tag");

    if (t === null) return depth === 0 ? null : target;

    target = tagTarget(t);
  }

  return null;
}
