// Files at a commit: a commit's tree as paths, and new trees written from paths.
//
// A git name is bytes, not necessarily UTF-8. Paths here are kept as those bytes, one character
// per byte (latin1 strings, `PathKey`), so a commit rewrites the names it doesn't touch exactly
// as they were; callers' paths (UTF-8 text) become keys with `keyOf`.
import { InputError, NotFoundError } from "./errors.js";
import { isDotGit } from "./format/fsck.js";
import { type Commit, type RawEntry, SUBMODULE_MODE, TREE_MODE, type TreeEntry, encodeTree, parseCommit, parseRawTree, parseTree } from "./format/objects.js";
import type { Sql } from "./sql.js";
import { fullRef, getMeta, getObject, getPublished, getRefs, objectSize, putObject } from "./storage.js";

/** A path as its bytes, one character per byte. */
export type PathKey = string;

export const keyOf = (path: string): PathKey => Buffer.from(path, "utf8").toString("latin1");
export const pathOf = (key: PathKey): string => Buffer.from(key, "latin1").toString("utf8");

const nameBytes = (key: PathKey) => Buffer.from(key, "latin1");

export async function readCommitObject(d: Sql, oid: string): Promise<Commit | null> {
  const c = await getObject(d, oid);

  return c?.type === "commit" ? parseCommit(c.data) : null;
}

/**
 * A commit id for `ref`: a branch, a full ref name, HEAD (the default branch) or a commit id.
 * A commit named by id must be out of quarantine: one a ref has reached (storage.getPublished).
 */
export async function resolve(d: Sql, ref: string): Promise<string | null> {
  if (/^[0-9a-f]{40}$/.test(ref)) return (await getPublished(d, ref))?.type === "commit" ? ref : null;

  const refs = await getRefs(d);
  const name = ref === "HEAD" ? fullRef((await getMeta(d, "defaultBranch")) ?? "main") : ref;

  return refs.get(fullRef(name)) ?? refs.get(name) ?? null;
}

/** The commit at `ref`, or NotFoundError. */
export async function commitAt(d: Sql, ref: string): Promise<{ oid: string; commit: Commit }> {
  const oid = await resolve(d, ref);
  const commit = oid ? await readCommitObject(d, oid) : null;

  if (!oid || !commit) throw new NotFoundError(`no commit at ${ref}`);

  return { oid, commit };
}

/** Flattens a tree into path -> entry (blobs, links and submodules; not directories). */
export async function flatten(d: Sql, treeOid: string, prefix = "", out = new Map<PathKey, RawEntry>()): Promise<Map<PathKey, RawEntry>> {
  const t = await getObject(d, treeOid);

  if (!t) throw new Error(`missing tree ${treeOid}`);

  for (const e of parseRawTree(t.data)) {
    const path = prefix + e.name.toString("latin1");

    if (e.mode === TREE_MODE) await flatten(d, e.oid, `${path}/`, out);
    else out.set(path, e);
  }

  return out;
}

interface Dir {
  files: RawEntry[];
  dirs: Map<PathKey, Dir>;
}

/** Writes the trees for a flat path -> entry map and returns the root tree's id. */
export async function buildTree(d: Sql, files: Map<PathKey, RawEntry>): Promise<string> {
  const root: Dir = { files: [], dirs: new Map() };

  for (const [path, e] of files) {
    const parts = path.split("/");
    const name = parts.pop() ?? path;
    let dir = root;

    for (const part of parts) {
      let sub = dir.dirs.get(part);

      if (!sub) {
        sub = { files: [], dirs: new Map() };
        dir.dirs.set(part, sub);
      }

      dir = sub;
    }

    dir.files.push({ ...e, name: nameBytes(name) });
  }

  const write = async (dir: Dir): Promise<string> => {
    const entries = [...dir.files];

    for (const [name, sub] of dir.dirs) entries.push({ mode: TREE_MODE, name: nameBytes(name), oid: await write(sub) });

    return putObject(d, "tree", encodeTree(entries));
  };

  return write(root);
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

/**
 * Applies a commit's changes (paths as keys) to a tree's files. A path is a file or a directory,
 * never both: writing a file replaces a directory at its path and any file at one of its
 * parents' paths; deleting a path deletes the file or the whole directory there. Writing both a
 * path and one under it in one commit is refused.
 */
export async function applyChanges(files: Map<PathKey, RawEntry>, changes: [PathKey, string | Uint8Array | null][], blob: (content: string | Uint8Array) => Promise<string>) {
  const written = changes.flatMap(([path, content]) => (content === null ? [] : [path]));

  for (const p of written) {
    const under = written.find((q) => q.startsWith(`${p}/`));

    if (under !== undefined) throw new InputError(`${pathOf(p)} and ${pathOf(under)}: a path can't be a file and a directory at once`);
  }

  for (const [path, content] of changes) {
    // A Map's iteration skips what is deleted meanwhile.
    for (const existing of files.keys()) if (existing.startsWith(`${path}/`)) files.delete(existing);

    if (content === null) {
      files.delete(path);
      continue;
    }

    for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) files.delete(path.slice(0, i));

    files.set(path, { mode: "100644", name: nameBytes(path), oid: await blob(content) });
  }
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
