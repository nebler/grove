// Files at a commit: resolving a ref, and reading paths in its tree (trees.ts writes and diffs them).
//
// A git name is bytes, not necessarily UTF-8. Paths here are kept as those bytes, one character
// per byte (latin1 strings, `PathKey`), so a commit rewrites the names it doesn't touch exactly
// as they were; callers' paths (UTF-8 text) become keys with `keyOf`.
import type { Budget } from "./budget.js";
import { InputError, MissingObject, NotFoundError } from "./errors.js";
import { isDotGit } from "./format/dotnames.js";
import { type Commit, type RawEntry, SUBMODULE_MODE, TREE_MODE, type TreeEntry, parseCommit, rawEntries, tagTarget } from "./format/objects.js";
import type { Sql } from "./sql.js";
import { fullRef, generation, getMeta, getObject, getPublished, getRef, objectSize, typeOf } from "./storage.js";

/** A path as its bytes, one character per byte. */
export type PathKey = string;

export const keyOf = (path: string): PathKey => Buffer.from(path, "utf8").toString("latin1");
export const pathOf = (key: PathKey): string => Buffer.from(key, "latin1").toString("utf8");

/**
 * Runs a read of the file API, again if it found an object missing (MissingObject) and a ref moved
 * or a pin was made meanwhile (the generation): a gc may have collected what it began with. With
 * the generation unchanged, every ref it read reached what it read, so no gc took any of it. Each
 * try charges the same budget, which bounds the tries.
 */
export async function steady<T>(d: Sql, read: () => Promise<T>): Promise<T> {
  for (;;) {
    const before = await generation(d);

    try {
      return await read();
    } catch (e) {
      if (!(e instanceof MissingObject) || (await generation(d)) === before) throw e;
    }
  }
}

/** Object `oid`, which the graph names: MissingObject if it isn't stored. */
async function named(d: Sql, oid: string, budget: Budget) {
  return (await getObject(d, oid, budget)) ?? missing(oid);
}

const missing = (oid: string): never => {
  throw new MissingObject(`missing object ${oid}`);
};

/** The commit `oid`; null if it is another object; MissingObject if none is stored. */
export async function readCommitObject(d: Sql, oid: string, budget: Budget): Promise<Commit | null> {
  const c = await named(d, oid, budget);

  return c.type === "commit" ? parseCommit(c.data) : null;
}

/**
 * The entries of tree `oid`, each charged to the budget's `entries` as it is parsed: a large tree
 * is refused before it is held whole. MissingObject if it isn't stored.
 */
export async function* treeEntries(d: Sql, oid: string, budget: Budget): AsyncGenerator<RawEntry> {
  const t = await named(d, oid, budget);

  if (t.type !== "tree") throw new Error(`${oid} is a ${t.type}, not a tree`);

  for (const e of rawEntries(t.data)) {
    budget.charge("entries", 1);
    yield e;
  }
}

/** A chain of tags deeper than this isn't peeled or followed: each level is a read. */
export const MAX_PEEL = 100;

/** What a published annotated tag names through any tags of tags, as git peels; null if `oid` isn't one, or is over MAX_PEEL deep. */
export async function peel(d: Sql, oid: string, budget: Budget): Promise<string | null> {
  let target: string | null = oid;

  for (let depth = 0; target !== null && depth <= MAX_PEEL; depth++) {
    // Only a tag is read: a commit's type is enough.
    if ((await typeOf(d, target, true)) !== "tag") return depth === 0 ? null : target;

    const t = await getPublished(d, target, budget);

    target = t ? tagTarget(t.data) : null;
  }

  return null;
}

/**
 * A commit id for `ref`: a branch, a tag (peeled to its commit), a full ref name, HEAD (the
 * default branch) or a commit id. A commit named by id must be out of quarantine: one a ref has
 * reached (storage.getPublished).
 */
export async function resolve(d: Sql, ref: string, budget: Budget): Promise<string | null> {
  if (/^[0-9a-f]{40}$/.test(ref)) return (await typeOf(d, ref, true)) === "commit" ? ref : null;

  const name = ref === "HEAD" ? fullRef((await getMeta(d, "defaultBranch")) ?? "main") : ref;
  const oid = (await getRef(d, fullRef(name))) ?? (await getRef(d, name)) ?? (await getRef(d, `refs/tags/${name}`));

  return (oid !== null && (await peel(d, oid, budget))) || oid;
}

