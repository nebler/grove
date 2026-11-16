// Files at a commit: a commit's tree as paths, and new trees written from paths.
import { NotFoundError } from "./errors.js";
import { type Commit, type TreeEntry, encodeTree, parseCommit, parseTree } from "./format/objects.js";
import type { Sql } from "./sql.js";
import { fullRef, getMeta, getObject, getRefs, putObject } from "./storage.js";

export const TREE = "40000";
export const SUBMODULE = "160000";

export async function readCommitObject(d: Sql, oid: string): Promise<Commit | null> {
  const c = await getObject(d, oid);

  return c?.type === "commit" ? parseCommit(c.data) : null;
}

/** A commit id for `ref`: a branch, a full ref name, HEAD (the default branch) or a commit id. */
export async function resolve(d: Sql, ref: string): Promise<string | null> {
  if (/^[0-9a-f]{40}$/.test(ref)) return ref;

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
export async function flatten(d: Sql, treeOid: string, prefix = "", out = new Map<string, TreeEntry>()): Promise<Map<string, TreeEntry>> {
  const t = await getObject(d, treeOid);

  if (!t) throw new Error(`missing tree ${treeOid}`);

  for (const e of parseTree(t.data)) {
    const path = prefix + e.name;

    if (e.mode === TREE) await flatten(d, e.oid, `${path}/`, out);
    else out.set(path, e);
  }

  return out;
}

interface Dir {
  files: TreeEntry[];
  dirs: Map<string, Dir>;
}

/** Writes the trees for a flat path -> entry map and returns the root tree's id. */
export async function buildTree(d: Sql, files: Map<string, TreeEntry>): Promise<string> {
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

    dir.files.push({ ...e, name });
  }

  const write = async (dir: Dir): Promise<string> => {
    const entries = [...dir.files];

    for (const [name, sub] of dir.dirs) entries.push({ mode: TREE, name, oid: await write(sub) });

    return putObject(d, "tree", encodeTree(entries));
  };

  return write(root);
}

/** The entry at `path` in `treeOid` ("" is the tree itself), or null. */
export async function findPath(d: Sql, treeOid: string, path: string): Promise<TreeEntry | null> {
  let entry: TreeEntry = { mode: TREE, name: "", oid: treeOid };

  for (const part of path.split("/").filter(Boolean)) {
    if (entry.mode !== TREE) return null;

    const t = await getObject(d, entry.oid);
    const next = t ? parseTree(t.data).find((e) => e.name === part) : undefined;

    if (!next) return null;

    entry = next;
  }

  return entry;
}

/** Checks a path a caller wants to write: relative, no empty, "." or ".." parts, no .git. */
export function validPath(path: string): boolean {
  const parts = path.split("/");

  return parts.every((p) => p !== "" && p !== "." && p !== ".." && p.toLowerCase() !== ".git" && !p.includes("\0"));
}
