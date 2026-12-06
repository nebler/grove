import { isUtf8 } from "node:buffer";
import { MAX_PATH_BYTES, MAX_TAG_CHAIN_DEPTH, READ_BATCH_IDS } from "./limits.js";
import type { Db, GitObject, Sized } from "./db.js";
import { InputError, MissingObject, NotFoundError } from "./errors.js";
import { type Commit, type RawEntry, SUBMODULE_MODE, TREE_MODE, type TreeEntry, isOid, parseCommit, rawEntries } from "./format/objects.js";
import { isDotGit } from "./format/addon.js";
import { chunks } from "./sql.js";
import { fullRef } from "./storage.js";

export type PathKey = string;

export const keyOf = (path: string): PathKey => Buffer.from(path, "utf8").toString("latin1");
export const pathOf = (key: PathKey): string => Buffer.from(key, "latin1").toString("utf8");

async function mustRead(d: Db, oid: string) {
  return (await d.object(oid)) ?? missing(oid);
}

const missing = (oid: string): never => {
  throw new MissingObject(`missing object ${oid}`);
};

export async function readCommitObject(d: Db, oid: string): Promise<Commit | null> {
  const c = await mustRead(d, oid);

  return c.type === "commit" ? parseCommit(c.data) : null;
}

export async function* treeEntries(d: Db, oid: string): AsyncGenerator<RawEntry> {
  yield* chargedTreeEntries(d, oid, await mustRead(d, oid));
}

function* chargedTreeEntries(d: Db, oid: string, tree: GitObject): Generator<RawEntry> {
  if (tree.type !== "tree") throw new Error(`${oid} is a ${tree.type}, not a tree`);

  for (const e of rawEntries(tree.data)) {
    d.meter.charge("items", 1);
    yield e;
  }
}

