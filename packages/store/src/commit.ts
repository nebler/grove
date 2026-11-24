import { EDITED_DIR_BYTES, EDITED_ENTRY_BYTES, EDITED_ID_BYTES, MAX_COMMIT_PATHS, MAX_PATH_BYTES, STAGED_FILE_BYTES, fileLimit } from "./limits.js";
import { types } from "node:util";
import { editMeter, tipReadMeter, treeReadMeter } from "./meter.js";
import { addon, checksOf } from "./format/addon.js";
import { rustChecks } from "./format/checked.js";
import type { Tx } from "./db.js";
import { ConflictError, InputError, LimitError } from "./errors.js";
import { type PathKey, commitAt, keyOf, validPath } from "./files.js";
import { type Commit, encodeCommit, isOid } from "./format/objects.js";
import { type RefChange, moveRefs, overBytes } from "./refs.js";
import type { Limits } from "./seams.js";
import { ObjectBatch, markGcNeeded } from "./storage.js";
import { type Content, editTree, objectsMade, writeTree } from "./trees.js";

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

export interface StagedFile {
  path: string;
  content: Content | null;
}

export interface Staged {
  branch: string | undefined;
  expect: string | null | undefined;
  message: string;
  author: Person | undefined;
  files: StagedFile[];
}

function stagedContent(path: string, value: Uint8Array | string | null | undefined): Content | null {
  if (value === null || value === undefined) return null;

  if (!types.isUint8Array(value)) return { text: value };

  if (types.isSharedArrayBuffer(value.buffer)) throw new InputError(`${path.slice(0, 100)}: a file's bytes can't be in a SharedArrayBuffer, which another thread may change`);

  return { bytes: value, length: value.length };
}

const stagedPerson = (who: Person | undefined): Person | undefined => (who === undefined ? undefined : { name: who.name, email: who.email });

