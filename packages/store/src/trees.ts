import { type Db, runs } from "./db.js";
import { InputError, LimitError } from "./errors.js";
import { hashObject } from "./format/addon.js";
import { ENCODED_ENTRY_BYTES, EDITED_DIR_BYTES, EDITED_ENTRY_BYTES, EDITED_ID_BYTES, READ_BATCH_IDS, READ_BYTES, RUN_BYTES, deflateBound } from "./limits.js";
import { OID_RAW_BYTES, type RawEntry, TREE_MODE, encodeTree, rawEntries } from "./format/objects.js";
import { KeptMap, meterBudget } from "./kept.js";
import { type Meter, treeReadMeter } from "./meter.js";
import { type PathKey, readTreeBatch, readTrees, treeEntries } from "./files.js";
import { chunks } from "./sql.js";
import type { ObjectBatch } from "./storage.js";
import { type Content, type FileMode, byteLengthOf } from "./staged.js";

const entryBytes = (name: string) => EDITED_ENTRY_BYTES + 4 * name.length;

interface NewFile {
  mode: string;
  name: Buffer;
  oid: string;
  content: Content;
}

export interface Dir {
  entries: KeptMap<PathKey, RawEntry | NewFile | Dir>;
}

const isDir = (e: RawEntry | NewFile | Dir | undefined): e is Dir => e !== undefined && "entries" in e;
const isNew = (e: RawEntry | NewFile): e is NewFile => "content" in e;

async function openDir(d: Db, oid: string | null, edit: Meter): Promise<Dir> {
  edit.charge("bytes", EDITED_DIR_BYTES);

  const entries = new KeptMap<PathKey, RawEntry | NewFile | Dir>(meterBudget(edit, "bytes"), entryBytes);

  if (oid === null) return { entries };

  d.meter.reserve("bytes", (await d.sizeOf(oid)) ?? 0).settle(0);

  for await (const e of treeEntries(d, oid)) {
    const key = e.name.toString("latin1");

    entries.add(key, e);
  }

  return { entries };
}

function place(dir: Dir, name: PathKey, e: RawEntry | NewFile | Dir) {
  dir.entries.add(name, e);
}

function chargedDirOf(d: Db, tree: Buffer, edit: Meter): Dir {
  const entries = new KeptMap<PathKey, RawEntry | NewFile | Dir>(meterBudget(edit, "bytes"), entryBytes);

  for (const e of rawEntries(tree)) {
    d.meter.charge("items", 1);
    entries.add(e.name.toString("latin1"), e);
  }

  return { entries };
}

interface Unopened {
  dir: Dir;
  name: PathKey;
}

async function openRoot(d: Db, oid: string | null, edit: Meter): Promise<Dir> {
  let root: Dir | undefined;

  if (oid === null) return openDir(d, null, edit);

  edit.charge("bytes", EDITED_DIR_BYTES);
  await readTrees(d, [oid], (_, tree) => { root = chargedDirOf(d, tree, edit); });

  return root ?? openDir(d, null, edit);
}

function openAll(d: Db, unopened: Map<string, Unopened[]>, edit: Meter): Promise<void> {
  for (const at of unopened.values()) edit.charge("bytes", EDITED_DIR_BYTES * at.length);

  return readTrees(d, [...unopened.keys()], (oid, tree) => {
    for (const { dir, name } of unopened.get(oid) ?? []) place(dir, name, chargedDirOf(d, tree, edit));
  });
}

interface Walk {
  dir: Dir;
  names: PathKey[];
  depth: number;
}

function unopenedOn(walks: Walk[]): Map<string, Unopened[]> {
  const unopened = new Map<string, Unopened[]>();
  const placed = new Map<Dir, Set<PathKey>>();

  for (const { dir, names, depth } of walks) {
    const name = names[depth] ?? "";
    const e = dir.entries.get(name);
    const seen = placed.get(dir) ?? new Set<PathKey>();

    if (isDir(e) || e?.mode !== TREE_MODE || seen.has(name)) continue;

    const at = unopened.get(e.oid) ?? [];

    at.push({ dir, name });
    unopened.set(e.oid, at);
    seen.add(name);
    placed.set(dir, seen);
  }

  return unopened;
}

