// The file API's writes: a commit of changed paths on top of a branch, in one transaction that
// moves the branch only if it is still where it was read.
import { ConflictError, InputError, LimitError } from "./errors.js";
import { type PathKey, applyChanges, buildTree, commitAt, flatten, keyOf, validPath } from "./files.js";
import { type Commit, type RawEntry, encodeCommit } from "./format/objects.js";
import { type RefChange, moveRefs, validRefName } from "./refs.js";
import type { Limits } from "./seams.js";
import type { Sql } from "./sql.js";
import { getRef, putObject } from "./storage.js";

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

/** Refuses a commit before anything is read: a bad branch, path, author or message, or a file over the limit. */
export function checkCommit(c: CommitInput, branch: string, limits: Limits) {
  if (!validRefName(branch)) throw new InputError(`not a branch name: ${branch}`);

  if (c.author && !(plain(c.author.name) && plain(c.author.email))) throw new InputError("an author's name and email can't hold <, >, a newline or NUL");

  if (c.message.includes("\0")) throw new InputError("a commit message can't hold NUL");

  for (const [path, content] of Object.entries(c.changes)) {
    if (!validPath(path)) throw new InputError(`not a path a commit can write: ${path}`);

    if (content !== null && Buffer.byteLength(content) > limits.maxFileBytes) {
      throw new LimitError(`${path} is over the limit of ${limits.maxFileBytes >> 20} MiB per file`);
    }
  }
}

/** Commits `c` on `branch` (a full ref name) in `tx`. */
export async function writeCommit(tx: Sql, branch: string, c: CommitInput): Promise<{ commit: string; moved: RefChange }> {
  const at = new Date();
  const current = await getRef(tx, branch);

  if (c.expect !== undefined && c.expect !== current) throw new ConflictError(branch, c.expect, current);

  const files = current ? await flatten(tx, (await commitAt(tx, current)).commit.tree) : new Map<PathKey, RawEntry>();
  const changes = Object.entries(c.changes).map(([path, content]): [PathKey, string | Uint8Array | null] => [keyOf(path), content]);

  await applyChanges(files, changes, (content) => putObject(tx, "blob", Buffer.from(content)));

  const who = c.author ?? GROVE;

  const commit: Commit = {
    tree: await buildTree(tx, files),
    parents: current ? [current] : [],
    author: signature(who, at),
    committer: signature(who, at),
    message: c.message.endsWith("\n") ? c.message : `${c.message}\n`,
  };

  const oid = await putObject(tx, "commit", encodeCommit(commit));
  const [result] = await moveRefs(tx, [{ name: branch, expect: current, to: oid }]);

  // The branch was read in this transaction, its name checked and its objects written whole: the move can't be refused.
  if (!result?.ok) throw new Error(`commit: ${result?.reason ?? "no result"}`);

  return { commit: oid, moved: result.change };
}
