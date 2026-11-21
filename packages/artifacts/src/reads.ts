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

export function contentType(bytes: Uint8Array): string {
  return !bytes.includes(0) && isUtf8(bytes) ? TEXT : BINARY;
}

async function translateReadLimitError<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (e instanceof LimitError) fail("MEMORY_LIMIT", `cannot be buffered safely: ${e.message.slice(0, 200)}`);

    throw e;
  }
}

async function assertPublishedObjectType(repo: Reader, hash: string, type: "commit" | "tree"): Promise<boolean> {
  const stored = await repo.typeOf(hash);

  if (stored !== null && stored !== type) fail("INTERNAL_ERROR", `the object is a ${stored}, not a ${type}`);

  return stored !== null;
}

export function readLog(repo: Reader, o: CheckedLog): Promise<CommitMetadata[]> {
  return translateReadLimitError(async () => (await repo.log(o.ref, { limit: o.limit, offset: o.offset })).map(commitMetadata));
}

export function readCommit(repo: Reader, hash: string): Promise<CommitMetadata | null> {
  return translateReadLimitError(async () => {
    const commit = (await assertPublishedObjectType(repo, hash, "commit")) ? await repo.readCommit(hash) : null;

    return commit && commitMetadata(commit);
  });
}

export function readTree(repo: Reader, hash: string): Promise<ArtifactsTreeEntry[] | null> {
  return translateReadLimitError(async () => {
    const entries = (await assertPublishedObjectType(repo, hash, "tree")) ? await repo.readTree(hash) : null;

    return entries && entries.map(treeEntry);
  });
}

export function readBlob(repo: Reader, hash: string): Promise<Uint8Array | null> {
  return translateReadLimitError(() => repo.readBlob(hash));
}

export function readFile(repo: Reader, args: FileArgs): Promise<FileRead | null> {
  return translateReadLimitError(async () => {
    const bytes = await repo.read(args.ref, args.path);

    return bytes && { bytes, type: contentType(bytes) };
  });
}