export function staged(c: CommitInput): Staged {
  const { branch, expect, message, author, changes } = c;
  const files: StagedFile[] = [];

  for (const path in changes) {
    if (!Object.hasOwn(changes, path)) continue;

    if (files.length === MAX_COMMIT_PATHS) throw new LimitError(`a commit changes at most ${MAX_COMMIT_PATHS} paths`);

    files.push({ path, content: stagedContent(path, changes[path]) });
  }

  return { branch, expect, message, author: stagedPerson(author), files };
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

export function checkWritesDoNotOverlapChanges(files: StagedFile[]): void {
  const paths = files.map(({ path, content }) => ({ key: parentFirstPathKey(path), written: content !== null })).sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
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

export interface CommitSize {
  declared: number;
  staging: number;
  largest: number;
  newState: number;
}

const PATH_ID_BYTES = 2 * EDITED_ID_BYTES;
const DIRECTORY_BYTES = EDITED_DIR_BYTES + 3 * EDITED_ID_BYTES;

function newStateOf(path: string): number {
  let directories = 0;

  for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) directories++;

  return directories * DIRECTORY_BYTES + (directories + 2) * EDITED_ENTRY_BYTES + 7 * Buffer.byteLength(path) + PATH_ID_BYTES;
}

const SIGNATURE_BYTES = 26;
const COMMIT_LINES_BYTES = 115;

function commitAtMost(c: Staged): number {
  const who = c.author ?? GROVE;

  return COMMIT_LINES_BYTES + 2 * (Buffer.byteLength(who.name) + Buffer.byteLength(who.email) + SIGNATURE_BYTES) + Buffer.byteLength(c.message);
}

const sizeOf = (content: Content | null, max: number) => (content === null ? 0 : "text" in content ? bytesOf(content.text, max) : content.length);

export function checkCommit(c: Staged, limits: Limits): CommitSize {
  if (c.expect !== undefined && c.expect !== null && !isOid(c.expect)) throw new InputError("expect must be a commit id or null");

  let declared = 0;
  let largest = 0;
  let newState = DIRECTORY_BYTES;
  const maxFile = fileLimit(limits.maxFileBytes);

  const hold = (bytes: number) => {
    declared += bytes;

    if (declared > limits.maxPushBytes) throw new LimitError(`the commit is over the limit of ${limits.maxPushBytes / 2 ** 20} MiB of a push`);
  };

  const holdText = (s: string) => hold(bytesOf(s, limits.maxPushBytes - declared));

  if (c.author) chargeAuthorAndCommitter(c.author, holdText);

  holdText(c.message);

  if (c.author && !(plain(c.author.name) && plain(c.author.email))) throw new InputError("an author's name and email can't hold <, >, a newline or NUL");

  if (c.message.includes("\0")) throw new InputError("a commit message can't hold NUL");

  for (const { path, content } of c.files) {
    if (overBytes(path, MAX_PATH_BYTES)) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH_BYTES} bytes`);

    if (!validPath(path)) throw new InputError(`not a path a commit can write: ${path.slice(0, 100)}`);

    holdText(path);
    newState += newStateOf(path);

    const size = sizeOf(content, maxFile);

    if (size > maxFile) throw new LimitError(`${path} is over the limit of ${maxFile / 2 ** 20} MiB per file`);

    hold(size);
    largest = Math.max(largest, size);
  }

  return { declared, staging: c.files.length * STAGED_FILE_BYTES, largest: Math.max(largest, commitAtMost(c)), newState };
}

export type Written = { commit: string; moved: RefChange } | { refused: string };

const pathsBytes = (files: StagedFile[]) => files.reduce((n, f) => n + EDITED_ENTRY_BYTES + 3 * Buffer.byteLength(f.path), 0);

const commitBytes = (c: Commit) =>
  46 + 48 * c.parents.length + 8 + Buffer.byteLength(c.author) + 11 + Buffer.byteLength(c.committer) + 1 + Buffer.byteLength(c.message);

async function tipTree(tx: Tx, tip: string): Promise<string> {
  return (await tx.commitTreeFromPrefix(tip)) ?? (await commitAt(tx.metered(tipReadMeter()), tip)).commit.tree;
}

async function stored(tx: Tx, current: string | null, c: Staged, max: number, maxObjects: number, budget: number): Promise<string> {
  const root = current === null ? null : await tipTree(tx, current);
  const edit = editMeter(budget);
  const reads = tx.metered(treeReadMeter());

  edit.charge("bytes", pathsBytes(c.files));
  checkWritesDoNotOverlapChanges(c.files);

  const changes = c.files.map(({ path, content }): [PathKey, Content | null] => [keyOf(path), content]);
  const edited = await editTree(reads, root, changes, edit);
  const { tree, made } = objectsMade(edited, max, edit);

  if (made.size + 1 > maxObjects) throw new LimitError(`the commit makes ${made.size + 1} objects, over the limit of ${maxObjects} objects of a push`);

  const who = c.author ?? GROVE;
  const at = new Date();

  const commit: Commit = {
    tree,
    parents: current ? [current] : [],
    author: signature(who, at),
    committer: signature(who, at),
    message: c.message.endsWith("\n") ? c.message : `${c.message}\n`,
  };

  const bytes = commitBytes(commit);

  if (bytes > max) throw new LimitError(`the commit is over the limit of ${max / 2 ** 20} MiB per object`);

  const batch = new ObjectBatch(tx);

  await writeTree(batch, edited, max, edit);

  const oid = await batch.put("commit", encodeCommit(commit));

  await batch.flush();

  return oid;
}

export async function writeCommit(tx: Tx, branch: string, c: Staged, max: number, maxObjects: number, budget: number): Promise<Written> {
  const current = await tx.ref(branch);

  if (c.expect !== undefined && c.expect !== current) throw new ConflictError(branch, c.expect, current);

  const oid = await stored(tx, current, c, max, maxObjects, budget);
  const [result] = await moveRefs(tx, [{ name: branch, expect: current, to: oid }], undefined, rustChecks(checksOf(addon), undefined, budget));

  if (result?.ok) return { commit: oid, moved: result.change };

  await markGcNeeded(tx);

  return { refused: `commit refused: ${result?.reason ?? "no result"}` };
}
