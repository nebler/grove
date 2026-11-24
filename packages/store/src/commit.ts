import { MAX_FILE_BYTES, MAX_PATH_BYTES } from "./limits.js";
import { types } from "node:util";
import type { Tx } from "./db.js";
import { ConflictError, InputError, LimitError } from "./errors.js";
import { type PathKey, commitAt, keyOf, validPath } from "./files.js";
import { type Commit, encodeCommit, isOid } from "./format/objects.js";
import { type RefChange, moveRefs, overBytes } from "./refs.js";
import type { Limits } from "./seams.js";
import { markGcNeeded, putObject } from "./storage.js";
import { type Content, editTree } from "./trees.js";

export interface Person {
  name: string;
  email: string;
}

export interface CommitInput {
  branch?: string;
  expect?: string | null;
  changes: Record<string, Uint8Array | string | null>;
  message: string;
  author?: Person;
}

const GROVE: Person = { name: "grove", email: "grove@localhost" };

function signature(who: Person, at: Date): string {
  return `${who.name} <${who.email}> ${Math.floor(at.getTime() / 1000)} +0000`;
}

const plain = (s: string) => !/[<>\n\0]/.test(s);

const bytesOf = (s: string | Uint8Array, max: number) => (s instanceof Uint8Array || s.length > max ? s.length : Buffer.byteLength(s));

function chargeAuthorAndCommitter(author: Person, charge: (value: string) => void): void {
  for (const signer of [author, author]) {
    charge(signer.name);
    charge(signer.email);
  }
}

const parentFirstPathKey = (path: string) => path.replaceAll("/", "\0");

function checkWritesDoNotOverlapChanges(changes: CommitInput["changes"]): void {
  const paths = Object.entries(changes).map(([path, content]) => ({ key: parentFirstPathKey(path), written: content !== null })).sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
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

function directoriesUnder(paths: string[]): number {
  let directories = 0;
  let previous: string[] = [];

  for (const key of paths.map(parentFirstPathKey).sort()) {
    const parts = key.split("\0").slice(0, -1);
    let shared = 0;

    while (shared < parts.length && parts[shared] === previous[shared]) shared++;

    directories += parts.length - shared;
    previous = parts;
  }

  return directories;
}

function checkObjectCount(changes: CommitInput["changes"], maxObjects: number): void {
  const paths = Object.keys(changes);
  const blobs = paths.filter((p) => changes[p] !== null).length;
  const objects = blobs + directoriesUnder(paths) + 2;

  if (objects > maxObjects) throw new LimitError(`the commit writes up to ${objects} objects, over the limit of ${maxObjects} objects of a push`);
}

export const fileLimit = (limits: Limits) => Math.min(limits.maxFileBytes, MAX_FILE_BYTES);

export function checkCommit(c: CommitInput, limits: Limits) {
  if (c.expect !== undefined && c.expect !== null && !isOid(c.expect)) throw new InputError("expect must be a commit id or null");

  let left = limits.maxPushBytes;
  const maxFile = fileLimit(limits);

  const hold = (s: string | Uint8Array) => {
    left -= bytesOf(s, left);

    if (left < 0) throw new LimitError(`the commit is over the limit of ${limits.maxPushBytes / 2 ** 20} MiB of a push`);
  };

  if (c.author) chargeAuthorAndCommitter(c.author, hold);

  hold(c.message);

  if (c.author && !(plain(c.author.name) && plain(c.author.email))) throw new InputError("an author's name and email can't hold <, >, a newline or NUL");

  if (c.message.includes("\0")) throw new InputError("a commit message can't hold NUL");

  for (const [path, content] of Object.entries(c.changes)) {
    if (overBytes(path, MAX_PATH_BYTES)) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH_BYTES} bytes`);

    if (!validPath(path)) throw new InputError(`not a path a commit can write: ${path.slice(0, 100)}`);

    hold(path);

    const size = content === null ? 0 : bytesOf(content, maxFile);

    if (size > maxFile) throw new LimitError(`${path} is over the limit of ${maxFile / 2 ** 20} MiB per file`);

    if (content !== null) hold(content);
  }

  checkWritesDoNotOverlapChanges(c.changes);
  checkObjectCount(c.changes, limits.maxObjects);
}

export type Written = { commit: string; moved: RefChange } | { refused: string };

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

  if (result?.ok) return { commit: oid, moved: result.change };

  await markGcNeeded(tx);

  return { refused: `commit refused: ${result?.reason ?? "no result"}` };
}
