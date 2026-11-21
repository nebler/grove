// The file API's work on trees, bounded by the trees it touches, not by the paths a tree stands
// for: a valid tree can name one subtree under two names at every level, so 30 small trees can
// stand for a billion paths. A commit opens only the trees on its changed paths and keeps every
// other subtree by its id; a diff skips subtrees both sides share. Each entry of a tree read is
// charged as an item as it is parsed, and again each time a diff visits that tree.
import type { Db, Tx } from "./db.js";
import { LimitError } from "./errors.js";
import { type RawEntry, TREE_MODE, encodeTree } from "./format/objects.js";
import { type PathKey, treeEntries } from "./files.js";
import { putObject } from "./storage.js";

async function readTree(d: Db, oid: string): Promise<Map<PathKey, RawEntry>> {
  const out = new Map<PathKey, RawEntry>();

  for await (const e of treeEntries(d, oid)) out.set(e.name.toString("latin1"), e);

  return out;
}

/** A directory a commit changes: its entries by name, a subdirectory opened only when a change goes into it. */
interface Dir {
  entries: Map<PathKey, RawEntry | Dir>;
}

const isDir = (e: RawEntry | Dir | undefined): e is Dir => e !== undefined && "entries" in e;

async function openDir(d: Db, oid: string): Promise<Dir> {
  return { entries: await readTree(d, oid) };
}

export type Content = string | Uint8Array;

/**
 * Applies one change. A path is a file or a directory, never both: writing a file replaces a
 * directory at its path and any file at one of its parents' paths; deleting a path deletes the
 * file or the whole directory there.
 */
async function applyChange(d: Db, root: Dir, path: PathKey, content: Content | null, blob: (c: Content) => Promise<string>) {
  const parts = path.split("/");
  const name = parts.pop() ?? path;
  let dir = root;

  for (const part of parts) {
    let e = dir.entries.get(part);

    if (!isDir(e) && e?.mode === TREE_MODE) e = await openDir(d, e.oid);

    if (!isDir(e)) {
      // Nothing to delete under a file, or under nothing.
      if (content === null) return;

      e = { entries: new Map() };
    }

    dir.entries.set(part, e);
    dir = e;
  }

  // An executable file stays executable; anything else written becomes a regular file.
  const was = dir.entries.get(name);
  const mode = !isDir(was) && was?.mode === "100755" ? "100755" : "100644";

  if (content === null) dir.entries.delete(name);
  else dir.entries.set(name, { mode, name: Buffer.from(name, "latin1"), oid: await blob(content) });
}

/**
 * Writes the trees of the directories a commit opened; an empty one is left out, as git can't hold
 * it. LimitError for a tree over `max` bytes: a push or a clone of the repository would refuse it.
 */
async function writeDir(d: Tx, dir: Dir, max: number): Promise<string | null> {
  const entries: RawEntry[] = [];

  for (const [name, e] of dir.entries) {
    const oid = isDir(e) ? await writeDir(d, e, max) : null;

    if (!isDir(e)) entries.push(e);
    else if (oid !== null) entries.push({ mode: TREE_MODE, name: Buffer.from(name, "latin1"), oid });
  }

  if (!entries.length) return null;

  const tree = encodeTree(entries);

  if (tree.length > max) throw new LimitError(`a directory's tree of ${entries.length} entries is over the limit of ${max / 2 ** 20} MiB per object`);

  return putObject(d, "tree", tree);
}

/** The tree `root` (null: none) with `changes` applied, in order, each tree at most `max` bytes; returns the new tree's id. */
export async function editTree(d: Tx, root: string | null, changes: [PathKey, Content | null][], blob: (c: Content) => Promise<string>, max: number): Promise<string> {
  const dir = root === null ? { entries: new Map() } : await openDir(d, root);

  for (const [path, content] of changes) await applyChange(d, dir, path, content, blob);

  return (await writeDir(d, dir, max)) ?? putObject(d, "tree", encodeTree([]));
}

export interface PathChange {
  path: PathKey;
  status: "added" | "deleted" | "modified";
}

interface TreeDiffFrame {
  leftTree: string | null;
  rightTree: string | null;
  pathPrefix: PathKey;
}

/** The files (blobs, links, submodules) that differ between trees `a` and `b`, in no order. */
export async function diffTrees(d: Db, fromTree: string, toTree: string): Promise<PathChange[]> {
  const changes: PathChange[] = [];
  const cachedTrees = new Map<string, Map<PathKey, RawEntry>>();

  const entriesOf = async (oid: string | null) => {
    if (oid === null) return new Map<PathKey, RawEntry>();

    const cachedEntries = cachedTrees.get(oid);

    // A tree visited again is charged again: one subtree named twice at every level is many paths.
    if (cachedEntries) {
      d.meter.charge("items", cachedEntries.size);

      return cachedEntries;
    }

    const entries = await readTree(d, oid);

    cachedTrees.set(oid, entries);

    return entries;
  };

  // Pairs of trees still to compare, from an explicit stack: however deep the trees, no recursion.
  const pending: TreeDiffFrame[] = [{ leftTree: fromTree, rightTree: toTree, pathPrefix: "" }];

  for (let frame = pending.pop(); frame; frame = pending.pop()) {
    const { leftTree, rightTree, pathPrefix } = frame;

    if (leftTree === rightTree) continue;

    const leftEntries = await entriesOf(leftTree);
    const rightEntries = await entriesOf(rightTree);

    for (const name of new Set([...leftEntries.keys(), ...rightEntries.keys()])) {
      const leftEntry = leftEntries.get(name);
      const rightEntry = rightEntries.get(name);
      const leftFile = leftEntry?.mode === TREE_MODE ? undefined : leftEntry;
      const rightFile = rightEntry?.mode === TREE_MODE ? undefined : rightEntry;
      const path = pathPrefix + name;

      if (leftFile && rightFile && (leftFile.oid !== rightFile.oid || leftFile.mode !== rightFile.mode)) changes.push({ path, status: "modified" });
      else if (leftFile && !rightFile) changes.push({ path, status: "deleted" });
      else if (rightFile && !leftFile) changes.push({ path, status: "added" });

      const leftSubtree = leftEntry?.mode === TREE_MODE ? leftEntry.oid : null;
      const rightSubtree = rightEntry?.mode === TREE_MODE ? rightEntry.oid : null;

      if (leftSubtree !== rightSubtree) pending.push({ leftTree: leftSubtree, rightTree: rightSubtree, pathPrefix: `${path}/` });
    }
  }

  return changes;
}
