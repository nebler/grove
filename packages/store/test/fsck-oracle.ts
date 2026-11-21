// Git as the oracle for which objects a ref may name: an object is judged by `git fsck --strict`
// (which checks .gitmodules and .gitattributes contents too, as `receive.fsckObjects` does) in a
// fresh repository, and by grove's quarantine check (a ref move); the two verdicts must agree.
import { cpSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { type SpecialFile, addon, hashObject } from "../src/format/addon.js";
import type { ObjectType } from "../src/format/objects.js";
import { Answers, packIds } from "../src/format/walk-wire.js";
import { TYPE_NUM } from "../src/format/pack.js";
import { Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { memorySql } from "./sqlite.js";
import { entryHead, pack } from "./packs.js";
import { stored } from "./repos.js";

const BLOB = Buffer.from("x\n");

export const raw = (s: string) => Buffer.from(s, "latin1");

/** A tree of `entries` as given (mode, name as latin1 or bytes, oid), in that order: no sorting, no checks. */
export function tree(entries: [string, string | Buffer, string][]): Buffer {
  return Buffer.concat(entries.flatMap(([mode, name, oid]) => [raw(`${mode} `), Buffer.isBuffer(name) ? name : raw(name), Buffer.from([0]), Buffer.from(oid, "hex")]));
}

export interface Base {
  blob: string;
  tree: string;
  commit: string;
}

const baseCommit = (treeOid: string) => raw(`tree ${treeOid}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nc\n`);

/** The objects every case may name: a blob, a tree holding it, a commit of that tree. */
export function base(git: Git): Base {
  const blob = git.bytes(BLOB, "hash-object", "-w", "--stdin").toString().trim();
  const treeOid = git.bytes(tree([["100644", "a", blob]]), "hash-object", "-w", "-t", "tree", "--stdin").toString().trim();
  const commit = git.bytes(baseCommit(treeOid), "hash-object", "-w", "-t", "commit", "--stdin").toString().trim();

  return { blob, tree: treeOid, commit };
}

/** One object to judge, and the blobs it names that the base doesn't have. */
export interface Judged {
  type: ObjectType;
  data: Buffer;
  blobs?: Buffer[];
}

/**
 * Git's verdict: does `git fsck --strict` pass with a ref at the object, in a copy of `template`?
 * The verdict is the exit status of update-ref and fsck. Writing the object must succeed, and a git
 * that didn't run (on a loaded machine a spawn can fail) fails the test instead of counting as a
 * refusal.
 */
export async function gitAccepts(template: Git, o: Judged): Promise<boolean> {
  const git = new Git();

  try {
    cpSync(join(template.dir, ".git"), join(git.dir, ".git"), { recursive: true });

    for (const b of o.blobs ?? []) await git.bytesAsync(b, "hash-object", "-w", "--literally", "--stdin");

    const oid = (await git.bytesAsync(o.data, "hash-object", "--literally", "-w", "-t", o.type, "--stdin")).toString().trim();

    // update-ref refuses some objects already (it reads what it points at): that is git's verdict too.
    if ((await git.exitAsync(Buffer.alloc(0), "update-ref", "refs/tags/x", oid)).status !== 0) return false;

    return (await git.exitAsync(Buffer.alloc(0), "fsck", "--strict", "--no-dangling")).status === 0;
  } finally {
    git.remove();
  }
}

// Cases git judges at once: a few, so a loaded machine isn't asked for hundreds of processes.
const AT_ONCE = 4;

/** `f` of each item, at most AT_ONCE at a time, in order. */
async function pooled<T, R>(items: T[], f: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];

  for (let i = 0; i < items.length; i += AT_ONCE) out.push(...(await Promise.all(items.slice(i, i + AT_ONCE).map(f))));

  return out;
}

/**
 * grove's verdict: does a ref move to the object pass the quarantine check? Asked twice, of the
 * objects stored by the file API (the check reads them back) and pushed in a pack (it walks the
 * push's own): the two must agree.
 */
export async function groveAccepts(b: Base, o: Judged): Promise<boolean> {
  const stores = memorySql();

  await new Repository(stores).init({ defaultBranch: "main" });

  for (const [type, data] of objectsOf(b, o)) await stored(stores, type, data);

  const viaStore = (await new Repository(stores).updateRefs(moveTo(o))).results[0]?.ok === true;
  const viaPush = await pushAccepts(b, o);

  if (viaStore !== viaPush) throw new Error(`stored, the check ${viaStore ? "accepts" : "refuses"} it; pushed, it doesn't`);

  return viaStore;
}

/** The objects a case's push holds: the base's, the blobs it names, and the object. */
const objectsOf = (b: Base, o: Judged): [ObjectType, Buffer][] => [["blob", BLOB], ["tree", tree([["100644", "a", b.blob]])], ["commit", baseCommit(b.tree)],
  ...(o.blobs ?? []).map((x): [ObjectType, Buffer] => ["blob", x]), [o.type, o.data]];

const moveTo = (o: Judged) => [{ name: "refs/tags/x", expect: null, to: hashObject(o.type, o.data) }];

/**
 * grove's verdict on a push alone: does Repository.receive, given a pack of the case's objects,
 * move a ref onto the object?
 */
export async function pushAccepts(b: Base, o: Judged): Promise<boolean> {
  const sql = memorySql();
  const repo = new Repository(sql);

  await repo.init({ defaultBranch: "main" });

  return (await repo.receive(pack(objectsOf(b, o).map(([t, d]) => [entryHead(TYPE_NUM[t], d.length), deflateSync(d)])), moveTo(o))).results[0]?.ok === true;
}

/** The cases where grove's verdict isn't git's, given each case's name and the verdicts it should have. */
export async function disagreements(template: Git, b: Base, cases: [string, Judged][], stricter: Set<string>): Promise<string[]> {
  const verdicts = await pooled(cases, ([, o]) => gitAccepts(template, o));
  const out: string[] = [];

  for (const [i, [what, o]] of cases.entries()) {
    const git = verdicts[i] === true;

    if ((await groveAccepts(b, o)) !== (git && !stricter.has(what))) out.push(`${what}: git ${git ? "accepts" : "refuses"} it`);
  }

  return out;
}

/** A push check's verdict on the body before it follows any links. */
export function objectProblem(type: ObjectType, data: Buffer): string | null {
  const oid = hashObject(type, data);
  const walk = new addon.CheckWalk({ maxBytes: 64 << 20 });

  try {
    walk.root(packIds([oid]), type);
    walk.step(1);

    const answers = new Answers(walk);

    answers.body(oid, type, data);
    answers.flush();

    if (walk.step(1) !== "settled") return null;

    return walk.refusal()?.split(": ").slice(1).join(": ") ?? null;
  } finally {
    walk.close();
  }
}

/** A push check's verdict on a blob named by a tree as a special file. */
export function specialFileProblem(kind: SpecialFile, blob: Buffer): string | null {
  const oid = hashObject("blob", blob);
  const body = tree([["100644", `.${kind}`, oid]]);
  const root = hashObject("tree", body);
  const walk = new addon.CheckWalk({ maxBytes: 64 << 20 });

  try {
    walk.root(packIds([root]));
    walk.step(1);

    const answers = new Answers(walk);

    answers.body(root, "tree", body);
    answers.flush();
    walk.step(1);
    answers.blob(oid);
    answers.flush();
    walk.step(1);

    return walk.judge(packIds([oid]), kind, blob);
  } finally {
    walk.close();
  }
}