function foldersToOpen(paths: PathKey[]): number[] {
  const order = paths.map((path, change) => ({ key: `${path.replaceAll("/", "\0")}\0`, change, folders: path.split("/").length - 1 })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.change - b.change));
  const open = order.map(() => 0);
  const above: typeof order = [];

  for (const p of order) {
    while (above.length && !p.key.startsWith(above.at(-1)?.key ?? "")) above.pop();

    open[p.change] = above.reduce((n, a) => (a.change < p.change ? Math.min(n, a.folders) : n), p.folders);

    if (above.at(-1)?.key !== p.key) above.push(p);
  }

  return open;
}

async function openAlongPaths(d: Db, root: Dir, changes: [PathKey, Content | null, FileMode | undefined][], edit: Meter): Promise<void> {
  const open = foldersToOpen(changes.map(([path]) => path));

  let walks = changes.flatMap(([path], change): Walk[] => {
    const names = path.split("/").slice(0, open[change]);

    return names.length ? [{ dir: root, names, depth: 0 }] : [];
  });

  while (walks.length) {
    await openAll(d, unopenedOn(walks), edit);

    walks = walks.flatMap((w) => {
      const e = w.dir.entries.get(w.names[w.depth] ?? "");

      return isDir(e) && w.depth + 1 < w.names.length ? [{ dir: e, names: w.names, depth: w.depth + 1 }] : [];
    });
  }
}

export interface TreesOnPaths {
  opened: number;
  bytes: number;
  below: number;
}

interface OnPaths {
  oid: string;
  paths: PathKey[][];
}

function childrenOn({ paths }: OnPaths, tree: Buffer, depth: number): OnPaths[] {
  const named = Map.groupBy(paths.filter((names) => depth < names.length), (names) => names[depth] ?? "");
  const children: OnPaths[] = [];

  for (const e of rawEntries(tree)) {
    const at = e.mode === TREE_MODE ? named.get(e.name.toString("latin1")) : undefined;

    if (at) children.push({ oid: e.oid, paths: at });
  }

  return children;
}

export async function treesOnPaths(d: Db, root: string | null, paths: PathKey[]): Promise<TreesOnPaths> {
  const seen = { opened: 0, bytes: 0, below: 0 };
  let level: OnPaths[] = root === null ? [] : [{ oid: root, paths: paths.map((path) => path.split("/").slice(0, -1)) }];

  for (let depth = 0; level.length; depth++) {
    const at = Map.groupBy(level, (o) => o.oid);
    const next: OnPaths[] = [];

    for (const part of chunks([...at.keys()], READ_BATCH_IDS)) {
      const sized = await d.lookUp(part);

      for (const { oid, size } of sized) {
        seen.opened += at.get(oid)?.length ?? 0;
        seen.bytes += size * (at.get(oid)?.length ?? 0);
      }

      const goingOn = sized.filter((s) => at.get(s.oid)?.some((o) => o.paths.some((names) => depth < names.length)));

      for (const run of runs(goingOn, (s) => s.size)) {
        const children: OnPaths[] = [];

        try {
          await readTrees(d.metered(treeReadMeter(RUN_BYTES, LimitError)), run.map((s) => s.oid), (oid, tree) => {
            for (const o of at.get(oid) ?? []) children.push(...childrenOn(o, tree, depth));
          });
          next.push(...children);
        } catch (e) {
          if (!(e instanceof LimitError)) throw e;

          for (const { oid } of run) for (const o of at.get(oid) ?? []) seen.below += o.paths.reduce((n, names) => n + Math.max(0, names.length - depth), 0);
        }
      }
    }

    level = next;
  }

  return seen;
}

function bytesOf(c: Content): Uint8Array {
  if ("text" in c) return Buffer.from(c.text);

  const length = byteLengthOf(c.bytes);

  if (length !== c.length) throw new InputError(`a file's ${c.length} bytes changed while it was committed, to ${length}: the commit is refused`);

  return c.bytes;
}

