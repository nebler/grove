// The file API's work on trees, bounded by what it touches rather than by how many paths a tree
// expands to: a valid tree can name one subtree under two names at every level, so 30 small
// trees can stand for a billion paths. A commit opens only the trees on its changed paths and
// keeps every other subtree by its id; a diff skips subtrees both sides share, and stops with a
// LimitError after visiting MAX_DIFF_ENTRIES entries.
import { LimitError } from "./errors.js";
import { type RawEntry, TREE_MODE, encodeTree, parseRawTree } from "./format/objects.js";
import type { PathKey } from "./files.js";
import type { Sql } from "./sql.js";
import { getObject, putObject } from "./storage.js";

/** The most tree entries one diff visits: a diff of a 100,000-file tree against an empty one fits. */
export const MAX_DIFF_ENTRIES = 250_000;

async function readTree(d: Sql, oid: string): Promise<RawEntry[]> {
  const t = await getObject(d, oid);

  if (t?.type !== "tree") throw new Error(`missing tree ${oid}`);

  return parseRawTree(t.data);
}

/** A directory a commit changes: its entries by name, a subdirectory opened only when a change goes into it. */
interface Dir {
  entries: Map<PathKey, RawEntry | Dir>;
}

const isDir = (e: RawEntry | Dir | undefined): e is Dir => e !== undefined && "entries" in e;

async function openDir(d: Sql, oid: string): Promise<Dir> {
  return { entries: new Map((await readTree(d, oid)).map((e) => [e.name.toString("latin1"), e])) };
}

export type Content = string | Uint8Array;

/**
 * Applies one change. A path is a file or a directory, never both: writing a file replaces a
 * directory at its path and any file at one of its parents' paths; deleting a path deletes the
 * file or the whole directory there.
 */
async function applyChange(d: Sql, root: Dir, path: PathKey, content: Content | null, blob: (c: Content) => Promise<string>) {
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

/** Writes the trees of the directories a commit opened; an empty one is left out, as git can't hold it. */
async function writeDir(d: Sql, dir: Dir): Promise<string | null> {
  const entries: RawEntry[] = [];

  for (const [name, e] of dir.entries) {
    const oid = isDir(e) ? await writeDir(d, e) : null;

    if (!isDir(e)) entries.push(e);
    else if (oid !== null) entries.push({ mode: TREE_MODE, name: Buffer.from(name, "latin1"), oid });
  }

  return entries.length ? putObject(d, "tree", encodeTree(entries)) : null;
}

/** The tree `root` (null: none) with `changes` applied, in order; returns the new tree's id. */
export async function editTree(d: Sql, root: string | null, changes: [PathKey, Content | null][], blob: (c: Content) => Promise<string>): Promise<string> {
  const dir = root === null ? { entries: new Map() } : await openDir(d, root);

  for (const [path, content] of changes) await applyChange(d, dir, path, content, blob);

  return (await writeDir(d, dir)) ?? putObject(d, "tree", encodeTree([]));
}

export interface PathChange {
  path: PathKey;
  status: "added" | "deleted" | "modified";
}

/** The files (blobs, links, submodules) that differ between trees `a` and `b`, in no order. */
export async function diffTrees(d: Sql, a: string, b: string): Promise<PathChange[]> {
  const out: PathChange[] = [];
  const read = new Map<string, Map<PathKey, RawEntry>>();
  let visited = 0;

  const entries = async (oid: string | null) => {
    if (oid === null) return new Map<PathKey, RawEntry>();

    let t = read.get(oid);

    if (!t) {
      t = new Map((await readTree(d, oid)).map((e) => [e.name.toString("latin1"), e]));
      read.set(oid, t);
    }

    visited += t.size;

    if (visited > MAX_DIFF_ENTRIES) throw new LimitError(`the diff visits over ${MAX_DIFF_ENTRIES} tree entries`);

    return t;
  };

  // Pairs of trees still to compare, from an explicit stack: however deep the trees, no recursion.
  const todo: [string | null, string | null, PathKey][] = [[a, b, ""]];

  for (let item = todo.pop(); item; item = todo.pop()) {
    const [x, y, prefix] = item;

    if (x === y) continue;

    const [xs, ys] = [await entries(x), await entries(y)];

    for (const name of new Set([...xs.keys(), ...ys.keys()])) {
      const [e, f] = [xs.get(name), ys.get(name)];
      const [ef, ff] = [e?.mode === TREE_MODE ? undefined : e, f?.mode === TREE_MODE ? undefined : f];
      const path = prefix + name;

      if (ef && ff && (ef.oid !== ff.oid || ef.mode !== ff.mode)) out.push({ path, status: "modified" });
      else if (ef && !ff) out.push({ path, status: "deleted" });
      else if (ff && !ef) out.push({ path, status: "added" });

      const [ed, fd] = [e?.mode === TREE_MODE ? e.oid : null, f?.mode === TREE_MODE ? f.oid : null];

      todo.push([ed, fd, `${path}/`]);
    }
  }

  return out;
}
