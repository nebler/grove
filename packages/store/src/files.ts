// Files at a commit: resolving a ref, and reading paths in its tree (trees.ts writes and diffs them).
//
// A git name is bytes, not necessarily UTF-8. Paths here are kept as those bytes, one character
// per byte (latin1 strings, `PathKey`), so a commit rewrites the names it doesn't touch exactly
// as they were; callers' paths (UTF-8 text) become keys with `keyOf`.
import { MAX_PATH_BYTES, MAX_TAG_CHAIN_IDS, READ_BATCH_IDS } from "./limits.js";
import type { Db } from "./db.js";
import { InputError, MissingObject, NotFoundError } from "./errors.js";
import { type Commit, type RawEntry, SUBMODULE_MODE, TREE_MODE, type TreeEntry, parseCommit, rawEntries } from "./format/objects.js";
import { isDotGit } from "./format/addon.js";
import { isOid } from "./refs.js";
import { chunks } from "./sql.js";
import { fullRef } from "./storage.js";

/** A path as its bytes, one character per byte. */
export type PathKey = string;

export const keyOf = (path: string): PathKey => Buffer.from(path, "utf8").toString("latin1");
export const pathOf = (key: PathKey): string => Buffer.from(key, "latin1").toString("utf8");

/** Object `oid`, which the graph names, so it must be stored: MissingObject if it isn't. */
async function mustRead(d: Db, oid: string) {
  return (await d.object(oid)) ?? missing(oid);
}

const missing = (oid: string): never => {
  throw new MissingObject(`missing object ${oid}`);
};

/** The commit `oid`; null if it is another object; MissingObject if none is stored. */
export async function readCommitObject(d: Db, oid: string): Promise<Commit | null> {
  const c = await mustRead(d, oid);

  return c.type === "commit" ? parseCommit(c.data) : null;
}

/**
 * The entries of tree `oid`, each charged as an item as it is parsed: a large tree is refused
 * before it is held whole. MissingObject if it isn't stored.
 */
export async function* treeEntries(d: Db, oid: string): AsyncGenerator<RawEntry> {
  const t = await mustRead(d, oid);

  if (t.type !== "tree") throw new Error(`${oid} is a ${t.type}, not a tree`);

  for (const e of rawEntries(t.data)) {
    d.meter.charge("items", 1);
    yield e;
  }
}

/** A chain of tags deeper than this isn't peeled or followed: each level is a read. */

/** Peels each distinct tag through its chain, sharing lookups across refs and levels. */
export async function peelMany(d: Db, oids: Iterable<string>): Promise<Map<string, string>> {
  const peeled = new Map<string, string>();
  const links = new Map<string, string | null | undefined>();
  const pending = new Map<string, string>();

  for (const oid of oids) pending.set(oid, oid);

  for (let depth = 0; pending.size && depth <= MAX_TAG_CHAIN_IDS; depth++) {
    const needed = [...new Set(pending.values())].filter((id) => !links.has(id));

    for (const ids of chunks(needed, READ_BATCH_IDS)) {
      const targets = await d.publishedTagTargets(ids);

      for (const id of ids) links.set(id, targets.get(id));
    }

    for (const [root, id] of pending) {
      const target = links.get(id);

      if (target) pending.set(root, target);
      else {
        pending.delete(root);

        if (target === undefined && depth > 0) peeled.set(root, id);
      }
    }
  }

  return peeled;
}

/** What an annotated tag peels to, if it reaches a non-tag within MAX_TAG_CHAIN_IDS links. */
export async function peel(d: Db, oid: string): Promise<string | null> {
  return (await peelMany(d, [oid])).get(oid) ?? null;
}

/**
 * A commit id for `ref`: a branch, a tag (peeled to its commit), a full ref name, HEAD (the
 * default branch) or a commit id. A commit named by id must be out of quarantine: one a ref has
 * reached. A string that is not well-formed (a lone surrogate) names nothing: SQLite would look
 * it up with U+FFFD in the surrogate's place, another ref's name.
 */
export async function resolve(d: Db, ref: string): Promise<string | null> {
  if (!ref.isWellFormed()) return null;

  if (isOid(ref)) return (await d.publishedType(ref)) === "commit" ? ref : null;

  const name = ref === "HEAD" ? fullRef((await d.meta("defaultBranch")) ?? "main") : ref;
  const oid = (await d.ref(fullRef(name))) ?? (await d.ref(name)) ?? (await d.ref(`refs/tags/${name}`));

  return (oid !== null && (await peel(d, oid))) || oid;
}

