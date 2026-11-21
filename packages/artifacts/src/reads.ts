// Cloudflare's reads of a repo (`log`, `readCommit`, `readTree`, `readBlob`, `readFile`), over
// the store's own: results in Cloudflare's shapes, and the store's errors as Artifacts codes.
// Hosts check the arguments first (input.ts: logOpts, checkHash, fileArgs). The store hides what
// no ref has reached (a refused push's objects in quarantine, a fork's dropped branches), so
// these do too.
import { isUtf8 } from "node:buffer";
import { type CommitInfo, LimitError, type Repository, type TreeEntry } from "grove-store";
import { fail } from "./errors.js";
import type { CheckedLog, FileArgs } from "./input.js";

type Reader = Pick<Repository, "log" | "readCommit" | "readTree" | "readBlob" | "read" | "typeOf">;

export interface Identity {
  name: string;
  email: string;
}

export interface CommitMetadata {
  hash: string;
  treeHash: string;
  message: string;
  author: Identity;
  committer: Identity;
  parents: string[];
  authoredAt: number;
  committedAt: number;
}

export type TreeEntryType = "tree" | "blob" | "symlink" | "gitlink" | "exec";

export interface ArtifactsTreeEntry {
  name: string;
  mode: string;
  hash: string;
  type: TreeEntryType;
}

/** A file's bytes and the content type `readFile` gives its Blob; the host makes the Blob, in its own realm. */
export interface FileRead {
  bytes: Uint8Array;
  type: string;
}

export const TEXT = "text/plain;charset=utf-8";
export const BINARY = "application/octet-stream";

interface Signature {
  who: Identity;
  at: number;
}

const GIT_TIMESTAMP_RE = /^ (\d+) [+-]\d{4}$/;
const GIT_TRAILING_SPACE_RE = /[ \t\n\r]+$/;

/**
 * "Name <email> 1700000000 +0100", as `git fsck --strict` lets it be stored, into its parts. fsck
 * lets a date reach 2^63, so one past 2^53 is the nearest number; the name loses the spaces git
 * strips (space, tab, newline, return), not every character JavaScript calls a space.
 */
function parseGitSignature(line: string, what: string): Signature {
  const emailStart = line.indexOf("<");
  const emailEnd = line.indexOf(">", emailStart);
  const timestamp = Number(GIT_TIMESTAMP_RE.exec(line.slice(emailEnd + 1))?.[1]);

  if (emailStart < 0 || emailEnd < 0 || !Number.isFinite(timestamp)) fail("INTERNAL_ERROR", `the commit's ${what} line is malformed`);

  return { who: { name: line.slice(0, emailStart).replace(GIT_TRAILING_SPACE_RE, ""), email: line.slice(emailStart + 1, emailEnd) }, at: timestamp };
}

export function commitMetadata(c: CommitInfo): CommitMetadata {
  const author = parseGitSignature(c.author, "author");
  const committer = parseGitSignature(c.committer, "committer");

  return {
    hash: c.oid,
    treeHash: c.tree,
    message: c.message.endsWith("\n") ? c.message.slice(0, -1) : c.message,
    author: author.who,
    committer: committer.who,
    parents: c.parents,
    authoredAt: author.at,
    committedAt: committer.at,
  };
}

interface Mode {
  mode: string;
  type: TreeEntryType;
}

/** A stored mode's canonical spelling and type. Git reads 100664 as 100644 (tree-walk.c's canon_mode); fsck lets no other mode in. */
function canonicalTreeMode(stored: string): Mode {
  switch (stored) {
    case "40000":
      return { mode: stored, type: "tree" };
    case "100644":
    case "100664":
      return { mode: "100644", type: "blob" };
    case "100755":
      return { mode: stored, type: "exec" };
    case "120000":
      return { mode: stored, type: "symlink" };
    case "160000":
      return { mode: stored, type: "gitlink" };
    default:
      return fail("INTERNAL_ERROR", `a tree entry has mode ${stored.slice(0, 20)}`);
  }
}

export function treeEntry(e: TreeEntry): ArtifactsTreeEntry {
  const mode = canonicalTreeMode(e.mode);

  return { name: e.name, mode: mode.mode, hash: e.oid, type: mode.type };
}

/**
 * Text or bytes, never a type a browser would run (HTML, SVG, JavaScript): UTF-8 without a NUL
 * is text/plain, anything else application/octet-stream. The name's extension is never read.
 */
export function contentType(bytes: Uint8Array): string {
  return !bytes.includes(0) && isUtf8(bytes) ? TEXT : BINARY;
}

/**
 * Runs a read. The arguments were checked first, so a LimitError is the stored data's size (a
 * blob over the store's READ_BYTES, a tree or history too large to walk): MEMORY_LIMIT. Any
 * other error goes to the host as it is, which logs an unexpected one and keeps its text.
 */
async function translateReadLimitError<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (e instanceof LimitError) fail("MEMORY_LIMIT", `cannot be buffered safely: ${e.message.slice(0, 200)}`);

    throw e;
  }
}

/**
 * Whether `hash` is a `type` to read: false if no ref has reached an object of that id, and
 * INTERNAL_ERROR if one has and it is of another type. Cloudflare's declarations say null "if
 * the object is missing" and INTERNAL_ERROR "if the object is not a valid" commit or tree, where
 * readBlob's say null for both.
 */
async function assertPublishedObjectType(repo: Reader, hash: string, type: "commit" | "tree"): Promise<boolean> {
  const stored = await repo.typeOf(hash);

  if (stored !== null && stored !== type) fail("INTERNAL_ERROR", `the object is a ${stored}, not a ${type}`);

  return stored !== null;
}

/** First parents from `ref`, newest first; [] if the ref doesn't resolve. */
export function readLog(repo: Reader, o: CheckedLog): Promise<CommitMetadata[]> {
  return translateReadLimitError(async () => (await repo.log(o.ref, { limit: o.limit, offset: o.offset })).map(commitMetadata));
}

/** null if no ref has reached an object of that id; INTERNAL_ERROR if one has and it isn't a commit. */
export function readCommit(repo: Reader, hash: string): Promise<CommitMetadata | null> {
  return translateReadLimitError(async () => {
    const commit = (await assertPublishedObjectType(repo, hash, "commit")) ? await repo.readCommit(hash) : null;

    return commit && commitMetadata(commit);
  });
}

/** null if no ref has reached an object of that id; INTERNAL_ERROR if one has and it isn't a tree. */
export function readTree(repo: Reader, hash: string): Promise<ArtifactsTreeEntry[] | null> {
  return translateReadLimitError(async () => {
    const entries = (await assertPublishedObjectType(repo, hash, "tree")) ? await repo.readTree(hash) : null;

    return entries && entries.map(treeEntry);
  });
}

/** null if no ref has reached a blob of that id (another object's id included). */
export function readBlob(repo: Reader, hash: string): Promise<Uint8Array | null> {
  return translateReadLimitError(() => repo.readBlob(hash));
}

/** null if the ref or the path doesn't resolve to a file (a directory or a submodule isn't one). */
export function readFile(repo: Reader, args: FileArgs): Promise<FileRead | null> {
  return translateReadLimitError(async () => {
    const bytes = await repo.read(args.ref, args.path);

    return bytes && { bytes, type: contentType(bytes) };
  });
}
