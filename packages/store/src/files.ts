import { MAX_PATH_BYTES, MAX_TAG_CHAIN_DEPTH, READ_BATCH_IDS } from "./limits.js";
import type { Db } from "./db.js";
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
  const t = await mustRead(d, oid);

  if (t.type !== "tree") throw new Error(`${oid} is a ${t.type}, not a tree`);

  for (const e of rawEntries(t.data)) {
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

export async function resolve(d: Db, ref: string): Promise<string | null> {
  if (!ref.isWellFormed()) return null;

  if (isOid(ref)) return (await d.publishedType(ref)) === "commit" ? ref : null;

  const name = ref === "HEAD" ? fullRef((await d.meta("defaultBranch")) ?? "main") : ref;
  const oid = (await d.ref(fullRef(name))) ?? (await d.ref(name)) ?? (await d.ref(`refs/tags/${name}`));

  return (oid !== null && (await peel(d, oid))) || oid;
}

export async function commitAt(d: Db, ref: string): Promise<{ oid: string; commit: Commit }> {
  const oid = await resolve(d, ref);
  const commit = oid === null ? null : await readCommitObject(d, oid);

  if (oid === null || commit === null) throw new NotFoundError(`no commit at ${ref}`);

  return { oid, commit };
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

async function entryReachableByDecodedName(d: Db, tree: string, entry: RawEntry, name: string): Promise<RawEntry | null> {
  const decodedKey = Buffer.from(name);

  return decodedKey.equals(entry.name) ? entry : entryNamed(d, tree, decodedKey);
}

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

      const child = await entryReachableByDecodedName(d, tree, entry, name);

      if (child?.mode === TREE_MODE) await visit(child.oid, path);
    }
  }

  if (root?.mode === TREE_MODE) await visit(root.oid, dir);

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