/** The commit at `ref`, or NotFoundError. */
export async function commitAt(d: Db, ref: string): Promise<{ oid: string; commit: Commit }> {
  const oid = await resolve(d, ref);
  const commit = oid === null ? null : await readCommitObject(d, oid);

  if (oid === null || commit === null) throw new NotFoundError(`no commit at ${ref}`);

  return { oid, commit };
}

/** The longest path a caller may name: Linux's PATH_MAX, as for a ref. It bounds a path's depth too. */

/** The entry named `name` in tree `oid`, read up to it. */
async function entryNamed(d: Db, oid: string, name: Buffer): Promise<RawEntry | null> {
  for await (const e of treeEntries(d, oid)) if (e.name.equals(name)) return e;

  return null;
}

/** The entry at `path` in `treeOid` ("" is the tree itself), or null. */
async function findPath(d: Db, treeOid: string, path: string): Promise<RawEntry | null> {
  let entry: RawEntry | null = { mode: TREE_MODE, name: Buffer.alloc(0), oid: treeOid };

  for (const part of path.split("/").filter(Boolean)) {
    if (entry.mode !== TREE_MODE) return null;

    entry = await entryNamed(d, entry.oid, Buffer.from(part, "utf8"));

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

async function entryAt(d: Db, ref: string, path: string): Promise<RawEntry | null> {
  const oid = await resolve(d, ref);
  const commit = oid === null ? null : await readCommitObject(d, oid);

  return commit ? findPath(d, commit.tree, path) : null;
}

const isFile = (e: RawEntry) => e.mode !== TREE_MODE && e.mode !== SUBMODULE_MODE;

export async function readFile(d: Db, ref: string, path: string): Promise<Uint8Array | null> {
  const e = await entryAt(d, ref, path);

  return e && isFile(e) ? (await mustRead(d, e.oid)).data : null;
}

export async function statPath(d: Db, ref: string, path: string): Promise<PathStat | null> {
  const e = await entryAt(d, ref, path);

  if (!e) return null;

  return { mode: e.mode, oid: e.oid, size: isFile(e) ? ((await d.sizeOf(e.oid)) ?? missing(e.oid)) : 0 };
}

export async function listDir(d: Db, ref: string, path: string): Promise<TreeEntry[]> {
  const e = await entryAt(d, ref, path);

  return e?.mode === TREE_MODE ? listTree(d, e.oid) : [];
}

/** Paths below a directory, reading each tree directly in Git's order. */
export async function filePaths(d: Db, ref: string, dir: string): Promise<string[]> {
  const out: string[] = [];
  const root = await entryAt(d, ref, dir);

  async function visit(tree: string, prefix: string): Promise<void> {
    for await (const entry of treeEntries(d, tree)) {
      const name = entry.name.toString("utf8");
      const path = prefix ? `${prefix}/${name}` : name;

      if (entry.mode !== TREE_MODE) {
        d.meter.charge("bytes", Buffer.byteLength(path));
        out.push(path);
        continue;
      }

      if (Buffer.byteLength(path) > MAX_PATH_BYTES) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH_BYTES} bytes`);

      // The public file API addresses a directory by its UTF-8 name.
      const child = Buffer.from(name).equals(entry.name) ? entry : await entryNamed(d, tree, Buffer.from(name));

      if (child?.mode === TREE_MODE) await visit(child.oid, path);
    }
  }

  if (root?.mode === TREE_MODE) await visit(root.oid, dir);

  return out;
}

/** A tree's entries with their names as text. */
export async function listTree(d: Db, oid: string): Promise<TreeEntry[]> {
  const out: TreeEntry[] = [];

  for await (const e of treeEntries(d, oid)) out.push({ mode: e.mode, name: e.name.toString("utf8"), oid: e.oid });

  return out;
}

/** Checks a path a caller wants to write: relative; no empty, "." or ".." parts, and none git reads as .git. */
export function validPath(path: string): boolean {
  const parts = path.split("/");

  return parts.every((p) => p !== "" && p !== "." && p !== ".." && !p.includes("\0") && !isDotGit(Buffer.from(p, "utf8")));
}
