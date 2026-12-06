import { MAX_PATH_BYTES, MAX_TAG_CHAIN_DEPTH, READ_BATCH_IDS } from "./limits.js";
import type { Db, GitObject } from "./db.js";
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

async function entryReachableByDecodedName(d: Db, tree: string, entry: RawEntry, name: string): Promise<RawEntry | null> {
  const decodedKey = Buffer.from(name);

  return decodedKey.equals(entry.name) ? entry : entryNamed(d, tree, decodedKey);
}

async function* filesBelow(d: Db, ref: string, dir: string): AsyncGenerator<{ path: string; entry: RawEntry }> {
  const root = await entryAt(d, ref, dir);

  async function* visit(tree: string, prefix: string): AsyncGenerator<{ path: string; entry: RawEntry }> {
    for await (const entry of treeEntries(d, tree)) {
      const name = entry.name.toString("utf8");
      const path = prefix ? `${prefix}/${name}` : name;

      if (entry.mode !== TREE_MODE) {
        yield { path, entry };
        continue;
      }

      if (Buffer.byteLength(path) > MAX_PATH_BYTES) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH_BYTES} bytes`);

      const child = await entryReachableByDecodedName(d, tree, entry, name);

      if (child?.mode === TREE_MODE) yield* visit(child.oid, path);
    }
  }

  if (root?.mode === TREE_MODE) yield* visit(root.oid, dir);
}

export async function filePaths(d: Db, ref: string, dir: string): Promise<string[]> {
  const out: string[] = [];

  for await (const { path } of filesBelow(d, ref, dir)) {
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

export async function* exportedFiles(d: Db, ref: string, dir: string, reader: () => Db): AsyncGenerator<ExportedFile> {
  for await (const { path, entry } of filesBelow(d, ref, dir)) {
    if (isFile(entry)) yield { path, mode: entry.mode, bytes: await fileBytes(reader(), entry.oid) };
  }
}

type NamedEntries = Map<string, RawEntry>;

export async function readTreeBatch(d: Db, oids: string[]): Promise<Map<string, NamedEntries>> {
  const trees = new Map<string, NamedEntries>();

  for await (const body of d.bodies(await d.lookUp(oids))) {
    const entries: NamedEntries = new Map();

    for (const e of chargedTreeEntries(d, body.oid, body)) entries.set(e.name.toString("latin1"), e);

    trees.set(body.oid, entries);
  }

  for (const oid of oids) if (!trees.has(oid)) missing(oid);

  return trees;
}

async function namedEntries(d: Db, trees: Map<string, NamedEntries>, oid: string): Promise<NamedEntries> {
  const known = trees.get(oid);

  if (known) return known;

  const named: NamedEntries = new Map();

  for await (const e of treeEntries(d, oid)) {
    const key = e.name.toString("latin1");

    if (!named.has(key)) named.set(key, e);
  }

  trees.set(oid, named);

  return named;
}

async function entryIn(d: Db, trees: Map<string, NamedEntries>, root: string, path: string): Promise<RawEntry | null> {
  let entry: RawEntry | undefined = { mode: TREE_MODE, name: Buffer.alloc(0), oid: root };

  for (const part of path.split("/").filter(Boolean)) {
    if (entry.mode !== TREE_MODE) return null;

    entry = (await namedEntries(d, trees, entry.oid)).get(Buffer.from(part, "utf8").toString("latin1"));

    if (entry === undefined) return null;
  }

  return entry;
}

export async function readFiles(d: Db, ref: string, paths: string[]): Promise<(Buffer | null)[]> {
  const found = await readCommitAt(d, ref);
  const trees = new Map<string, NamedEntries>();
  const out: (Buffer | null)[] = [];

  for (const path of paths) {
    const e = found === null ? null : await entryIn(d, trees, found.commit.tree, path);

    out.push(e && isFile(e) ? await fileBytes(d, e.oid) : null);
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
