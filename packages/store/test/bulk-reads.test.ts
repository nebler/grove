import assert from "node:assert/strict";
import { chmodSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { InputError, LimitError } from "../src/errors.js";
import type { ExportedFile } from "../src/files.js";
import { type GcOutcome, Repository } from "../src/repository.js";
import type { Row, Sql, SqlValue } from "../src/sql.js";
import { Git } from "./oracle.js";
import { newRepo, push, text } from "./repos.js";
import { gated, memorySql, spied } from "./sqlite.js";

const LIMITS = { maxPushBytes: 128 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

const CHANGES = {
  "README.md": "read me\n",
  "src/a.ts": "a\n",
  "src/deep/b.ts": "b\n",
  "bin/run": { mode: "100755" as const, content: "#!/bin/sh\n" },
  "bin/link": { mode: "120000" as const, content: "run" },
};

async function pushedTree(repo: Repository, entries: [string, Buffer, string][]): Promise<string> {
  const git = new Git();

  try {
    const listed = entries.map(([mode, name, content]) => {
      const oid = git.bytes(Buffer.from(content), "hash-object", "-w", "--stdin").toString().trim();

      return Buffer.concat([Buffer.from(`${mode} blob ${oid}\t`), name, Buffer.of(0)]);
    });

    const tree = git.bytes(Buffer.concat(listed), "mktree", "-z").toString().trim();
    const commit = git.run("commit-tree", tree, "-m", "names");

    git.run("update-ref", "refs/heads/main", commit);
    git.run("fsck", "--full", "--strict", "--no-dangling");
    await repo.receive(git.pack([commit]), [{ name: "refs/heads/main", expect: null, to: commit }]);

    return commit;
  } finally {
    git.remove();
  }
}

async function exported({ files }: { files: AsyncGenerator<ExportedFile> }): Promise<[string, string, string][]> {
  const out: [string, string, string][] = [];

  for await (const f of files) out.push([f.path, f.mode, Buffer.from(f.bytes).toString()]);

  return out;
}

it("bulk reads batch sibling trees and keep each operation's file order", async () => {
  const treeBatches: number[] = [];

  const repo = await newRepo(spied(memorySql(), (q, rows) => {
    if (q.includes("o.type <> 'blob'") && rows.every((r) => r.type === "tree")) treeBatches.push(rows.length);
  }));

  await repo.commit({ expect: "any", changes: { "a/x": "one", "b/x": "two", "c/x": "three", "z": "four" }, message: "files" });

  treeBatches.length = 0;

  const read = (await repo.readMany("main", ["c/x", "b/x", "a/x", "none"])).map(text);
  const readBatches = treeBatches.splice(0);
  const files = await exported(await repo.exportFiles("main"));

  assert.deepEqual({ read, readBatches, files, exportBatches: treeBatches }, {
    read: ["three", "two", "one", null], readBatches: [1, 3],
    files: [["a/x", "100644", "one"], ["b/x", "100644", "two"], ["c/x", "100644", "three"], ["z", "100644", "four"]],
    exportBatches: [3],
  });
});

describe("readMany", () => {
  it("reads each path as read does, in the order asked: a missing path, a directory and a path below a file are null", async () => {
    const repo = await newRepo();

    await repo.commit({ expect: "any", changes: CHANGES, message: "m" });

    const paths = ["src/deep/b.ts", "README.md", "missing", "src", "README.md/x", "bin/link", "src//a.ts"];

    assert.deepEqual((await repo.readMany("main", paths)).map(text), ["b\n", "read me\n", null, null, null, "run", "a\n"]);
  });

  it("reads every path at the one commit the ref named when it began, though a commit lands while it reads", async () => {
    const sql = memorySql();
    const first = await (await newRepo(sql)).commit({ expect: "any", changes: { "a.txt": "a1\n", "b.txt": "b1\n" }, message: "one" });
    const blobOfB = (await (await newRepo(sql)).stat(first.commit, "b.txt"))?.oid ?? "";
    const paused = gated(sql, (_, params) => params.some((p: SqlValue) => String(p).includes(blobOfB)));
    const repo = new Repository(paused.sql, { limits: LIMITS });

    const reading = repo.readMany("main", ["a.txt", "b.txt"]);

    await paused.reached;
    await repo.commit({ expect: first.commit, changes: { "a.txt": "a2\n", "b.txt": "b2\n" }, message: "two" });
    paused.release();

    assert.deepEqual({ read: (await reading).map(text), now: (await repo.readMany("main", ["a.txt", "b.txt"])).map(text) }, { read: ["a1\n", "b1\n"], now: ["a2\n", "b2\n"] });
  });

  it("reads each tree on the paths once: 50 files in one directory four deep read each of its four trees once", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const names = Array.from({ length: 50 }, (_, i) => `a/b/c/d/f${i}`);

    await repo.commit({ expect: "any", changes: Object.fromEntries(names.map((n) => [n, `${n}\n`])), message: "m" });

    const trees = await Promise.all(["a", "a/b", "a/b/c", "a/b/c/d"].map(async (p) => (await repo.stat("main", p))?.oid ?? ""));
    const reads = new Map<string, number>();

    const asked: Sql = {
      execute: <R extends Row>(q: string, ...params: SqlValue[]) => {
        for (const t of trees) if (params.some((p) => String(p).includes(t))) reads.set(t, (reads.get(t) ?? 0) + 1);

        return sql.execute<R>(q, ...params);
      },
      transaction: (fn) => sql.transaction(fn),
    };

    const counting = new Repository(asked, { limits: LIMITS });

    const bodies = await counting.readMany("main", names);

    assert.deepEqual({ files: bodies.map(text), reads: trees.map((t) => reads.get(t) ?? 0) }, { files: names.map((n) => `${n}\n`), reads: [1, 1, 1, 1] });
  });

  it("is charged as one read: three files of 30 MiB read one at a time, but not together, past read's 64 MiB", async () => {
    const repo = new Repository(memorySql(), { limits: LIMITS });
    const big = (n: number) => Buffer.alloc(30 << 20, n);

    await repo.init({ defaultBranch: "main" });
    await repo.commit({ expect: "any", changes: { x: big(1), y: big(2), z: big(3) }, message: "big" });

    const one = await repo.readMany("main", ["x"]);

    await assert.rejects(repo.readMany("main", ["x", "y", "z"]), LimitError);
    assert.deepEqual(one.map((b) => b?.length), [30 << 20]);
  });

  it("reads the paths as the array held them when it was called: a path of 4,097 bytes appended after is neither read nor refused", async () => {
    const repo = await newRepo();

    await repo.commit({ expect: "any", changes: { a: "a\n" }, message: "m" });

    const paths = ["a"];
    const reading = repo.readMany("main", paths);

    paths.push("x".repeat(4097));

    assert.deepEqual((await reading).map(text), ["a\n"]);
  });

  it("charges an item for each path and each of its parts before it reads: 128 paths of 2,048 parts are over its 262,144 items", async () => {
    const repo = await newRepo();
    const deep = Array.from({ length: 2048 }, () => "a").join("/");

    await repo.commit({ expect: "any", changes: { a: "a\n" }, message: "m" });

    await assert.rejects(repo.readMany("main", Array.from({ length: 128 }, () => deep)), (e: Error) => e instanceof LimitError && e.message === "over 262144 pkt-lines, refs, tree entries or commits");
    assert.deepEqual((await repo.readMany("main", Array.from({ length: 127 }, () => deep))).length, 127);
  });

  it("charges each path's bytes: 16,385 paths of 4,096 bytes are over its 64 MiB", async () => {
    const repo = await newRepo();

    await repo.commit({ expect: "any", changes: { a: "a\n" }, message: "m" });

    await assert.rejects(repo.readMany("main", Array.from({ length: 16_385 }, () => "x".repeat(4096))), (e: Error) => e instanceof LimitError && e.message === "the request inflates to over 64 MiB");
  });

  it("returns independently editable bytes even for two paths to the same loose blob", async () => {
    const repo = await newRepo();

    await repo.commit({ expect: "any", changes: { a: Uint8Array.of(0, 128, 255), b: Uint8Array.of(0, 128, 255) }, message: "binary" });

    const [a, b] = await repo.readMany("main", ["a", "b"]);

    a?.fill(1);

    assert.deepEqual([a, b, await repo.read("main", "a")], [Buffer.from([1, 1, 1]), Buffer.from([0, 128, 255]), Buffer.from([0, 128, 255])]);
  });
});

describe("exportFiles", () => {
  it("yields every file under a directory with its mode and bytes as git ls-tree -z and cat-file print them, in git's order, and no directory or gitlink", async () => {
    const repo = await newRepo();
    const git = new Git();

    try {
      for (const name of ["naïve café.txt", "tab\there", "new\nline", "back\\slash", "quote\"d", "日本/語.md", "日本/deep/空", "z no newline"]) git.write(name, name.startsWith("z") ? "end" : `${name}\n`);

      git.write("bin/run", "#!/bin/sh\n");
      chmodSync(join(git.dir, "bin/run"), 0o755);
      symlinkSync("run", join(git.dir, "bin/link"));
      git.run("add", "-A");
      git.run("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/lib`);
      git.run("commit", "-q", "-m", "names");
      await push(git, repo, ["main"]);

      const listed = git.bytes(Buffer.alloc(0), "ls-tree", "-r", "-z", "main").toString("latin1").split("\0").filter(Boolean).map((line) => {
        const tab = line.indexOf("\t");
        const [mode = "", type = "", oid = ""] = line.slice(0, tab).split(" ");

        return { mode, type, oid, path: Buffer.from(line.slice(tab + 1), "latin1") };
      });

      const fromGit = listed.filter((e) => e.type === "blob").map((e): [Buffer, string, Buffer] => [e.path, e.mode, git.bytes(Buffer.alloc(0), "cat-file", "blob", e.oid)]);
      const inDir = fromGit.filter(([path]) => path.toString().startsWith("日本/"));

      const raw = async (dir: string) => {
        const out: [Buffer, string, Buffer][] = [];

        for await (const f of (await repo.exportFiles("main", dir)).files) out.push([Buffer.from(f.path), f.mode, Buffer.from(f.bytes)]);

        return out;
      };

      assert.deepEqual(listed.filter((e) => e.type === "commit").map((e) => [e.path.toString(), e.mode]), [["vendor/lib", "160000"]]);
      assert.deepEqual({ all: await raw(""), inDir: await raw("日本") }, { all: fromGit, inDir });
    } finally {
      git.remove();
    }
  });

  it("yields paths relative to the directory's canonical spelling: a leading, doubled or trailing slash names the same directory and no path starts with one", async () => {
    const repo = await newRepo();

    await repo.commit({ expect: "any", changes: CHANGES, message: "m" });

    const expected = [["src/a.ts", "100644", "a\n"], ["src/deep/b.ts", "100644", "b\n"]];

    assert.deepEqual(
      { slash: await exported(await repo.exportFiles("main", "/src")), doubled: await exported(await repo.exportFiles("main", "//src//")), paths: await repo.filePaths("main", "/src/") },
      { slash: expected, doubled: expected, paths: ["src/a.ts", "src/deep/b.ts"] },
    );
  });

  it("refuses a tree holding a name that is not UTF-8, which git fsck --strict accepts, rather than yield two names as one path", async () => {
    const repo = await newRepo();

    await pushedTree(repo, [["100644", Buffer.from("a"), "a\n"], ["100644", Buffer.of(0x80), "x\n"], ["100644", Buffer.of(0x81), "y\n"]]);

    const refusal = (e: Error) => e instanceof InputError && e.message === "the root holds a name that is not UTF-8 (hex 80), which no path can name";

    await assert.rejects(exported(await repo.exportFiles("main")), refusal);
    await assert.rejects(repo.filePaths("main"), refusal);
  });

  it("a diff refuses a changed path that is not UTF-8, rather than answer two of them as one, and passes one that did not change", async () => {
    const repo = await newRepo();
    const odd = await pushedTree(repo, [["100644", Buffer.from("a"), "a\n"], ["100644", Buffer.of(0x80), "x\n"], ["100644", Buffer.of(0x81), "y\n"]]);
    const { commit: beside } = await repo.commit({ expect: odd, changes: { a: "changed\n" }, message: "beside them" });
    const { commit: plain } = await repo.commit({ expect: null, branch: "plain", changes: { a: "a\n" }, message: "plain" });

    assert.deepEqual(await repo.diff(odd, beside), [{ path: "a", status: "modified" }]);
    await assert.rejects(repo.diff(plain, odd), (e: Error) => e instanceof InputError && e.message === "a changed path holds a name that is not UTF-8 (hex 80), which no path can name");
  });

  it("charges each file as a read of its own: three files of 30 MiB export together", async () => {
    const repo = new Repository(memorySql(), { limits: LIMITS });

    await repo.init({ defaultBranch: "main" });
    await repo.commit({ expect: "any", changes: { x: Buffer.alloc(30 << 20, 1), y: Buffer.alloc(30 << 20, 2), z: Buffer.alloc(30 << 20, 3) }, message: "big" });

    const sizes: [string, number][] = [];

    for await (const f of (await repo.exportFiles("main")).files) sizes.push([f.path, f.bytes.length]);

    assert.deepEqual(sizes, [["x", 30 << 20], ["y", 30 << 20], ["z", 30 << 20]]);
  });

  it("holds its share of the lock until read to the end, closed, or left unread past the idle limit: a gc defers until then", async () => {
    const filled = async (streamIdleMs: number) => {
      const repo = new Repository(memorySql(), { limits: LIMITS, streamIdleMs });

      await repo.init({ defaultBranch: "main" });
      await repo.commit({ expect: "any", changes: CHANGES, message: "m" });

      return repo;
    };

    const outcome = (gc: GcOutcome) => ("deferred" in gc ? "deferred" : "ran");
    const held = await filled(600_000);
    const read = await held.exportFiles("main");
    const open = [outcome(await held.gc(10))];

    await exported(read);
    open.push(outcome(await held.gc(10)));

    const { files: closed } = await held.exportFiles("main");

    await closed.next();
    open.push(outcome(await held.gc(10)));
    await closed.return(undefined);
    open.push(outcome(await held.gc(10)));

    const { files: unread } = await held.exportFiles("main");

    open.push(outcome(await held.gc(10)));
    await unread.return(undefined);

    const idle = await filled(50);
    const { files: left } = await idle.exportFiles("main");

    open.push(outcome(await idle.gc(60_000)));
    await assert.rejects(left.next(), /the files were not read for 0.05 s; the export was aborted/);

    assert.deepEqual(open, ["deferred", "ran", "deferred", "ran", "deferred", "ran"]);
  });

  it("waits its idle limit for each 2 MiB of the file it last handed out, so a reader that takes 100 ms over a file of 5 MiB, under an idle limit of 50 ms, reads the next", async () => {
    const repo = new Repository(memorySql(), { limits: LIMITS, streamIdleMs: 50 });

    await repo.init({ defaultBranch: "main" });
    await repo.commit({ expect: "any", changes: { a: Buffer.alloc(5 << 20, 1), b: "b\n" }, message: "m" });

    const { files } = await repo.exportFiles("main");
    const first = await files.next();

    await new Promise((resolve) => setTimeout(resolve, 100));

    const second = await files.next();

    assert.deepEqual([first.value?.path, second.value?.path, Buffer.from(second.value?.bytes ?? []).toString()], ["a", "b", "b\n"]);
    await files.return(undefined);
  });

  it("exports the commit its ref named when it opened, and returns that commit's id: a commit that lands before the first read is not exported", async () => {
    const repo = await newRepo();
    const first = await repo.commit({ expect: "any", changes: { a: "1\n" }, message: "one" });
    const opened = await repo.exportFiles("main");

    await repo.commit({ expect: first.commit, changes: { a: "2\n" }, message: "two" });

    assert.deepEqual({ commit: opened.commit, files: await exported(opened) }, { commit: first.commit, files: [["a", "100644", "1\n"]] });
  });

  it("closed while its read of a file is paused frees its share within the idle limit, so a gc runs, and the paused read ends with nothing", async () => {
    const sql = memorySql();
    const { commit } = await (await newRepo(sql)).commit({ expect: "any", changes: { a: "a\n" }, message: "m" });
    const blob = (await (await newRepo(sql)).stat(commit, "a"))?.oid ?? "";
    const paused = gated(sql, (_, params) => params.some((p: SqlValue) => String(p).includes(blob)));
    const repo = new Repository(paused.sql, { limits: LIMITS, streamIdleMs: 50 });
    const { files } = await repo.exportFiles("main");
    const reading = files.next();

    await paused.reached;

    const closing = files.return(undefined);
    const gc = "deferred" in (await repo.gc(1000)) ? "deferred" : "ran";

    paused.release();

    assert.deepEqual({ gc, closed: await closing, read: await reading }, { gc: "ran", closed: { done: true, value: undefined }, read: { done: true, value: undefined } });
  });
});
