import { types } from "node:util";
import type { Db } from "./db.js";
import { LimitError } from "./errors.js";
import { hashObject } from "./format/addon.js";
import { type RawEntry, TREE_MODE, encodeTree } from "./format/objects.js";
import { type PathKey, treeEntries } from "./files.js";
import type { ObjectBatch } from "./storage.js";

async function readTree(d: Db, oid: string): Promise<Map<PathKey, RawEntry>> {
  const out = new Map<PathKey, RawEntry>();

  for await (const e of treeEntries(d, oid)) out.set(e.name.toString("latin1"), e);

  return out;
}

interface NewFile {
  mode: string;
  name: Buffer;
  oid: string;
  content: Content;
}

export interface Dir {
  entries: Map<PathKey, RawEntry | NewFile | Dir>;
}

const isDir = (e: RawEntry | NewFile | Dir | undefined): e is Dir => e !== undefined && "entries" in e;
const isNew = (e: RawEntry | NewFile): e is NewFile => "content" in e;

async function openDir(d: Db, oid: string): Promise<Dir> {
  return { entries: await readTree(d, oid) };
}

export type Content = string | Uint8Array;

const bytesOf = (c: Content) => (types.isUint8Array(c) && !types.isSharedArrayBuffer(c.buffer) ? c : Buffer.from(c));

async function applyChange(d: Db, root: Dir, path: PathKey, content: Content | null) {
  const parts = path.split("/");
  const name = parts.pop() ?? path;
  let dir = root;

  for (const part of parts) {
    let e = dir.entries.get(part);

    if (!isDir(e) && e?.mode === TREE_MODE) e = await openDir(d, e.oid);

    if (!isDir(e)) {
      if (content === null) return;

      e = { entries: new Map() };
    }

    dir.entries.set(part, e);
    dir = e;
  }

  const was = dir.entries.get(name);
  const mode = !isDir(was) && was?.mode === "100755" ? "100755" : "100644";

  if (content === null) dir.entries.delete(name);
  else dir.entries.set(name, { mode, name: Buffer.from(name, "latin1"), oid: hashObject("blob", bytesOf(content)), content });
}

export async function editTree(d: Db, root: string | null, changes: [PathKey, Content | null][]): Promise<Dir> {
  const dir: Dir = root === null ? { entries: new Map() } : await openDir(d, root);

  for (const [path, content] of changes) await applyChange(d, dir, path, content);

  return dir;
}

function treeOf(dir: Dir, ids: Map<Dir, string | null>, max: number): Buffer | null {
  const entries: RawEntry[] = [];

  for (const [name, e] of dir.entries) {
    if (!isDir(e)) entries.push(e);
    else {
      const oid = ids.get(e) ?? null;

      if (oid !== null) entries.push({ mode: TREE_MODE, name: Buffer.from(name, "latin1"), oid });
    }
  }

  if (!entries.length) return null;

  const tree = encodeTree(entries);

  if (tree.length > max) throw new LimitError(`a directory's tree of ${entries.length} entries is over the limit of ${max / 2 ** 20} MiB per object`);

  return tree;
}

function* below(dir: Dir): Generator<Dir> {
  for (const e of dir.entries.values()) if (isDir(e)) yield* below(e);

  yield dir;
}

export interface Made {
  tree: string;
  made: Set<string>;
}

export function objectsMade(root: Dir, max: number): Made {
  const made = new Set<string>();
  const ids = new Map<Dir, string | null>();

  for (const dir of below(root)) {
    const tree = treeOf(dir, ids, max) ?? (dir === root ? encodeTree([]) : null);
    const oid = tree === null ? null : hashObject("tree", tree);

    ids.set(dir, oid);

    if (oid !== null) made.add(oid);

    for (const e of dir.entries.values()) if (!isDir(e) && isNew(e)) made.add(e.oid);
  }

  return { tree: ids.get(root) ?? "", made };
}

export async function writeTree(batch: ObjectBatch, root: Dir, max: number): Promise<void> {
  const ids = new Map<Dir, string | null>();
  const written = new Set<string>();

  for (const dir of below(root)) {
    for (const e of dir.entries.values()) {
      if (isDir(e) || !isNew(e) || written.has(e.oid)) continue;

      written.add(e.oid);
      await batch.put("blob", bytesOf(e.content), e.oid);
    }

    const tree = treeOf(dir, ids, max) ?? (dir === root ? encodeTree([]) : null);

    ids.set(dir, tree === null ? null : await batch.put("tree", tree));
  }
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

export async function diffTrees(d: Db, fromTree: string, toTree: string): Promise<PathChange[]> {
  const changes: PathChange[] = [];
  const cachedTrees = new Map<string, Map<PathKey, RawEntry>>();

  const entriesOf = async (oid: string | null) => {
    if (oid === null) return new Map<PathKey, RawEntry>();

    const cachedEntries = cachedTrees.get(oid);

    if (cachedEntries) {
      d.meter.charge("items", cachedEntries.size);

      return cachedEntries;
    }

    const entries = await readTree(d, oid);

    cachedTrees.set(oid, entries);

    return entries;
  };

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
