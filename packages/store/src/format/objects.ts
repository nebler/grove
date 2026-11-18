// Git's objects: their ids, and the encodings of trees, commits and tags, read the way git reads
// them. What makes one well formed is fsck.ts's job; these read what is there.
import { createHash } from "node:crypto";

export type ObjectType = "commit" | "tree" | "blob" | "tag";

/** The id git uses for "no object": a ref being created or deleted. */
export const ZERO = "0".repeat(40);

const dec = new TextDecoder();

export function hashObject(type: ObjectType, data: Uint8Array): string {
  return createHash("sha1").update(`${type} ${data.length}\0`).update(data).digest("hex");
}

/** A tree entry as callers see it: its name as text (UTF-8; other bytes become U+FFFD). */
export interface TreeEntry {
  mode: string;
  name: string;
  oid: string;
}

/** A tree entry with its name as the bytes git stores, which need not be UTF-8. */
export interface RawEntry {
  mode: string;
  name: Buffer;
  oid: string;
}

export const TREE_MODE = "40000";
export const SUBMODULE_MODE = "160000";

/** A tree's entries one at a time, so a walk holds one entry of a large tree, not all of them. */
export function* rawEntries(data: Uint8Array): Generator<RawEntry> {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let p = 0;

  while (p < b.length) {
    const sp = b.indexOf(0x20, p);
    const nul = b.indexOf(0, sp);

    if (sp < 0 || nul < 0 || nul + 21 > b.length) throw new Error("truncated tree entry");

    yield { mode: b.subarray(p, sp).toString("latin1"), name: b.subarray(sp + 1, nul), oid: b.subarray(nul + 1, nul + 21).toString("hex") };
    p = nul + 21;
  }
}

export const parseRawTree = (data: Uint8Array): RawEntry[] => [...rawEntries(data)];

export function parseTree(data: Uint8Array): TreeEntry[] {
  return parseRawTree(data).map((e) => ({ mode: e.mode, name: e.name.toString("utf8"), oid: e.oid }));
}

/** The key git sorts a tree's entries by: the name, with a directory's compared as if it ended in "/". */
export const sortKey = (e: RawEntry) => (e.mode === TREE_MODE ? Buffer.concat([e.name, Buffer.from("/")]) : e.name);

/** Encodes a tree in git's order. */
export function encodeTree(entries: RawEntry[]): Buffer {
  const sorted = entries.toSorted((a, b) => Buffer.compare(sortKey(a), sortKey(b)));

  return Buffer.concat(sorted.flatMap((e) => [Buffer.from(`${e.mode} `), e.name, Buffer.from([0]), Buffer.from(e.oid, "hex")]));
}

export interface Commit {
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

/** A commit's or tag's header lines (before the first blank line, one character per byte), and what follows. */
interface Header {
  lines: string[];
  body: string;
}

function headerOf(data: Uint8Array): Header {
  const s = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("latin1");
  const split = s.indexOf("\n\n");
  const head = split < 0 ? s.replace(/\n$/, "") : s.slice(0, split);

  return { lines: head.split("\n"), body: split < 0 ? "" : s.slice(split + 2) };
}

const text = (latin1: string) => dec.decode(Buffer.from(latin1, "latin1"));

/**
 * Reads a commit as git does (commit.c's parse_commit_buffer): the tree on the first line, the
 * parents on the lines right after it, then the first author and committer lines.
 */
export function parseCommit(data: Uint8Array): Commit {
  const { lines, body } = headerOf(data);
  const c: Commit = { tree: "", parents: [], author: "", committer: "", message: text(body) };
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let i = 0;
  let at = 0;

  // The ids are copied out of the bytes: a slice of the header would keep the whole commit's text
  // alive as long as the id, and walks keep ids of every commit (a clone's, a push's check).
  const id = (key: number) => {
    const line = lines[i++] ?? "";
    const v = b.toString("latin1", at + key, at + line.length);

    at += line.length + 1;

    return v;
  };

  if (lines[0]?.startsWith("tree ")) c.tree = id(5);

  while (lines[i]?.startsWith("parent ") === true) c.parents.push(id(7));

  for (const line of lines.slice(i)) {
    if (!c.author && line.startsWith("author ")) c.author = text(line.slice(7));
    else if (!c.committer && line.startsWith("committer ")) c.committer = text(line.slice(10));
  }

  return c;
}

export function encodeCommit(c: Commit): Buffer {
  const lines = [`tree ${c.tree}`, ...c.parents.map((p) => `parent ${p}`), `author ${c.author}`, `committer ${c.committer}`];

  return Buffer.from(`${lines.join("\n")}\n\n${c.message}`);
}

const OBJECT_TYPES = new Set<string>(["commit", "tree", "blob", "tag"]);

export const isObjectType = (s: string | undefined): s is ObjectType => s !== undefined && OBJECT_TYPES.has(s);

export interface Tag {
  object: string;
  type: ObjectType;
}

/** An annotated tag's object and the type it says that is, from its first two lines as git reads them; null if they aren't there. */
export function parseTag(data: Uint8Array): Tag | null {
  const { lines } = headerOf(data);
  const object = /^object ([0-9a-f]{40})$/.exec(lines[0] ?? "")?.[1];
  const type = /^type (.*)$/.exec(lines[1] ?? "")?.[1];

  return object !== undefined && isObjectType(type) ? { object, type } : null;
}

/** The object an annotated tag points at. */
export const tagTarget = (data: Uint8Array): string | null => parseTag(data)?.object ?? null;
