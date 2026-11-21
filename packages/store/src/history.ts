import { READ_BYTES } from "./limits.js";
import type { Db } from "./db.js";
import { LimitError } from "./errors.js";
import { commitAt, listTree, pathOf, readCommitObject, resolve } from "./files.js";
import { type Commit, OID_HEX_BYTES, type TreeEntry, parseCommit } from "./format/objects.js";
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

function commitInfoCodeUnits(c: Commit): number {
  return c.message.length + c.author.length + c.committer.length + OID_HEX_BYTES * (c.parents.length + 1);
}

export async function log(d: Db, ref: string, limit: number, skip: number): Promise<CommitInfo[]> {
  const out: CommitInfo[] = [];
  let at = await resolve(d, ref);
  let returnedCodeUnits = 0;

  for (let i = 0; at && out.length < limit; i++) {
    d.meter.charge("items", 1);

    const c = await readCommitObject(d, at);

    if (!c) break;

    if (i >= skip) {
      returnedCodeUnits += commitInfoCodeUnits(c);

      if (returnedCodeUnits > READ_BYTES) throw new LimitError("the commits of this log come to over 64 MiB together: ask for fewer");

      out.push(commitInfo(at, c));
    }

    at = c.parents[0] ?? null;
  }

  return out;
}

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

export async function diff(d: Db, from: string, to: string): Promise<Change[]> {
  const [a, b] = [await commitAt(d, from), await commitAt(d, to)];
  const changes = await diffTrees(d, a.commit.tree, b.commit.tree);

  return changes.map((c) => ({ path: pathOf(c.path), status: c.status })).toSorted((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

export async function commitById(d: Db, oid: string): Promise<CommitInfo | null> {
  const c = (await resolve(d, oid)) === oid ? await readCommitObject(d, oid) : null;

  return c ? commitInfo(oid, c) : null;
}

export async function treeById(d: Db, oid: string): Promise<TreeEntry[] | null> {
  return (await d.publishedType(oid)) === "tree" ? listTree(d, oid) : null;
}

export async function blobById(d: Db, oid: string): Promise<Buffer | null> {
  return (await d.publishedType(oid)) === "blob" ? ((await d.publishedObject(oid))?.data ?? null) : null;
}