export async function peelMany(d: Db, oids: Iterable<string>): Promise<Map<string, string>> {
  const peeled = new Map<string, string>();
  const links = new Map<string, string | null | undefined>();
  const pending = new Map<string, string>();

  for (const oid of oids) pending.set(oid, oid);

  for (let depth = 0; pending.size && depth <= MAX_TAG_CHAIN_DEPTH; depth++) {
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

export async function peel(d: Db, oid: string): Promise<string | null> {
  return (await peelMany(d, [oid])).get(oid) ?? null;
}

async function namedRef(d: Db, ref: string, withCommit: boolean) {
  const name = ref === "HEAD" ? fullRef((await d.meta("defaultBranch")) ?? "main") : ref;

  return d.namedReadRef(fullRef(name), name, withCommit);
}

async function refTarget(d: Db, name: string, oid: string): Promise<string> {
  return name.startsWith("refs/heads/") ? oid : ((await peel(d, oid)) ?? oid);
}

export async function resolve(d: Db, ref: string): Promise<string | null> {
  if (!ref.isWellFormed()) return null;

  if (isOid(ref)) return (await d.publishedType(ref)) === "commit" ? ref : null;

  const tip = await namedRef(d, ref, false);

  return tip === null ? null : refTarget(d, tip.name, tip.oid);
}

export async function readCommitAt(d: Db, ref: string): Promise<{ oid: string; commit: Commit } | null> {
  if (!ref.isWellFormed()) return null;

  if (isOid(ref)) {
    const object = await d.publishedObjectOfType(ref, "commit");

    return object === null ? null : { oid: ref, commit: parseCommit(object.data) };
  }

  const tip = await namedRef(d, ref, true);

  if (tip === null) return null;

  if (tip.body !== null) return { oid: tip.oid, commit: parseCommit(tip.body) };

  const oid = await refTarget(d, tip.name, tip.oid);
  const commit = await readCommitObject(d, oid);

  return commit === null ? null : { oid, commit };
}

export async function commitAt(d: Db, ref: string): Promise<{ oid: string; commit: Commit }> {
  const found = await readCommitAt(d, ref);

  if (found === null) throw new NotFoundError(`no commit at ${ref}`);

  return found;
}

async function entryNamed(d: Db, oid: string, name: Buffer): Promise<RawEntry | null> {
  for await (const e of treeEntries(d, oid)) if (e.name.equals(name)) return e;

  return null;
}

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
  size: number;
}

async function entryAt(d: Db, ref: string, path: string): Promise<RawEntry | null> {
  const found = await readCommitAt(d, ref);

  return found === null ? null : findPath(d, found.commit.tree, path);
}

const isFile = (e: RawEntry) => e.mode !== TREE_MODE && e.mode !== SUBMODULE_MODE;

async function fileBytes(d: Db, oid: string): Promise<Buffer> {
  return (await d.fileBytes(oid, false)) ?? missing(oid);
}

export async function readFile(d: Db, ref: string, path: string): Promise<Uint8Array | null> {
  const e = await entryAt(d, ref, path);

  return e && isFile(e) ? fileBytes(d, e.oid) : null;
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

function* treeEntryBatches(d: Db, entries: Iterable<RawEntry>): Generator<RawEntry[]> {
  let batch: RawEntry[] = [];

  for (const entry of entries) {
    batch.push(entry);

    if (batch.length === READ_BATCH_IDS || d.meter.left("items") === 0) {
      yield batch;
      batch = [];
    }
  }

  if (batch.length) yield batch;
}

function childPath(prefix: string, name: string): string {
  return prefix ? `${prefix}/${name}` : name;
}

function nameOf(entry: RawEntry, prefix: string): string {
  if (!isUtf8(entry.name)) throw new InputError(`${prefix || "the root"} holds a name that is not UTF-8 (hex ${entry.name.toString("hex")}), which no path can name`);

  return entry.name.toString("utf8");
}

const canonicalDir = (dir: string) => dir.split("/").filter(Boolean).join("/");

async function childTreeRows(d: Db, entries: RawEntry[], prefix: string): Promise<Map<string, Sized>> {
  const ids = new Set<string>();

  for (const entry of entries) {
    if (entry.mode === TREE_MODE && isUtf8(entry.name) && Buffer.byteLength(childPath(prefix, entry.name.toString("utf8"))) <= MAX_PATH_BYTES) ids.add(entry.oid);
  }

  return new Map(ids.size < 2 ? [] : (await d.lookUp([...ids])).map((row) => [row.oid, row]));
}

async function treeBody(d: Db, oid: string, row?: Sized): Promise<GitObject> {
  if (row === undefined) return mustRead(d, oid);

  for await (const body of d.bodies([row])) return body;

  return missing(oid);
}

async function* filesBelow(d: Db, tree: string, dir: string): AsyncGenerator<{ path: string; entry: RawEntry }> {
  const top = canonicalDir(dir);
  const root = await findPath(d, tree, top);

  async function* visit(tree: string, prefix: string, row?: Sized): AsyncGenerator<{ path: string; entry: RawEntry }> {
    const entries = chargedTreeEntries(d, tree, await treeBody(d, tree, row));

    for (const batch of treeEntryBatches(d, entries)) {
      const children = await childTreeRows(d, batch, prefix);

      for (const entry of batch) {
        const path = childPath(prefix, nameOf(entry, prefix));

        if (entry.mode !== TREE_MODE) {
          yield { path, entry };
          continue;
        }

        if (Buffer.byteLength(path) > MAX_PATH_BYTES) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH_BYTES} bytes`);

        const prefetched = children.get(entry.oid);

        children.delete(entry.oid);
        yield* visit(entry.oid, path, prefetched);
      }
    }
  }

  if (root?.mode === TREE_MODE) yield* visit(root.oid, top);
}

export async function filePaths(d: Db, ref: string, dir: string): Promise<string[]> {
  const out: string[] = [];
  const found = await readCommitAt(d, ref);

  if (found === null) return out;

  for await (const { path } of filesBelow(d, found.commit.tree, dir)) {
    d.meter.charge("bytes", Buffer.byteLength(path));
    out.push(path);
  }

  return out;
}

export interface ExportedFile {
  path: string;
  mode: string;
  bytes: Uint8Array;
}

export async function* exportedFiles(d: Db, tree: string, dir: string, reader: () => Db): AsyncGenerator<ExportedFile> {
  for await (const { path, entry } of filesBelow(d, tree, dir)) {
    if (isFile(entry)) yield { path, mode: entry.mode, bytes: await fileBytes(reader(), entry.oid) };
  }
}

type NamedEntries = Map<string, RawEntry>;

export async function readTrees(d: Db, oids: string[], use: (oid: string, tree: Buffer) => void): Promise<void> {
  for (const part of chunks(oids, READ_BATCH_IDS)) {
    const found = await d.lookUp(part);
    const read = new Set<string>();

    for (const s of found) if (s.type !== "tree") throw new Error(`${s.oid} is a ${s.type}, not a tree`);

    d.meter.reserve("bytes", found.reduce((n, s) => n + (s.z ? 0 : s.size), 0)).settle(0);

    for await (const tree of d.bodies(found)) {
      read.add(tree.oid);
      use(tree.oid, tree.data);
    }

    for (const oid of part) if (!read.has(oid)) throw new MissingObject(`missing object ${oid}`);
  }
}

export async function readTreeBatch(d: Db, oids: string[]): Promise<Map<string, NamedEntries>> {
  const trees = new Map<string, NamedEntries>();

  await readTrees(d, oids, (oid, data) => {
    const entries: NamedEntries = new Map();

    for (const e of chargedTreeEntries(d, oid, { type: "tree", data })) {
      const name = e.name.toString("latin1");

      if (!entries.has(name)) entries.set(name, e);
    }

    trees.set(oid, entries);
  });

  return trees;
}

interface PathLookup {
  parts: string[];
  entry: RawEntry | null;
}

async function lookUpPaths(d: Db, trees: Map<string, NamedEntries>, paths: string[], root: RawEntry): Promise<PathLookup[]> {
  const lookups: PathLookup[] = paths.map((path) => ({ parts: path.split("/").filter(Boolean), entry: root }));
  let pending = lookups;

  for (let depth = 0; pending.length; depth++) {
    const needed = new Set<string>();
    const steps: { lookup: PathLookup; tree: string; part: string }[] = [];

    for (const lookup of pending) {
      const part = lookup.parts[depth];

      if (part === undefined) continue;

      if (lookup.entry?.mode === TREE_MODE) {
        const tree = lookup.entry.oid;

        if (!trees.has(tree)) needed.add(tree);

        steps.push({ lookup, tree, part });
      } else lookup.entry = null;
    }

    for (const [oid, entries] of await readTreeBatch(d, [...needed])) trees.set(oid, entries);

    for (const { lookup, tree, part } of steps) lookup.entry = trees.get(tree)?.get(keyOf(part)) ?? null;

    pending = steps.map(({ lookup }) => lookup);
  }

  return lookups;
}

async function fileBatch(d: Db, lookups: PathLookup[]): Promise<(Buffer | null)[]> {
  const oids: string[] = [];
  const positions: number[] = [];
  const out: (Buffer | null)[] = lookups.map(() => null);

  for (const [i, { entry }] of lookups.entries()) {
    if (entry && isFile(entry)) {
      positions.push(i);
      oids.push(entry.oid);
    }
  }

  if (oids.length === 1) {
    const [oid] = oids;
    const [position] = positions;

    if (oid !== undefined && position !== undefined) out[position] = await fileBytes(d, oid);

    return out;
  }

  let next = 0;

  for await (const [oid, body] of d.bodiesInOrder(oids)) {
    const position = positions[next++];

    if (position === undefined) throw new Error(`unexpected file ${oid} in a read batch`);

    out[position] = Buffer.from((body ?? missing(oid)).data);
  }

  return out;
}

export async function readFiles(d: Db, ref: string, paths: string[]): Promise<(Buffer | null)[]> {
  const found = await readCommitAt(d, ref);

  if (found === null) return paths.map(() => null);

  const root = { mode: TREE_MODE, name: Buffer.alloc(0), oid: found.commit.tree };
  const trees = new Map<string, NamedEntries>();
  const out: (Buffer | null)[] = [];

  for (const pathsBatch of chunks(paths, READ_BATCH_IDS)) {
    const lookups = await lookUpPaths(d, trees, pathsBatch, root);

    out.push(...await fileBatch(d, lookups));
  }

  return out;
}

export async function listTree(d: Db, oid: string): Promise<TreeEntry[]> {
  const out: TreeEntry[] = [];

  for await (const e of treeEntries(d, oid)) out.push({ mode: e.mode, name: e.name.toString("utf8"), oid: e.oid });

  return out;
}

export function validPath(path: string): boolean {
  if (!path.isWellFormed()) return false;

  const parts = path.split("/");

  return parts.every((p) => p !== "" && p !== "." && p !== ".." && !p.includes("\0") && !isDotGit(Buffer.from(p, "utf8")));
}