async function applyChange(d: Db, root: Dir, path: PathKey, content: Content | null, given: FileMode | undefined, edit: Meter) {
  const parts = path.split("/");
  const name = parts.pop() ?? path;
  let dir = root;

  for (const part of parts) {
    let e = dir.entries.get(part);

    if (!isDir(e) && e?.mode === TREE_MODE) e = await openDir(d, e.oid, edit);

    if (!isDir(e)) {
      if (content === null) return;

      e = await openDir(d, null, edit);
    }

    place(dir, part, e);
    dir = e;
  }

  const was = dir.entries.get(name);
  const mode = given ?? (!isDir(was) && was?.mode === "100755" ? "100755" : "100644");

  if (content === null) dir.entries.drop(name);
  else place(dir, name, { mode, name: Buffer.from(name, "latin1"), oid: hashObject("blob", bytesOf(content)), content });
}

export async function editTree(d: Db, root: string | null, changes: [PathKey, Content | null, FileMode | undefined][], edit: Meter): Promise<Dir> {
  const dir = await openRoot(d, root, edit);

  await openAlongPaths(d, dir, changes, edit);

  for (const [path, content, mode] of changes) await applyChange(d, dir, path, content, mode, edit);

  return dir;
}

function treeEntriesOf(dir: Dir, ids: Map<Dir, string | null>): RawEntry[] {
  const entries: RawEntry[] = [];

  for (const [name, e] of dir.entries.entries()) {
    if (!isDir(e)) entries.push(e);
    else {
      const oid = ids.get(e) ?? null;

      if (oid !== null) entries.push({ mode: TREE_MODE, name: Buffer.from(name, "latin1"), oid });
    }
  }

  return entries;
}

const MODE_AT_MOST = 6;

function encodedAtMost(dir: Dir): number {
  let bytes = 0;

  for (const name of dir.entries.keys()) bytes += MODE_AT_MOST + name.length + 2 + OID_RAW_BYTES;

  return bytes;
}

function encodingBytes(dir: Dir): number {
  let bytes = 0;

  for (const name of dir.entries.keys()) bytes += ENCODED_ENTRY_BYTES + 2 * name.length;

  return bytes;
}

function encoded(dir: Dir, root: Dir, ids: Map<Dir, string | null>, max: number): Buffer | null {
  const entries = treeEntriesOf(dir, ids);

  if (!entries.length) return dir === root ? encodeTree([]) : null;

  const tree = encodeTree(entries);

  if (tree.length > max) throw new LimitError(`a directory's tree of ${entries.length} entries is over the limit of ${max / 2 ** 20} MiB per object`);

  return tree;
}

function* below(root: Dir): Generator<Dir> {
  const open = [{ dir: root, rest: root.entries.values() }];

  for (let top = open.at(-1); top; top = open.at(-1)) {
    const e = top.rest.next();

    if (e.done) {
      open.pop();
      yield top.dir;
    } else if (isDir(e.value)) open.push({ dir: e.value, rest: e.value.entries.values() });
  }
}

export interface Made {
  tree: string;
  made: Set<string>;
  writing: number;
  encoded: number;
}

function held<T>(edit: Meter, bytes: number, use: () => T): T {
  const reserved = edit.reserve("bytes", bytes);
  const out = use();

  reserved.settle(0);

  return out;
}

export function objectsMade(root: Dir, max: number, edit: Meter): Made {
  const made = new Set<string>();
  const ids = new Map<Dir, string | null>();

  const add = (oid: string) => {
    if (made.has(oid)) return;

    edit.charge("bytes", EDITED_ID_BYTES);
    made.add(oid);
  };

  for (const dir of below(root)) {
    const oid = held(edit, encodingBytes(dir), () => {
      const tree = encoded(dir, root, ids, max);

      return tree === null ? null : hashObject("tree", tree);
    });

    edit.charge("bytes", EDITED_ID_BYTES);
    ids.set(dir, oid);

    if (oid !== null) add(oid);

    for (const e of dir.entries.values()) if (!isDir(e) && isNew(e)) add(e.oid);
  }

  const writing = writingBytes(root, made.size);

  edit.reserve("bytes", writing).settle(0);

  return { tree: ids.get(root) ?? "", made, writing, encoded: encodedTrees(root) };
}

function encodedTrees(root: Dir): number {
  let bytes = 0;

  for (const dir of below(root)) bytes += encodedAtMost(dir);

  return bytes;
}

function writingBytes(root: Dir, made: number): number {
  let most = 0;
  let dirs = 0;

  for (const dir of below(root)) {
    dirs++;
    most = Math.max(most, encodingBytes(dir) + 2 * deflateBound(encodedAtMost(dir)));
  }

  return EDITED_ID_BYTES * (dirs + made) + most;
}

