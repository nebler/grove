import { isUtf8 } from "node:buffer";
import { READ_BATCH_IDS, READ_BYTES, SKIP_PAGE_COMMITS } from "./limits.js";
import { type Db, ROOT_COMMIT_PARENT } from "./db.js";
import { InputError, LimitError, MissingObject, NotFoundError } from "./errors.js";
import { type PathKey, commitAt, listTree, readCommitAt, readCommitObject, resolve } from "./files.js";
import { type Commit, OID_HEX_BYTES, type TreeEntry, isOid, parseCommit } from "./format/objects.js";
import { diffTrees } from "./trees.js";

export interface CommitInfo {
  oid: string;
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

export interface LogOptions {
  limit?: number;
  offset?: number;
  after?: string;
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

async function skipped(d: Db, from: string, most: number): Promise<{ at: string | null; skipped: number }> {
  const steps = Math.min(most, SKIP_PAGE_COMMITS, d.meter.left("items"));

  const line = steps > 0 ? await d.singleParentLine(from, steps) : { oid: from, n: 0 };

  if (line.n > 0) {
    return { at: line.oid === ROOT_COMMIT_PARENT ? null : line.oid, skipped: line.n };
  }

  d.meter.charge("items", 1);

  const c = await readCommitObject(d, from);

  return { at: c?.parents[0] ?? null, skipped: 1 };
}

async function firstParentOf(d: Db, oid: string): Promise<string | null> {
  const found = await readCommitAt(d, oid);

  if (found === null) throw new NotFoundError(`no commit ${oid} to log after`);

  return found.commit.parents[0] ?? null;
}

interface Paging {
  unindexed: boolean;
}

async function* commitPage(d: Db, from: string, limit: number, paging: Paging): AsyncGenerator<CommitInfo> {
  const most = Math.min(limit, READ_BATCH_IDS, d.meter.left("items"));

  if (most === 0) d.meter.refuse("items");

  if (paging.unindexed || most === 1 || !isOid(from)) {
    d.meter.charge("items", 1);

    const commit = await readCommitObject(d, from);

    if (commit !== null) yield commitInfo(from, commit);

    return;
  }

  const ids = await d.firstParentPage(from, most);

  if (ids.length === 1) {
    const commit = await readCommitObject(d, from);

    if (commit === null) return;

    paging.unindexed = commit.parents.length === 1;
    yield commitInfo(from, commit);

    return;
  }

  for await (const [id, body] of d.bodiesInOrder(ids)) {
    if (body === undefined) throw new MissingObject(`missing object ${id}`);

    if (body.type !== "commit") break;

    yield commitInfo(id, parseCommit(body.data));
  }
}

export async function log(d: Db, ref: string, limit: number, skip: number, after?: string): Promise<CommitInfo[]> {
  const out: CommitInfo[] = [];
  let at = after === undefined ? await resolve(d, ref) : await firstParentOf(d, after);
  let returnedCodeUnits = 0;
  const paging: Paging = { unindexed: false };

  for (let left = skip; at && left > 0; ) {
    const step = await skipped(d, at, left);

    at = step.at;
    left -= step.skipped;
  }

  while (at && out.length < limit) {
    const page = commitPage(d, at, limit - out.length, paging);

    at = null;

    for await (const c of page) {
      returnedCodeUnits += commitInfoCodeUnits(c);

      if (returnedCodeUnits > READ_BYTES) throw new LimitError("the commits of this log come to over 64 MiB together: ask for fewer");

      out.push(c);
      at = c.parents[0] ?? null;
    }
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

function textPath(key: PathKey): string {
  const bytes = Buffer.from(key, "latin1");

  if (!isUtf8(bytes)) throw new InputError(`a changed path holds a name that is not UTF-8 (hex ${bytes.subarray(0, 100).toString("hex")}), which no path can name`);

  return bytes.toString("utf8");
}

export async function diff(d: Db, from: string, to: string): Promise<Change[]> {
  const [a, b] = [await commitAt(d, from), await commitAt(d, to)];
  const changes = await diffTrees(d, a.commit.tree, b.commit.tree);

  return changes.map((c) => ({ path: textPath(c.path), status: c.status })).toSorted((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

export async function commitById(d: Db, oid: string): Promise<CommitInfo | null> {
  const found = await readCommitAt(d, oid);

  return found === null ? null : commitInfo(oid, found.commit);
}

export async function treeById(d: Db, oid: string): Promise<TreeEntry[] | null> {
  return (await d.publishedType(oid)) === "tree" ? listTree(d, oid) : null;
}

export async function blobById(d: Db, oid: string): Promise<Buffer | null> {
  return d.fileBytes(oid, true);
}