/** The commit at `ref`, or NotFoundError. */
export async function commitAt(d: Sql, ref: string, budget: Budget): Promise<{ oid: string; commit: Commit }> {
  const oid = await resolve(d, ref, budget);
  const commit = oid === null ? null : await readCommitObject(d, oid, budget);

  if (oid === null || commit === null) throw new NotFoundError(`no commit at ${ref}`);

  return { oid, commit };
}

/** The most directories a path goes through: git's core.maxTreeDepth, 2,048. */
export const MAX_PATH_DEPTH = 2048;

/** How many "/" `path` holds, counted up to `max + 1`. */
export function slashes(path: string, max: number): number {
  let n = 0;

  for (let i = path.indexOf("/"); i >= 0 && n <= max; i = path.indexOf("/", i + 1)) n++;

  return n;
}

/** InputError for a path deeper than MAX_PATH_DEPTH, counted before it is split: a deep one would make a string per directory first. */
export function checkDepth(path: string) {
  if (slashes(path, MAX_PATH_DEPTH) > MAX_PATH_DEPTH) throw new InputError(`${path.slice(0, 100)}…: over ${MAX_PATH_DEPTH} directories deep`);
}

/** The entry named `name` in tree `oid`, read up to it. */
async function entryNamed(d: Sql, oid: string, name: Buffer, budget: Budget): Promise<RawEntry | null> {
  for await (const e of treeEntries(d, oid, budget)) if (e.name.equals(name)) return e;

  return null;
}

/** The entry at `path` in `treeOid` ("" is the tree itself), or null. */
async function findPath(d: Sql, treeOid: string, path: string, budget: Budget): Promise<RawEntry | null> {
  let entry: RawEntry | null = { mode: TREE_MODE, name: Buffer.alloc(0), oid: treeOid };

  checkDepth(path);

  for (const part of path.split("/").filter(Boolean)) {
    if (entry.mode !== TREE_MODE) return null;

    entry = await entryNamed(d, entry.oid, Buffer.from(part, "utf8"), budget);

    if (entry === null) return null;
  }

  return entry;
}

export interface PathStat {
  mode: string;
  oid: string;
  /** A file's size; 0 for a directory or a submodule. */
  size: number;
}

async function entryAt(d: Sql, ref: string, path: string, budget: Budget): Promise<RawEntry | null> {
  const oid = await resolve(d, ref, budget);
  const commit = oid === null ? null : await readCommitObject(d, oid, budget);

  return commit ? findPath(d, commit.tree, path, budget) : null;
}

const isFile = (e: RawEntry) => e.mode !== TREE_MODE && e.mode !== SUBMODULE_MODE;

export async function readFile(d: Sql, ref: string, path: string, budget: Budget): Promise<Uint8Array | null> {
  const e = await entryAt(d, ref, path, budget);

  return e && isFile(e) ? (await named(d, e.oid, budget)).data : null;
}

export async function statPath(d: Sql, ref: string, path: string, budget: Budget): Promise<PathStat | null> {
  const e = await entryAt(d, ref, path, budget);

  if (!e) return null;

  return { mode: e.mode, oid: e.oid, size: isFile(e) ? ((await objectSize(d, e.oid)) ?? missing(e.oid)) : 0 };
}

export async function listDir(d: Sql, ref: string, path: string, budget: Budget): Promise<TreeEntry[]> {
  const e = await entryAt(d, ref, path, budget);

  return e?.mode === TREE_MODE ? listTree(d, e.oid, budget) : [];
}

/** A tree's entries with their names as text, each charged to the budget's `entries` (`treeEntries`). */
export async function listTree(d: Sql, oid: string, budget: Budget): Promise<TreeEntry[]> {
  const out: TreeEntry[] = [];

  for await (const e of treeEntries(d, oid, budget)) out.push({ mode: e.mode, name: e.name.toString("utf8"), oid: e.oid });

  return out;
}

/** Checks a path a caller wants to write: relative; no empty, "." or ".." parts, and none git reads as .git. */
export function validPath(path: string): boolean {
  const parts = path.split("/");

  return parts.every((p) => p !== "" && p !== "." && p !== ".." && !p.includes("\0") && !isDotGit(Buffer.from(p, "utf8")));
}
