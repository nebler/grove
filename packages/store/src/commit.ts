import { EDITED_ENTRY_BYTES, MAX_PATH_BYTES, PACK_INDEX_ENTRY_BYTES, STAGED_FILE_BYTES, fileLimit } from "./limits.js";
import { type Meter, editMeter, tipReadMeter, treeReadMeter } from "./meter.js";
import { PushedObjects } from "./connected.js";
import { addon, checksOf, hashObject } from "./format/addon.js";
import { rustChecks } from "./format/checked.js";
import type { Budget, Tier, TierOne, TierTwo } from "./admission.js";
import type { Tx } from "./db.js";
import { ConflictError, InputError, LimitError } from "./errors.js";
import { type PathKey, commitAt, keyOf, validPath } from "./files.js";
import { type Commit, encodeCommit } from "./format/objects.js";
import { type RefChange, moveRefs, overBytes } from "./refs.js";
import type { Limits } from "./seams.js";
import type { Lent } from "./sql.js";
import { ObjectBatch, markGcNeeded } from "./storage.js";
import { ANY_TIP, type Content, DIRECTORY_BYTES, type FileMode, type Staged, type StagedFile, type StagedTime, directoriesOf, newStateOf } from "./staged.js";
import { type Made, type TreesOnPaths, editTree, objectsMade, treesOnPaths, writeTree } from "./trees.js";

export interface Person {
  name: string;
  email: string;
}

export interface CommitTime {
  seconds: number;
  offset?: number;
}

export interface FileChange {
  mode: FileMode;
  content: Uint8Array | string;
}

export interface CommitInput {
  branch?: string;
  expect: string | null;
  changes: Record<string, Uint8Array | string | FileChange | null>;
  message: string;
  author?: Person;
  committer?: Person;
  time?: CommitTime;
}

export interface Committed {
  commit: string;
  moved: RefChange;
}

export interface CommitOptions {
  alongside?: Lent<[Committed]>;
}

const GROVE: Person = { name: "grove", email: "grove@localhost" };

const MAX_OFFSET_MINUTES = 99 * 60 + 59;

const twoDigits = (n: number) => String(n).padStart(2, "0");

function zone(offset: number): string {
  const minutes = Math.abs(offset);

  return `${offset < 0 ? "-" : "+"}${twoDigits(Math.floor(minutes / 60))}${twoDigits(minutes % 60)}`;
}

function signature(who: Person, at: StagedTime): string {
  return `${who.name} <${who.email}> ${at.seconds} ${zone(at.offset)}`;
}

const now = (): StagedTime => ({ seconds: Math.floor(Date.now() / 1000), offset: 0 });

const plain = (s: string) => !/[<>\n\0]/.test(s);

const bytesOf = (s: string | Uint8Array, max: number) => (s instanceof Uint8Array || s.length > max ? s.length : Buffer.byteLength(s));

