// Files at a commit: resolving a ref, and reading paths in its tree (trees.ts writes and diffs them).
//
// A git name is bytes, not necessarily UTF-8. Paths here are kept as those bytes, one character
// per byte (latin1 strings, `PathKey`), so a commit rewrites the names it doesn't touch exactly
// as they were; callers' paths (UTF-8 text) become keys with `keyOf`.
import { NotFoundError } from "./errors.js";
import { isDotGit } from "./format/dotnames.js";
import { type Commit, type RawEntry, SUBMODULE_MODE, TREE_MODE, type TreeEntry, parseCommit, parseRawTree, parseTree, tagTarget } from "./format/objects.js";
import type { Sql } from "./sql.js";
import { fullRef, getMeta, getObject, getPublished, getRefs, objectSize } from "./storage.js";

/** A path as its bytes, one character per byte. */
export type PathKey = string;

export const keyOf = (path: string): PathKey => Buffer.from(path, "utf8").toString("latin1");
export const pathOf = (key: PathKey): string => Buffer.from(key, "latin1").toString("utf8");

export async function readCommitObject(d: Sql, oid: string): Promise<Commit | null> {
  const c = await getObject(d, oid);

  return c?.type === "commit" ? parseCommit(c.data) : null;
}

// A chain of tags deeper than this isn't peeled: each level is a read.
const MAX_PEEL = 100;

/** What a published annotated tag names through any tags of tags, as git peels; null if `oid` isn't one, or is over MAX_PEEL deep. */
export async function peel(d: Sql, oid: string): Promise<string | null> {
  let target: string | null = oid;

  for (let depth = 0; target !== null && depth <= MAX_PEEL; depth++) {
    const t = await getPublished(d, target);

    if (t?.type !== "tag") return depth === 0 ? null : target;

    target = tagTarget(t.data);
  }

  return null;
}

/**
 * A commit id for `ref`: a branch, a tag (peeled to its commit), a full ref name, HEAD (the
 * default branch) or a commit id. A commit named by id must be out of quarantine: one a ref has
 * reached (storage.getPublished).
 */
export async function resolve(d: Sql, ref: string): Promise<string | null> {
  if (/^[0-9a-f]{40}$/.test(ref)) return (await getPublished(d, ref))?.type === "commit" ? ref : null;

  const refs = await getRefs(d);
  const name = ref === "HEAD" ? fullRef((await getMeta(d, "defaultBranch")) ?? "main") : ref;
  const oid = refs.get(fullRef(name)) ?? refs.get(name) ?? refs.get(`refs/tags/${name}`) ?? null;

  return (oid !== null && (await peel(d, oid))) || oid;
}

/** The commit at `ref`, or NotFoundError. */
export async function commitAt(d: Sql, ref: string): Promise<{ oid: string; commit: Commit }> {
  const oid = await resolve(d, ref);
  const commit = oid ? await readCommitObject(d, oid) : null;

  if (!oid || !commit) throw new NotFoundError(`no commit at ${ref}`);

  return { oid, commit };
}

/** The entry at `path` in `treeOid` ("" is the tree itself), or null. */
async function findPath(d: Sql, treeOid: string, path: string): Promise<RawEntry | null> {
  let entry: RawEntry = { mode: TREE_MODE, name: Buffer.alloc(0), oid: treeOid };

  for (const part of path.split("/").filter(Boolean)) {
    if (entry.mode !== TREE_MODE) return null;

    const t = await getObject(d, entry.oid);
    const want = Buffer.from(part, "utf8");
    const next = t ? parseRawTree(t.data).find((e) => e.name.equals(want)) : undefined;

    if (!next) return null;

    entry = next;
  }

  return entry;
}

export interface PathStat {
  mode: string;
  oid: string;
  /** A file's size; 0 for a directory or a submodule. */
  size: number;
}

async function entryAt(d: Sql, ref: string, path: string): Promise<RawEntry | null> {
  const oid = await resolve(d, ref);
  const commit = oid ? await readCommitObject(d, oid) : null;

  return commit ? findPath(d, commit.tree, path) : null;
}

const isFile = (e: RawEntry) => e.mode !== TREE_MODE && e.mode !== SUBMODULE_MODE;

export async function readFile(d: Sql, ref: string, path: string): Promise<Uint8Array | null> {
  const e = await entryAt(d, ref, path);

  return e && isFile(e) ? ((await getObject(d, e.oid))?.data ?? null) : null;
}

export async function statPath(d: Sql, ref: string, path: string): Promise<PathStat | null> {
  const e = await entryAt(d, ref, path);

  if (!e) return null;

  return { mode: e.mode, oid: e.oid, size: isFile(e) ? ((await objectSize(d, e.oid)) ?? 0) : 0 };
}

export async function listDir(d: Sql, ref: string, path: string): Promise<TreeEntry[]> {
  const e = await entryAt(d, ref, path);

  if (e?.mode !== TREE_MODE) return [];

  const t = await getObject(d, e.oid);

  return t?.type === "tree" ? parseTree(t.data) : [];
}

/** Checks a path a caller wants to write: relative; no empty, "." or ".." parts, and none git reads as .git. */
export function validPath(path: string): boolean {
  const parts = path.split("/");

  return parts.every((p) => p !== "" && p !== "." && p !== ".." && !p.includes("\0") && !isDotGit(Buffer.from(p, "utf8")));
}
