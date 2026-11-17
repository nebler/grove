// Git as the oracle for which objects a ref may name: an object is judged by `git fsck --strict`
// (which checks .gitmodules and .gitattributes contents too, as `receive.fsckObjects` does) in a
// fresh repository, and by grove's quarantine check (a ref move); the two verdicts must agree.
import { cpSync } from "node:fs";
import { join } from "node:path";
import { callBudget } from "../src/budget.js";
import type { ObjectType } from "../src/format/objects.js";
import { Repository } from "../src/repository.js";
import { putObject } from "../src/storage.js";
import { Git } from "./oracle.js";
import { memorySql } from "./sqlite.js";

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

/** Git's verdict: does `git fsck --strict` pass with a ref at the object, in a copy of `template`? */
export async function gitAccepts(template: Git, o: Judged): Promise<boolean> {
  const git = new Git();

  try {
    cpSync(join(template.dir, ".git"), join(git.dir, ".git"), { recursive: true });

    for (const b of o.blobs ?? []) await git.bytesAsync(b, "hash-object", "-w", "--literally", "--stdin");

    const oid = (await git.bytesAsync(o.data, "hash-object", "--literally", "-w", "-t", o.type, "--stdin")).toString().trim();

    await git.bytesAsync(Buffer.alloc(0), "update-ref", "refs/tags/x", oid);
    await git.bytesAsync(Buffer.alloc(0), "fsck", "--strict", "--no-dangling");

    return true;
  } catch {
    return false;
  } finally {
    git.remove();
  }
}

/** grove's verdict: does a ref move to the object pass the quarantine check? */
export async function groveAccepts(b: Base, o: Judged): Promise<boolean> {
  const sql = memorySql();
  const repo = new Repository(sql);

  await repo.init({ defaultBranch: "main" });
  await putObject(sql, "blob", BLOB);
  await putObject(sql, "tree", tree([["100644", "a", b.blob]]));
  await putObject(sql, "commit", baseCommit(b.tree));

  for (const blob of o.blobs ?? []) await putObject(sql, "blob", blob);

  const oid = await putObject(sql, o.type, o.data);
  const { results } = await repo.updateRefs([{ name: "refs/tags/x", expect: null, to: oid }], callBudget(repo.limits));

  return results[0]?.ok === true;
}

/** The cases where grove's verdict isn't git's, given each case's name and the verdicts it should have. */
export async function disagreements(template: Git, b: Base, cases: [string, Judged][], stricter: Set<string>): Promise<string[]> {
  const verdicts = await Promise.all(cases.map(([, o]) => gitAccepts(template, o)));
  const out: string[] = [];

  for (const [i, [what, o]] of cases.entries()) {
    const git = verdicts[i] === true;

    if ((await groveAccepts(b, o)) !== (git && !stricter.has(what))) out.push(`${what}: git ${git ? "accepts" : "refuses"} it`);
  }

  return out;
}
