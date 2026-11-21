// The file API's writes: a commit of changed paths on top of a branch, in one transaction that
// moves the branch only if it is still where it was read.
import { MAX_PATH_BYTES } from "./limits.js";
import { types } from "node:util";
import type { Tx } from "./db.js";
import { ConflictError, InputError, LimitError } from "./errors.js";
import { type PathKey, commitAt, keyOf, validPath } from "./files.js";
import { type Commit, encodeCommit } from "./format/objects.js";
import { type RefChange, isOid, moveRefs, overBytes } from "./refs.js";
import type { Limits } from "./seams.js";
import { markGcNeeded, putObject } from "./storage.js";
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

/** `s`'s size in bytes, or its length when that is already over `max`: a long string isn't scanned. */
const bytesOf = (s: string | Uint8Array, max: number) => (s instanceof Uint8Array || s.length > max ? s.length : Buffer.byteLength(s));

/**
 * Refuses a commit before anything is read: a bad expect, path, author or message, a path
 * over MAX_PATH_BYTES bytes, a file over the limit, a path both deleted and written under, or more in
 * all (its message, its author twice, as author and committer, its paths and contents) than a
 * push may carry. Each string's length is checked before it is scanned.
 */
export function checkCommit(c: CommitInput, limits: Limits) {
  if (c.expect !== undefined && c.expect !== null && !isOid(c.expect)) throw new InputError("expect must be a commit id or null");

  let left = limits.maxPushBytes;

  const hold = (s: string | Uint8Array) => {
    left -= bytesOf(s, left);

    if (left < 0) throw new LimitError(`the commit is over the limit of ${limits.maxPushBytes / 2 ** 20} MiB of a push`);
  };

  for (const s of c.author ? [c.author.name, c.author.email, c.author.name, c.author.email] : []) hold(s);

  hold(c.message);

  if (c.author && !(plain(c.author.name) && plain(c.author.email))) throw new InputError("an author's name and email can't hold <, >, a newline or NUL");

  if (c.message.includes("\0")) throw new InputError("a commit message can't hold NUL");

  for (const [path, content] of Object.entries(c.changes)) {
    if (overBytes(path, MAX_PATH_BYTES)) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH_BYTES} bytes`);

    if (!validPath(path)) throw new InputError(`not a path a commit can write: ${path.slice(0, 100)}`);

    hold(path);

    const size = content === null ? 0 : bytesOf(content, limits.maxFileBytes);

    if (size > limits.maxFileBytes) throw new LimitError(`${path} is over the limit of ${limits.maxFileBytes / 2 ** 20} MiB per file`);

    if (content !== null) hold(content);
  }

  // Nothing may be written under a path that is also written as a file, or deleted: the result
  // would depend on the order of the keys, and JavaScript puts integer keys first. Sorted with "/"
  // read as NUL (which no path holds), a path comes right before the paths under it, so a stack
  // holds the paths above the one at hand.
  const paths = Object.entries(c.changes).map(([path, content]) => ({ key: path.replaceAll("/", "\0"), written: content !== null })).sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  const above: typeof paths = [];

  for (const p of paths) {
    while (above.length && !p.key.startsWith(`${above.at(-1)?.key}\0`)) above.pop();

    const a = above.at(-1);

    if (a && p.written) {
      const [x, y] = [a.key.replaceAll("\0", "/"), p.key.replaceAll("\0", "/")];

      throw new InputError(a.written ? `${x} and ${y}: a path can't be a file and a directory at once` : `${x} is deleted and ${y} written under it: a path can't be both`);
    }

    above.push(p);
  }
}

export type Written = { commit: string; moved: RefChange } | { refused: string };

/**
 * Commits `c` on `branch` (a full ref name) in `tx`. A commit git's checks refuse lands nothing
 * but leaves its objects in quarantine for gc, as a refused push does, and what checking it
 * learned (special files' verdicts) is kept: the caller throws after the transaction. Every object
 * it makes is at most `max` bytes, as a push's and a clone's are, or LimitError rolls it all back.
 */
export async function writeCommit(tx: Tx, branch: string, c: CommitInput, max: number): Promise<Written> {
  const at = new Date();
  const current = await tx.ref(branch);

  if (c.expect !== undefined && c.expect !== current) throw new ConflictError(branch, c.expect, current);

  const changes = Object.entries(c.changes).map(([path, content]): [PathKey, Content | null] => [keyOf(path), content]);
  const tree = await editTree(tx, current ? (await commitAt(tx, current)).commit.tree : null, changes, (content) => putObject(tx, "blob", types.isUint8Array(content) && !types.isSharedArrayBuffer(content.buffer) ? content : Buffer.from(content)), max);
  const who = c.author ?? GROVE;

  const commit: Commit = {
    tree,
    parents: current ? [current] : [],
    author: signature(who, at),
    committer: signature(who, at),
    message: c.message.endsWith("\n") ? c.message : `${c.message}\n`,
  };

  const body = encodeCommit(commit);

  if (body.length > max) throw new LimitError(`the commit is over the limit of ${max / 2 ** 20} MiB per object`);

  const oid = await putObject(tx, "commit", body);
  const [result] = await moveRefs(tx, [{ name: branch, expect: current, to: oid }]);

  // The branch was read in this transaction and its name checked, so what can still refuse the
  // move is the graph check of what the commit holds, such as a .gitmodules git would refuse.
  if (result?.ok) return { commit: oid, moved: result.change };

  await markGcNeeded(tx);

  return { refused: `commit refused: ${result?.reason ?? "no result"}` };
}
