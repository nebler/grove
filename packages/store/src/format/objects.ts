// Git's objects: their ids, and the encodings of trees, commits and tags.
import { createHash } from "node:crypto";

export type ObjectType = "commit" | "tree" | "blob" | "tag";

/** The id git uses for "no object": a ref being created or deleted. */
export const ZERO = "0".repeat(40);

const dec = new TextDecoder();

export function hashObject(type: ObjectType, data: Uint8Array): string {
  return createHash("sha1").update(`${type} ${data.length}\0`).update(data).digest("hex");
}

export interface TreeEntry {
  mode: string;
  name: string;
  oid: string;
}

export function parseTree(data: Uint8Array): TreeEntry[] {
  const b = Buffer.from(data);
  const out: TreeEntry[] = [];
  let p = 0;

  while (p < b.length) {
    const sp = b.indexOf(0x20, p);
    const nul = b.indexOf(0, sp);

    if (sp < 0 || nul < 0 || nul + 21 > b.length) throw new Error("truncated tree entry");

    out.push({
      mode: b.subarray(p, sp).toString("ascii"),
      name: b.subarray(sp + 1, nul).toString("utf8"),
      oid: b.subarray(nul + 1, nul + 21).toString("hex"),
    });
    p = nul + 21;
  }

  return out;
}

/** Encodes a tree in git's order: by name, with directories compared as if they ended in "/". */
export function encodeTree(entries: TreeEntry[]): Buffer {
  const key = (e: TreeEntry) => Buffer.from(e.mode === "40000" ? `${e.name}/` : e.name);
  const sorted = entries.toSorted((a, b) => Buffer.compare(key(a), key(b)));

  return Buffer.concat(sorted.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.oid, "hex")]));
}

export interface Commit {
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

export function parseCommit(data: Uint8Array): Commit {
  const s = dec.decode(data);
  const split = s.indexOf("\n\n");
  const head = split < 0 ? s : s.slice(0, split);
  const c: Commit = { tree: "", parents: [], author: "", committer: "", message: split < 0 ? "" : s.slice(split + 2) };

  for (const line of head.split("\n")) {
    const sp = line.indexOf(" ");
    const k = line.slice(0, sp);
    const v = line.slice(sp + 1);

    if (k === "tree") c.tree = v;
    else if (k === "parent") c.parents.push(v);
    else if (k === "author") c.author = v;
    else if (k === "committer") c.committer = v;
  }

  return c;
}

export function encodeCommit(c: Commit): Buffer {
  const lines = [`tree ${c.tree}`, ...c.parents.map((p) => `parent ${p}`), `author ${c.author}`, `committer ${c.committer}`];

  return Buffer.from(`${lines.join("\n")}\n\n${c.message}`);
}

/** The object an annotated tag points at. */
export function tagTarget(data: Uint8Array): string | null {
  return /^object ([0-9a-f]{40})/.exec(dec.decode(data))?.[1] ?? null;
}

const OBJECT_TYPES = new Set<string>(["commit", "tree", "blob", "tag"]);

const isObjectType = (s: string | undefined): s is ObjectType => s !== undefined && OBJECT_TYPES.has(s);

/** The type an annotated tag says its object is. */
export function tagTargetType(data: Uint8Array): ObjectType | null {
  const t = /^type (\w+)$/m.exec(dec.decode(data))?.[1];

  return isObjectType(t) ? t : null;
}