function chargeAuthorAndCommitter(author: Person, committer: Person, charge: (value: string) => void): void {
  for (const signer of [author, committer]) {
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

export class OverTierOne extends LimitError {
  trees: TreesOnPaths | undefined;
}

export class TreesOverTierOne extends OverTierOne {}

export class FitsTierOne extends LimitError {}

export interface CommitSize {
  declared: number;
  staging: number;
  trees: number;
  largest: number;
  newState: number;
}




const SIGNATURE_BYTES = 26;
const COMMIT_LINES_BYTES = 115;

const signerOf = (c: Staged) => ({ author: c.author ?? GROVE, committer: c.committer ?? c.author ?? GROVE });

const signatureAtMost = (who: Person) => Buffer.byteLength(who.name) + Buffer.byteLength(who.email) + SIGNATURE_BYTES;

function commitAtMost(c: Staged): number {
  const { author, committer } = signerOf(c);

  return COMMIT_LINES_BYTES + signatureAtMost(author) + signatureAtMost(committer) + Buffer.byteLength(c.message);
}

function checkPerson(who: Person | undefined, what: string): void {
  if (who && !(plain(who.name) && plain(who.email))) throw new InputError(`${what}'s name and email can't hold <, >, a newline or NUL`);
}

function checkTime(at: StagedTime | undefined): void {
  if (at === undefined) return;

  if (!Number.isSafeInteger(at.seconds) || at.seconds < 0) throw new InputError("a commit's time is a whole number of seconds since 1970, from 0 to 2^53 - 1");

  if (!Number.isSafeInteger(at.offset) || Math.abs(at.offset) > MAX_OFFSET_MINUTES) {
    throw new InputError(`a commit's time zone offset is a whole number of minutes from -${MAX_OFFSET_MINUTES} to ${MAX_OFFSET_MINUTES}, four digits of hours and minutes`);
  }
}

const sizeOf = (content: Content | null, max: number) => (content === null ? 0 : "text" in content ? bytesOf(content.text, max) : content.length);

export function checkCommit(c: Staged, limits: Limits): CommitSize {
  let declared = 0;
  let largest = 0;
  let newState = DIRECTORY_BYTES;
  let trees = 1;
  const maxFile = fileLimit(limits.maxFileBytes);

  const hold = (bytes: number) => {
    declared += bytes;

    if (declared > limits.maxPushBytes) throw new LimitError(`the commit is over the limit of ${limits.maxPushBytes / 2 ** 20} MiB of a push`);
  };

  const holdText = (s: string) => hold(bytesOf(s, limits.maxPushBytes - declared));

  if (c.author || c.committer) chargeAuthorAndCommitter(signerOf(c).author, signerOf(c).committer, holdText);

  holdText(c.message);
  checkPerson(c.author, "an author");
  checkPerson(c.committer, "a committer");
  checkTime(c.time);

  if (c.message.includes("\0")) throw new InputError("a commit message can't hold NUL");

  for (const { path, content } of c.files) {
    if (overBytes(path, MAX_PATH_BYTES)) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH_BYTES} bytes`);

    if (!validPath(path)) throw new InputError(`not a path a commit can write: ${path.slice(0, 100)}`);

    holdText(path);
    newState += newStateOf(path);
    trees += directoriesOf(path);

    const size = sizeOf(content, maxFile);

    if (size > maxFile) throw new LimitError(`${path} is over the limit of ${maxFile / 2 ** 20} MiB per file`);

    hold(size);
    largest = Math.max(largest, size);
  }

  return { declared, staging: c.files.length * STAGED_FILE_BYTES, trees, largest: Math.max(largest, commitAtMost(c)), newState };
}

export type Written = Committed | { refused: string };

export type Attempt = { mode: "write"; tier: Tier; most: TierTwo } | { mode: "measure"; tier: TierOne; most: TierTwo };

const pathsBytes = (files: StagedFile[]) => files.reduce((n, f) => n + EDITED_ENTRY_BYTES + 3 * Buffer.byteLength(f.path), 0);

const commitBytes = (c: Commit) =>
  46 + 48 * c.parents.length + 8 + Buffer.byteLength(c.author) + 11 + Buffer.byteLength(c.committer) + 1 + Buffer.byteLength(c.message);

const refusalOf = (budget: Budget, { tier, most }: Attempt) => (tier.name === "two" && tier[budget] >= most[budget] ? LimitError : budget === "treeBytes" ? TreesOverTierOne : OverTierOne);

async function tipTree(tx: Tx, tip: string, attempt: Attempt): Promise<string> {
  const { tipBytes } = attempt.tier;

  return (await tx.commitTreeFromPrefix(tip)) ?? (await commitAt(tx.metered(tipReadMeter(tipBytes, refusalOf("tipBytes", attempt))), tip)).commit.tree;
}

interface Stored {
  oid: string;
  staged: PushedObjects | undefined;
  kept: number;
}

function stagedFor(edit: Meter, made: Made, commit: number): Omit<Stored, "oid"> {
  const ids = made.made.size + 1;
  const kept = made.encoded + commit + PACK_INDEX_ENTRY_BYTES * ids;

  if (edit.left("bytes") < made.writing + kept || !edit.take("bytes", kept)) return { staged: undefined, kept: 0 };

  return { staged: new PushedObjects(ids, made.encoded + commit), kept };
}

async function stored(tx: Tx, current: string | null, c: Staged, max: number, maxObjects: number, attempt: Attempt): Promise<Stored> {
  const root = current === null ? null : await tipTree(tx, current, attempt);

  try {
    return await storedOn(tx, root, current, c, max, maxObjects, attempt);
  } catch (e) {
    if (e instanceof OverTierOne && attempt.tier.name === "one") e.trees = await treesOnPaths(tx, root, c.files.map(({ path }) => keyOf(path)));

    throw e;
  }
}

async function storedOn(tx: Tx, root: string | null, current: string | null, c: Staged, max: number, maxObjects: number, attempt: Attempt): Promise<Stored> {
  const { mode, tier } = attempt;
  const edit = editMeter(tier.edit, refusalOf("edit", attempt));
  const reads = tx.metered(treeReadMeter(tier.treeBytes, refusalOf("treeBytes", attempt)));

  edit.charge("bytes", pathsBytes(c.files));
  checkWritesDoNotOverlapChanges(c.files);

  const changes = c.files.map(({ path, content, mode }): [PathKey, Content | null, FileMode | undefined] => [keyOf(path), content, mode]);
  const edited = await editTree(reads, root, changes, edit);
  const objects = objectsMade(edited, max, edit);
  const { tree, made } = objects;

  if (made.size + 1 > maxObjects) throw new LimitError(`the commit makes ${made.size + 1} objects, over the limit of ${maxObjects} objects of a push`);

  const { author, committer } = signerOf(c);
  const at = c.time ?? now();

  const commit: Commit = {
    tree,
    parents: current ? [current] : [],
    author: signature(author, at),
    committer: signature(committer, at),
    message: c.message.endsWith("\n") ? c.message : `${c.message}\n`,
  };

  const bytes = commitBytes(commit);

  if (bytes > max) throw new LimitError(`the commit is over the limit of ${max / 2 ** 20} MiB per object`);

  if (mode === "measure") throw new FitsTierOne("the commit's contents need more than its keys' reservation, and its trees fit tier one");

  const encoded = encodeCommit(commit);
  const kept = stagedFor(edit, objects, bytes);
  const storedAlready = kept.staged ? await tx.storedAlready([...made, hashObject("commit", encoded)]) : undefined;
  const batch = new ObjectBatch(tx, kept.staged, storedAlready);

  await writeTree(batch, edited, max, edit);

  const oid = await batch.put("commit", encoded);

  await batch.flush();

  return { oid, ...kept };
}

export async function writeCommit(tx: Tx, branch: string, c: Staged, max: number, maxObjects: number, attempt: Attempt, alongside: Lent<[Committed]> | undefined): Promise<Written> {
  const current = await tx.ref(branch);

  if (c.expect !== ANY_TIP && c.expect.tip !== current) throw new ConflictError(branch, c.expect.tip, current);

  const { oid, staged, kept } = await stored(tx, current, c, max, maxObjects, attempt);

  const [result] = await moveRefs(tx, [{ name: branch, expect: current, to: oid }], {
    pushed: staged,
    check: { make: rustChecks(checksOf(addon), undefined, attempt.tier.edit - kept) },
    readInThisTransaction: new Map([[branch, current]]),
  });

  if (result?.ok) {
    const committed = { commit: oid, moved: result.change };

    if (alongside) await tx.sql.lend(alongside, committed);

    return committed;
  }

  await markGcNeeded(tx);

  return { refused: `commit refused: ${result?.reason ?? "no result"}` };
}