export async function writeTree(batch: ObjectBatch, root: Dir, max: number, edit: Meter): Promise<void> {
  const ids = new Map<Dir, string | null>();
  const written = new Set<string>();

  for (const dir of below(root)) {
    for (const e of dir.entries.values()) {
      if (isDir(e) || !isNew(e) || written.has(e.oid)) continue;

      edit.charge("bytes", EDITED_ID_BYTES);
      written.add(e.oid);
      await batch.put("blob", bytesOf(e.content), e.oid);
    }

    const encoding = edit.reserve("bytes", encodingBytes(dir) + 2 * deflateBound(encodedAtMost(dir)));
    const tree = encoded(dir, root, ids, max);
    const oid = tree === null ? null : await batch.put("tree", tree);

    encoding.settle(0);
    edit.charge("bytes", EDITED_ID_BYTES);
    ids.set(dir, oid);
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

type Trees = Map<string, Map<PathKey, RawEntry>>;

function diffEntries(d: Db, oid: string | null, loaded: Trees, seen: Trees): Map<PathKey, RawEntry> {
  if (oid === null) return new Map();

  const cached = seen.get(oid);

  if (cached) {
    d.meter.charge("items", cached.size);

    return cached;
  }

  const entries = loaded.get(oid);

  if (!entries) throw new Error(`diff did not load tree ${oid}`);

  seen.set(oid, entries);

  return entries;
}

function compareEntries(leftEntries: Map<PathKey, RawEntry>, rightEntries: Map<PathKey, RawEntry>, pathPrefix: PathKey, changed: (change: PathChange) => void, next: TreeDiffFrame[]) {
  for (const name of new Set([...leftEntries.keys(), ...rightEntries.keys()])) {
    const leftEntry = leftEntries.get(name);
    const rightEntry = rightEntries.get(name);
    const leftFile = leftEntry?.mode === TREE_MODE ? undefined : leftEntry;
    const rightFile = rightEntry?.mode === TREE_MODE ? undefined : rightEntry;
    const path = pathPrefix + name;

    if (leftFile && rightFile && (leftFile.oid !== rightFile.oid || leftFile.mode !== rightFile.mode)) changed({ path, status: "modified" });
    else if (leftFile && !rightFile) changed({ path, status: "deleted" });
    else if (rightFile && !leftFile) changed({ path, status: "added" });

    const leftSubtree = leftEntry?.mode === TREE_MODE ? leftEntry.oid : null;
    const rightSubtree = rightEntry?.mode === TREE_MODE ? rightEntry.oid : null;

    if (leftSubtree !== rightSubtree) next.push({ leftTree: leftSubtree, rightTree: rightSubtree, pathPrefix: `${path}/` });
  }
}

export async function diffTrees(d: Db, fromTree: string, toTree: string): Promise<PathChange[]> {
  const changes: PathChange[] = [];
  const seen: Trees = new Map();
  let pathBytes = 0;

  const changed = (change: PathChange) => {
    pathBytes += change.path.length;

    if (pathBytes > READ_BYTES) throw new LimitError(`the paths of this diff come to over ${READ_BYTES / 2 ** 20} MiB together`);

    changes.push(change);
  };

  let level: TreeDiffFrame[] = fromTree === toTree ? [] : [{ leftTree: fromTree, rightTree: toTree, pathPrefix: "" }];

  while (level.length) {
    const next: TreeDiffFrame[] = [];

    for (const frames of chunks(level, READ_BATCH_IDS / 2)) {
      const need = new Set<string>();

      for (const { leftTree, rightTree } of frames) {
        if (leftTree !== null && !seen.has(leftTree)) need.add(leftTree);

        if (rightTree !== null && !seen.has(rightTree)) need.add(rightTree);
      }

      const loaded = await readTreeBatch(d, [...need]);

      for (const { leftTree, rightTree, pathPrefix } of frames) {
        const left = diffEntries(d, leftTree, loaded, seen);
        const right = diffEntries(d, rightTree, loaded, seen);

        compareEntries(left, right, pathPrefix, changed, next);
      }
    }

    level = next;
  }

  return changes;
}
