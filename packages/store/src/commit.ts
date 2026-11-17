// The file API's writes: a commit of changed paths on top of a branch, in one transaction that
// moves the branch only if it is still where it was read.
import { ConflictError, InputError, LimitError } from "./errors.js";
import { type PathKey, commitAt, keyOf, validPath } from "./files.js";
import { type Commit, encodeCommit } from "./format/objects.js";
import { type RefChange, moveRefs, validRefName } from "./refs.js";
import type { Limits } from "./seams.js";
import type { Sql } from "./sql.js";
import { getRef, putObject } from "./storage.js";
import { type Content, editTree } from "./trees.js";

export interface Person {
  name: string;
  email: string;
}

export interface CommitInput {
  /** The branch to commit to; the default branch when left out. */
  branch?: string;
  /** Where the branch must be: a commit id, or null for a new branch. Left out, it isn't checked. */
  expect?: string | null;
  /** Each path's new content, or null to delete the file or directory there. */
  changes: Record<string, Uint8Array | string | null>;
  message: string;
  author?: Person;
}

const GROVE: Person = { name: "grove", email: "grove@localhost" };

function signature(who: Person, at: Date): string {
  return `${who.name} <${who.email}> ${Math.floor(at.getTime() / 1000)} +0000`;
}

/** Git's rule for a name or an email in a commit: no "<", ">", newline or NUL, which would break its header line. */
const plain = (s: string) => !/[<>\n\0]/.test(s);

/** The most directories a commit's path goes through: git's core.maxTreeDepth, 2,048. */
export const MAX_PATH_DEPTH = 2048;

/** How many "/" `path` holds, counted up to `max + 1`. */
function slashes(path: string, max: number): number {
  let n = 0;

  for (let i = path.indexOf("/"); i >= 0 && n <= max; i = path.indexOf("/", i + 1)) n++;

  return n;
}

/**
 * Refuses a commit before anything is read: a bad branch, path, author or message, a path deeper
 * than MAX_PATH_DEPTH, a file over the limit, or more in all than a push may carry.
 */
export function checkCommit(c: CommitInput, branch: string, limits: Limits) {
  if (!validRefName(branch)) throw new InputError(`not a branch name: ${branch}`);

  if (c.author && !(plain(c.author.name) && plain(c.author.email))) throw new InputError("an author's name and email can't hold <, >, a newline or NUL");

  if (c.message.includes("\0")) throw new InputError("a commit message can't hold NUL");

  let total = Buffer.byteLength(c.message);

  for (const [path, content] of Object.entries(c.changes)) {
    // Counted before the path is split: a deep one would make a string per directory first.
    if (slashes(path, MAX_PATH_DEPTH) > MAX_PATH_DEPTH) throw new InputError(`${path.slice(0, 100)}…: over ${MAX_PATH_DEPTH} directories deep`);

    if (!validPath(path)) throw new InputError(`not a path a commit can write: ${path.slice(0, 100)}`);

    const size = content === null ? 0 : Buffer.byteLength(content);

    if (size > limits.maxFileBytes) throw new LimitError(`${path} is over the limit of ${limits.maxFileBytes >> 20} MiB per file`);

    total += size + Buffer.byteLength(path);

    if (total > limits.maxPushBytes) throw new LimitError(`the commit is over the limit of ${limits.maxPushBytes >> 20} MiB a push may carry`);
  }

  // With "/" as NUL (which no path holds), a path sorts right before the paths under it.
  const written = Object.entries(c.changes).flatMap(([path, content]) => (content === null ? [] : [path.replaceAll("/", "\0")])).sort();

  for (const [i, p] of written.entries()) {
    const next = written[i + 1];

    if (next?.startsWith(`${p}\0`)) throw new InputError(`${p.replaceAll("\0", "/")} and ${next.replaceAll("\0", "/")}: a path can't be a file and a directory at once`);
  }
}

/** Commits `c` on `branch` (a full ref name) in `tx`. */
export async function writeCommit(tx: Sql, branch: string, c: CommitInput): Promise<{ commit: string; moved: RefChange }> {
  const at = new Date();
  const current = await getRef(tx, branch);

  if (c.expect !== undefined && c.expect !== current) throw new ConflictError(branch, c.expect, current);

  const changes = Object.entries(c.changes).map(([path, content]): [PathKey, Content | null] => [keyOf(path), content]);
  const tree = await editTree(tx, current ? (await commitAt(tx, current)).commit.tree : null, changes, (content) => putObject(tx, "blob", Buffer.from(content)));
  const who = c.author ?? GROVE;

  const commit: Commit = {
    tree,
    parents: current ? [current] : [],
    author: signature(who, at),
    committer: signature(who, at),
    message: c.message.endsWith("\n") ? c.message : `${c.message}\n`,
  };

  const oid = await putObject(tx, "commit", encodeCommit(commit));
  const [result] = await moveRefs(tx, [{ name: branch, expect: current, to: oid }]);

  // The branch was read in this transaction and its name checked; what can still refuse the move
  // is git's check of what the commit holds, such as a .gitmodules git would refuse.
  if (!result?.ok) throw new InputError(`commit refused: ${result?.reason ?? "no result"}`);

  return { commit: oid, moved: result.change };
}
