// The file API's reads of history: commits along a branch, the paths two commits differ in,
// and single objects by id.
import type { Db } from "./db.js";
import { LimitError } from "./errors.js";
import { commitAt, listTree, pathOf, readCommitObject, resolve } from "./files.js";
import { type Commit, type TreeEntry, parseCommit } from "./format/objects.js";
import { READ_BYTES } from "./meter.js";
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

function commitInfo(oid: string, c: Commit): CommitInfo {
  return { oid, tree: c.tree, parents: c.parents, author: c.author, committer: c.committer, message: c.message };
}

// The most commits one `log` call returns.
export const MAX_LOG = 1000;

/** About what a commit takes in the caller's memory, in characters: its text, and its parents' ids. A character is one to three bytes there. */
function weight(c: Commit): number {
  return c.message.length + c.author.length + c.committer.length + 40 * (c.parents.length + 1);
}

/**
 * `limit` commits from `ref` back along first parents after `skip`, newest first. Each commit
 * walked, a skipped one too, is charged to the request as any read is; the ones returned are
 * held together, so they come to READ_BYTES at most (LimitError past it).
 */
export async function log(d: Db, ref: string, limit: number, skip: number): Promise<CommitInfo[]> {
  const out: CommitInfo[] = [];
  let at = await resolve(d, ref);
  let held = 0;

  for (let i = 0; at && out.length < limit; i++) {
    d.meter.charge("items", 1);

    const c = await readCommitObject(d, at);

    if (!c) break;

    if (i >= skip) {
      held += weight(c);

      if (held > READ_BYTES) throw new LimitError("the commits of this log come to over 64 MiB together: ask for fewer");

      out.push(commitInfo(at, c));
    }

    at = c.parents[0] ?? null;
  }

  return out;
}

/** Searches at most `limit` commits on the first-parent chain of `ref`. */
export async function hasFirstParent(d: Db, ref: string, oid: string, limit: number): Promise<boolean> {
  let at = await resolve(d, ref);

  for (let i = 0; at !== null && i < limit; i++) {
    if (at === oid) return true;

    d.meter.charge("items", 1);

    const object = await d.publishedObject(at);

    at = object?.type === "commit" ? parseCommit(object.data).parents[0] ?? null : null;
  }

  return false;
}

/** The paths that differ between two commits (or refs), sorted. */
export async function diff(d: Db, from: string, to: string): Promise<Change[]> {
  const [a, b] = [await commitAt(d, from), await commitAt(d, to)];
  const changes = await diffTrees(d, a.commit.tree, b.commit.tree);

  return changes.map((c) => ({ path: pathOf(c.path), status: c.status })).toSorted((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

/** The commit `oid`; null if there is none a ref has reached (out of quarantine). */
export async function commitById(d: Db, oid: string): Promise<CommitInfo | null> {
  const c = (await resolve(d, oid)) === oid ? await readCommitObject(d, oid) : null;

  return c ? commitInfo(oid, c) : null;
}

/** The tree `oid`'s entries; null if there is none a ref has reached. */
export async function treeById(d: Db, oid: string): Promise<TreeEntry[] | null> {
  return (await d.publishedType(oid)) === "tree" ? listTree(d, oid) : null;
}

/** The blob `oid`; null if there is none a ref has reached. */
export async function blobById(d: Db, oid: string): Promise<Buffer | null> {
  return (await d.publishedType(oid)) === "blob" ? ((await d.publishedObject(oid))?.data ?? null) : null;
}
