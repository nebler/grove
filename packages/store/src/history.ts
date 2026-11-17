// The file API's reads of history: commits along a branch, the paths two commits differ in,
// and single objects by id.
import type { Budget } from "./budget.js";
import { InputError } from "./errors.js";
import { commitAt, pathOf, readCommitObject, resolve } from "./files.js";
import type { Commit, ObjectType } from "./format/objects.js";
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

// The most commits one `log` call returns.
const MAX_LOG = 1000;

/** `n` if it is a whole number from `min` to `max`; InputError otherwise (NaN, Infinity and 1e300 included). */
function count(n: number, what: string, min: number, max: number): number {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new InputError(`${what} must be a whole number from ${min} to ${max}`);

  return n;
}

/** Commits from `ref` back along first parents, newest first; each commit walked, skipped ones too, charged to the budget's `entries`. */
export async function log(d: Sql, ref: string, opts: { limit?: number; offset?: number }, budget: Budget): Promise<CommitInfo[]> {
  const limit = count(opts.limit ?? 20, "limit", 1, MAX_LOG);
  const skip = count(opts.offset ?? 0, "offset", 0, Number.MAX_SAFE_INTEGER);
  const out: CommitInfo[] = [];
  let at = await resolve(d, ref, budget);

  for (let i = 0; at && out.length < limit; i++) {
    budget.charge("entries", 1);

    const c = await readCommitObject(d, at, budget);

    if (!c) break;

    if (i >= skip) out.push(commitInfo(at, c));

    at = c.parents[0] ?? null;
  }

  return out;
}

/** The paths that differ between two commits (or refs), sorted; LimitError past the budget's `entries` (trees.ts). */
export async function diff(d: Sql, from: string, to: string, budget: Budget): Promise<Change[]> {
  const [a, b] = [await commitAt(d, from, budget), await commitAt(d, to, budget)];
  const changes = await diffTrees(d, a.commit.tree, b.commit.tree, budget);

  return changes.map((c) => ({ path: pathOf(c.path), status: c.status })).toSorted((x, y) => (x.path < y.path ? -1 : 1));
}

/** The content of `oid` if it is an object of `type` a ref has reached (out of quarantine). */
export async function readObject(d: Sql, oid: string, type: ObjectType, budget: Budget): Promise<Buffer | null> {
  const o = await getPublished(d, oid, budget);

  return o?.type === type ? o.data : null;
}
