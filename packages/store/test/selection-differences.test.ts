// The rows of docs/development.md's table "Differences: a fetch's selection and plan" that stored
// data reaches: each a database written by hand (a push refuses all but the committer time), a
// fetch of it through Repository.send, and git's verdict on the same objects (`git rev-list
// --objects`, the objects written with `hash-object --literally`). Under GROVE_FORMAT=both each
// test is one of the differences the table lists; the Rust's answer is the one used.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ObjectType, encodeCommit, encodeTree, hashObject } from "../src/format/objects.js";
import { inForce } from "../src/format/switch.js";
import type { Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { newRepo, stored } from "./repos.js";
import { memorySql } from "./sqlite.js";

// Where the Rust and the TypeScript answer otherwise, what a test expects depends on which runs:
// under both, the Rust's answer is used.
const RUST = inForce.mode !== "ts";

const at = (time: number | string) => `t <t@t> ${time} +0000`;

interface Planted {
  type: ObjectType;
  data: Buffer;
}

const blob = (text: string): Planted => ({ type: "blob", data: Buffer.from(text) });

const tree = (entries: [string, string, string][]): Planted => ({ type: "tree", data: encodeTree(entries.map(([mode, name, oid]) => ({ mode, name: Buffer.from(name), oid }))) });

const commit = (treeOid: string, parents: string[], time: number | string = 1): Planted => ({ type: "commit", data: encodeCommit({ tree: treeOid, parents, author: at(1), committer: at(time), message: "m\n" }) });

const raw = (type: ObjectType, text: string): Planted => ({ type, data: Buffer.from(text) });

const idOf = (o: Planted) => hashObject(o.type, o.data);

/** A repository holding `objects` as they are, out of quarantine, with `refs`. */
async function planted(objects: Planted[], refs: [string, string][]): Promise<Repository> {
  const sql = memorySql();
  const repo = await newRepo(sql);

  for (const o of objects) await stored(sql, o.type, o.data);

  await sql.execute("DELETE FROM quarantine");

  for (const [name, oid] of refs) await sql.execute("INSERT INTO refs (name, oid) VALUES (?, ?)", name, oid);

  return repo;
}

/** What grove does with a fetch of `wants` beyond `common`: how many objects it sends, or what it refuses, or that the pack fails as it is written. */
async function grove(repo: Repository, wants: string[], common: string[] = []): Promise<string> {
  let objects: number;
  let chunks: AsyncGenerator<Buffer>;

  try {
    ({ objects, chunks } = await repo.send(wants, common, { ofs: true, thin: false }));
  } catch (e) {
    if (!(e instanceof Error)) throw e;

    return `refuses: ${"code" in e ? String(e.code) : e.message}`;
  }

  try {
    for await (const c of chunks) void c;
  } catch (e) {
    return `fails writing the pack: ${e instanceof Error ? e.message : String(e)}`;
  }

  return `sends ${objects}`;
}

/** git's verdict: what `git rev-list --objects` lists of `wants` beyond `common`, the objects written as they are into a repository of their own. */
async function git(objects: Planted[], wants: string[], common: string[] = []): Promise<string> {
  const g = new Git();

  try {
    for (const o of objects) await g.exitAsync(o.data, "hash-object", "-t", o.type, "--literally", "-w", "--stdin");

    const { status, stdout } = await g.exitAsync(Buffer.alloc(0), "rev-list", "--objects", ...wants, "--not", ...common);

    return status === 0 ? `sends ${stdout.toString().trim().split("\n").filter(Boolean).length}` : "refuses";
  } finally {
    g.remove();
  }
}

describe("a fetch's selection where the Rust and the TypeScript differ", () => {
  it("a wanted commit with no tree line: git refuses it, as the Rust does (walk.bad_commit); the TypeScript lists an empty id for its tree and fails writing the pack", async () => {
    const c = raw("commit", `author ${at(1)}\ncommitter ${at(1)}\n\nm\n`);
    const repo = await planted([c], [["refs/heads/main", idOf(c)]]);

    assert.deepEqual({ git: await git([c], [idOf(c)]), grove: await grove(repo, [idOf(c)]) }, { git: "refuses", grove: RUST ? "refuses: walk.bad_commit" : "fails writing the pack: missing object " });
  });

  it("a wanted tag whose object line is not an id: git refuses it, as the Rust does (walk.bad_tag); the TypeScript sends the tag alone", async () => {
    const t = raw("tag", `object nothing\ntype commit\ntag v\ntagger ${at(1)}\n\nm\n`);
    const repo = await planted([t], [["refs/tags/v", idOf(t)]]);

    assert.deepEqual({ git: await git([t], [idOf(t)]), grove: await grove(repo, [idOf(t)]) }, { git: "refuses", grove: RUST ? "refuses: walk.bad_tag" : "sends 1" });
  });

  it("a wanted commit whose tree is not stored: git refuses it, as the Rust does (walk.absent); the TypeScript lists the tree and fails writing the pack", async () => {
    const t = tree([["100644", "a", idOf(blob("a"))]]);
    const c = commit(idOf(t), []);
    const repo = await planted([c], [["refs/heads/main", idOf(c)]]);

    assert.deepEqual(
      { git: await git([c], [idOf(c)]), grove: await grove(repo, [idOf(c)]) },
      { git: "refuses", grove: RUST ? "refuses: walk.absent" : `fails writing the pack: missing object ${idOf(t)}` },
    );
  });

  it("a tree naming one tree as a file and as a directory: git refuses it, as the Rust does (walk.file_and_tree); the TypeScript reads it once, as a file, and sends nothing below it", async () => {
    const x = blob("x");
    const s = tree([["100644", "x", idOf(x)]]);
    const t = tree([["100644", "a", idOf(s)], ["40000", "d", idOf(s)]]);
    const c = commit(idOf(t), []);
    const all = [x, s, t, c];
    const repo = await planted(all, [["refs/heads/main", idOf(c)]]);

    assert.deepEqual({ git: await git(all, [idOf(c)]), grove: await grove(repo, [idOf(c)]) }, { git: "refuses", grove: RUST ? "refuses: walk.file_and_tree" : "sends 3" });
  });

  it("a directory of the client's that names a commit: git passes over it, as the Rust does, and sends what the client lacks; the TypeScript fails reading it as a tree", async () => {
    const k = commit(idOf(tree([])), [], 1);
    const had = tree([["40000", "d", idOf(k)]]);
    const h = commit(idOf(had), []);
    const x = blob("x");
    const t = tree([["100644", "x", idOf(x)]]);
    const c = commit(idOf(t), [idOf(h)]);
    const all = [k, had, h, x, t, c];
    const repo = await planted(all, [["refs/heads/main", idOf(c)]]);

    assert.deepEqual(
      { git: await git(all, [idOf(c)], [idOf(h)]), grove: await grove(repo, [idOf(c)], [idOf(h)]) },
      { git: "sends 3", grove: RUST ? "sends 3" : "refuses: truncated tree entry" },
    );
  });

  it("a directory to send that names a commit whose bytes read as a tree: git refuses it, as the Rust does (walk.partial); the TypeScript reads it as a tree and sends what it names", async () => {
    const x = blob("x");
    const k: Planted = { type: "commit", data: tree([["100644", "x", idOf(x)]]).data };
    const t = tree([["40000", "d", idOf(k)]]);
    const c = commit(idOf(t), []);
    const all = [x, k, t, c];
    const repo = await planted(all, [["refs/heads/main", idOf(c)]]);

    assert.deepEqual({ git: await git(all, [idOf(c)]), grove: await grove(repo, [idOf(c)]) }, { git: "refuses", grove: RUST ? "refuses: walk.partial" : "sends 4" });
  });

  it("a directory of mode 040000: git goes into it, as the Rust does; the TypeScript sends it as a file, and nothing below it", async () => {
    const x = blob("x");
    const s = tree([["100644", "x", idOf(x)]]);
    const t = tree([["040000", "d", idOf(s)]]);
    const c = commit(idOf(t), []);
    const all = [x, s, t, c];
    const repo = await planted(all, [["refs/heads/main", idOf(c)]]);

    assert.deepEqual({ git: await git(all, [idOf(c)]), grove: await grove(repo, [idOf(c)]) }, { git: "sends 4", grove: RUST ? "sends 4" : "sends 3" });
  });

  it("a parent line and a tag's object line in uppercase hex: git reads them, as the Rust does, and sends what they name; the TypeScript sends nothing below them", async () => {
    const x = blob("x");
    const t = tree([["100644", "x", idOf(x)]]);
    const first = commit(idOf(t), [], 1);
    const second = raw("commit", `tree ${idOf(tree([]))}\nparent ${idOf(first).toUpperCase()}\nauthor ${at(2)}\ncommitter ${at(2)}\n\nm\n`);
    const tag = raw("tag", `object ${idOf(first).toUpperCase()}\ntype commit\ntag v\ntagger ${at(1)}\n\nm\n`);
    const all = [x, t, first, tree([]), second, tag];
    const repo = await planted(all, [["refs/heads/main", idOf(second)], ["refs/tags/v", idOf(tag)]]);

    assert.deepEqual(
      { git: await git(all, [idOf(second), idOf(tag)]), grove: await grove(repo, [idOf(second), idOf(tag)]) },
      { git: "sends 6", grove: RUST ? "sends 6" : "sends 3" },
    );
  });

  it("a committer time git's fsck refuses (1e3), which the Rust reads as 0 and the TypeScript as 1000: the client's walk stops sooner in the Rust's, which sends a commit the client has; git sends only what it lacks", async () => {
    const t = tree([["100644", "x", idOf(blob("x"))]]);
    const x = commit(idOf(t), [], 5);
    const w = commit(idOf(t), [idOf(x)], 10);
    const h2 = commit(idOf(t), [idOf(x)], "1e3");
    const h1 = commit(idOf(t), [idOf(h2)], 20);
    const h = commit(idOf(t), [idOf(h1)], 20);
    const all = [blob("x"), t, x, w, h2, h1, h];
    const repo = await planted(all, [["refs/heads/main", idOf(w)], ["refs/heads/had", idOf(h)]]);

    assert.deepEqual({ git: await git(all, [idOf(w)], [idOf(h)]), grove: await grove(repo, [idOf(w)], [idOf(h)]) }, { git: "sends 1", grove: RUST ? "sends 4" : "sends 1" });
  });
});
