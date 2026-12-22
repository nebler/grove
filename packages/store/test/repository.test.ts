import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { checkWritesDoNotOverlapChanges } from "../src/commit.js";
import type { StagedFile } from "../src/staged.js";
import { ConflictError, InputError, LimitError, MissingObject, NotFoundError, ReadOnlyError } from "../src/errors.js";
import { ZERO } from "../src/format/objects.js";
import { bytesOf } from "../src/receive.js";
import { Repository } from "../src/repository.js";
import { unlimited } from "../src/seams.js";
import { Git } from "./oracle.js";
import { memorySql, spied } from "./sqlite.js";
import { author, fetchInto, newRepo, push, source, stored, text } from "./repos.js";

const filesOf = (changes: Record<string, string | null>): StagedFile[] => Object.entries(changes).map(([path, text]) => ({ path, content: text === null ? null : { text }, mode: undefined }));

describe("Repository: files", () => {
  it("accepts branch names and refuses other full refs for init and commit", async () => {
    const repo = new Repository(memorySql());

    for (const branch of ["refs/tags/v1", "refs/notes/commits"]) {
      await assert.rejects(repo.init({ defaultBranch: branch }), InputError);
    }

    await repo.init({ defaultBranch: "refs/heads/main" });

    for (const branch of ["refs/tags/v1", "refs/notes/commits"]) {
      await assert.rejects(repo.commit({ expect: "any", branch, changes: { a: "a" }, message: "m" }), InputError);
    }

    const first = await repo.commit({ expect: "any", branch: "refs/heads/main", changes: { a: "a" }, message: "m" });

    assert.equal(await repo.resolve("HEAD"), first.commit);
  });

  it("commits files and reads them back", async () => {
    const repo = await newRepo();
    const first = await repo.commit({ expect: "any", changes: { "README.md": "hi\n", "src/a.ts": "a", "src/b/c.ts": new Uint8Array([1, 2]) }, message: "first", author });

    assert.deepEqual(first.moved, { name: "refs/heads/main", from: null, to: first.commit });
    assert.equal(text(await repo.read("main", "README.md")), "hi\n");
    assert.equal(text(await repo.read("HEAD", "src/a.ts")), "a");
    assert.deepEqual(await repo.read(first.commit, "src/b/c.ts"), Buffer.from([1, 2]));
    assert.equal(await repo.read("main", "missing"), null);
    assert.equal(await repo.read("main", "src"), null, "a directory is not a file");
    assert.deepEqual((await repo.list("main", "")).map((e) => e.name), ["README.md", "src"]);
    assert.deepEqual((await repo.list("main", "src")).map((e) => [e.name, e.mode]), [["a.ts", "100644"], ["b", "40000"]]);
    assert.deepEqual(await repo.stat("main", "src/a.ts"), { mode: "100644", oid: (await repo.list("main", "src"))[0]?.oid, size: 1 });
    assert.equal(await repo.stat("nope", "a"), null);

    const second = await repo.commit({ expect: first.commit, changes: { "src/a.ts": null, "new.txt": "n" }, message: "second" });

    assert.deepEqual(await repo.diff(first.commit, second.commit), [
      { path: "new.txt", status: "added" },
      { path: "src/a.ts", status: "deleted" },
    ]);

    const log = await repo.log("main", {});

    assert.deepEqual(log.map((c) => c.message), ["second\n", "first\n"]);
    assert.deepEqual(log[0]?.parents, [first.commit]);
    assert.equal((await repo.log("main", { offset: 1 }))[0]?.oid, first.commit);
    assert.equal((await repo.readCommit(second.commit))?.author.startsWith("grove <grove@localhost>"), true);
    assert.equal(await repo.readBlob(second.commit), null, "a commit is not a blob");
  });

  it("keeps the U+FEFF a commit's message and its author's name start with, and every read gives it back", async () => {
    const repo = await newRepo();
    const { commit } = await repo.commit({ expect: "any", changes: { a: "1" }, message: "\ufeffmarked", author: { name: "\ufeffAda", email: "a@b" } });
    const read = [await repo.readCommit(commit), ...(await repo.log("main"))];

    assert.deepEqual(read.map((c) => [c?.message, c?.author.split(" ")[0]]), [["\ufeffmarked\n", "\ufeffAda"], ["\ufeffmarked\n", "\ufeffAda"]]);
  });

  it("refuses a commit onto a branch that moved, and leaves the branch alone", async () => {
    const repo = await newRepo();
    const first = await repo.commit({ expect: "any", changes: { a: "1" }, message: "1" });

    await repo.commit({ expect: "any", changes: { a: "2" }, message: "2" });
    await assert.rejects(repo.commit({ expect: first.commit, changes: { a: "3" }, message: "3" }), ConflictError);
    await assert.rejects(repo.commit({ expect: null, changes: { a: "3" }, message: "3" }), ConflictError);
    assert.equal(text(await repo.read("main", "a")), "2");
  });

  it("refuses paths a commit can't write and files over the limit", async () => {
    const repo = await newRepo();

    for (const path of ["../x", "/abs", "a//b", ".git/config", "a/./b", "bad\ud800", "bad\ud801"]) {
      await assert.rejects(repo.commit({ expect: "any", changes: { [path]: "x" }, message: "x" }), InputError, path);
    }

    await assert.rejects(repo.commit({ expect: "any", changes: { big: new Uint8Array((32 << 20) + 1) }, message: "x" }), LimitError);
    await assert.rejects(repo.commit({ expect: "any", branch: "bad..name", changes: { a: "x" }, message: "x" }), InputError);
  });

  it("finds a path written as a file and a directory among 200,000 others without comparing every pair", () => {
    const changes = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`dir/file${i}`, "x"]));
    const startsWith = String.prototype.startsWith;
    let compared = 0;

    String.prototype.startsWith = function (this: string, ...args: Parameters<string["startsWith"]>) {
      compared++;

      return startsWith.apply(this, args);
    };

    try {
      checkWritesDoNotOverlapChanges(filesOf(changes));
    } finally {
      String.prototype.startsWith = startsWith;
    }

    assert.ok(compared < 4 * 200_000, `${compared} comparisons`);

    for (const paths of [["a", "a.txt", "a/b"], ["a/b/c", "a.b", "a"], ["x/y", "x/y/z"]]) {
      assert.throws(() => checkWritesDoNotOverlapChanges(filesOf(Object.fromEntries(paths.map((p) => [p, "x"])))), /can't be a file and a directory/, paths.join(" "));
    }

    checkWritesDoNotOverlapChanges(filesOf({ "a/b": null, a: "x", "a.txt": "x" }));
  });

  it("refuses every write when read-only", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await repo.seal({ readOnly: true, defaultBranchOnly: false });
      await assert.rejects(repo.commit({ expect: "any", changes: { a: "1" }, message: "1" }), ReadOnlyError);
      await assert.rejects(push(git, repo, ["main"]), ReadOnlyError);
      await assert.rejects(repo.updateRefs([{ name: "refs/heads/x", expect: null, to: null }]), ReadOnlyError);
      assert.deepEqual(await repo.settings(), { defaultBranch: "main", readOnly: true });
    } finally {
      git.remove();
    }
  });
});

describe("Repository: a seal's transactions", () => {
  it("a seal with no ref to drop records the packs it inherited and its settings in one transaction", async () => {
    const git = new Git();
    const commits: number[] = [];
    const sql = memorySql({ committed: (rows) => void commits.push(rows) });
    const repo = await newRepo(sql);

    try {
      git.write("a.txt", "a\n");
      git.commit("a");
      await push(git, repo, ["main"]);
      commits.length = 0;
      await repo.seal({ readOnly: true, defaultBranchOnly: true });
      const meta = await sql.execute<{ k: string; v: string }>("SELECT k, v FROM meta WHERE k IN ('forkedAt', 'readOnly') ORDER BY k");

      assert.deepEqual({ commits, meta: meta.map((r) => [r.k, r.v]) }, { commits: [2], meta: [["forkedAt", "1"], ["readOnly", "1"]] });
    } finally {
      git.remove();
    }
  });
});

describe("Repository: bundle and unbundle (a clone)", () => {
  it("reads a bundle from a producer that reuses its chunk buffer", async () => {
    const from = await newRepo();
    const to = new Repository(memorySql(), { limits: { ...unlimited, maxPushBytes: 1 << 20 } });

    await from.commit({ expect: "any", changes: { a: "hello" }, message: "initial" });
    await to.init({ defaultBranch: "main" });

    const bundle = await from.bundle();

    async function* reused() {
      const scratch = Buffer.alloc(16);

      for await (const chunk of bundle) {
        for (let offset = 0; offset < chunk.length; offset += scratch.length) {
          const length = chunk.copy(scratch, 0, offset, offset + scratch.length);

          yield scratch.subarray(0, length);
        }
      }
    }

    await to.unbundle(reused());
    assert.equal(text(await to.read("main", "a")), "hello");
  });

  it("a bundle one of whose refs is refused moves none of them, whether its pack was stored before its refs or with them, and a whole one lands after it", async () => {
    const from = await newRepo();
    const { commit } = await from.commit({ expect: "any", changes: { a: "hello" }, message: "initial" });
    const parts: Buffer[] = [];

    for await (const part of await from.bundle()) parts.push(part);

    const whole = Buffer.concat(parts);
    const pack = whole.subarray(whole.indexOf("\n\n") + 2);
    const partly = Buffer.concat([Buffer.from(`# v2 git bundle\n${commit} refs/heads/good\n${"1".repeat(40)} refs/heads/bad\n\n`), pack]);

    for (const hooks of [{}, { beforeRefUpdate: async () => undefined }]) {
      const to = new Repository(memorySql(), { limits: unlimited, hooks });

      await to.init({ defaultBranch: "main" });
      await assert.rejects(to.unbundle(bytesOf(partly)), /^Error: clone: refs\/heads\/bad: /);
      assert.deepEqual(await to.refs(), new Map());
      await to.unbundle(bytesOf(whole));
      assert.deepEqual(await to.refs(), new Map([["refs/heads/main", commit]]));
      assert.equal(text(await to.read("main", "a")), "hello");
      await to.gc();
      assert.equal((await to.metrics()).objects, 3);
    }
  });

  it("a bundle over the clone cap (one push's limit) is refused before anything is stored, and frees its source", async () => {
    const from = await newRepo();
    const to = new Repository(memorySql(), { limits: { ...unlimited, maxPushBytes: 64 << 10 } });

    await from.commit({ expect: "any", changes: { big: randomBytes(100_000) }, message: "100 KB that doesn't compress" });
    await to.init({ defaultBranch: "main" });
    await assert.rejects(to.unbundle(await from.bundle()), (e) => e instanceof LimitError && /over the limit of 0.0625 MiB/.test(e.message));
    assert.equal((await to.metrics()).objects, 0);
    assert.deepEqual(await to.refs(), new Map());
    assert.ok("deleted" in (await from.gc()));
  });
});

describe("Repository: ref names that are not text", () => {
  it("unbundles no bundle whose ref name is not UTF-8, rather than store it under U+FFFD", async () => {
    const from = await newRepo();
    const to = await newRepo();

    await from.commit({ expect: "any", changes: { a: "1" }, message: "one" });

    const parts: Buffer[] = [];

    for await (const part of await from.bundle()) parts.push(part);

    const bytes = Buffer.concat(parts);
    const head = bytes.indexOf("\n\n");
    const odd = Buffer.concat([Buffer.from(bytes.subarray(0, head).toString("latin1").replace("refs/heads/main", "refs/heads/\xff"), "latin1"), bytes.subarray(head)]);

    await assert.rejects(to.unbundle((async function* () {
      yield odd;
    })()), /a bundle's ref name is not UTF-8/);
    assert.deepEqual(await to.refs(), new Map());
  });

  it("finds nothing at a name that is not well-formed, in every read that takes a ref, as at a ref that does not exist, beside a branch named U+FFFD", async () => {
    const repo = await newRepo();
    const { commit } = await repo.commit({ expect: "any", changes: { a: "1" }, message: "one" });

    await repo.updateRefs([{ name: "refs/heads/\ufffd", expect: null, to: commit }]);

    const reads = async (ref: string) => {
      const settled = async <T>(read: () => Promise<T>): Promise<string> => {
        try {
          return `gave ${JSON.stringify(await read())}`;
        } catch (e) {
          return `threw ${e instanceof Error ? e.constructor.name : "a value"}`;
        }
      };

      return {
        resolve: await settled(() => repo.resolve(ref)),
        read: await settled(() => repo.read(ref, "a")),
        stat: await settled(() => repo.stat(ref, "a")),
        list: await settled(() => repo.list(ref, "")),
        log: await settled(async () => (await repo.log(ref)).map((c) => c.oid)),
        diffFrom: await settled(() => repo.diff(ref, "main")),
        diffTo: await settled(() => repo.diff("main", ref)),
      };
    };

    assert.equal(await repo.resolve("refs/heads/\ufffd"), commit);
    assert.deepEqual(await reads("refs/heads/\ud800"), await reads("refs/heads/nope"));
    assert.deepEqual(await reads("\ud800"), await reads("nope"));
    assert.deepEqual(await reads("refs/heads/nope"), { resolve: "gave null", read: "gave null", stat: "gave null", list: "gave []", log: "gave []", diffFrom: "threw NotFoundError", diffTo: "threw NotFoundError" });
  });

  it("creates no repository whose default branch is no branch name: one not well-formed would be HEAD at U+FFFD", async () => {
    for (const defaultBranch of ["\ud800", "a..b", ""]) {
      await assert.rejects(new Repository(memorySql()).init({ defaultBranch }), (e) => e instanceof InputError && /not a branch name/.test(e.message), defaultBranch);
    }
  });
});

describe("Repository: clear", () => {
  it("empties the database for a host that can't destroy it once a push under way has landed, and refuses every write after", async () => {
    const git = source();
    const sql = memorySql();
    const atRefs = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();

    const repo = await newRepo(sql, { beforeRefUpdate: async () => {
      atRefs.resolve();
      await go.promise;
    } });

    try {
      await repo.commit({ expect: "any", changes: { a: "1" }, message: "1" });

      const pushing = push(git, repo, ["side=main"]);

      await atRefs.promise;

      const clearing = repo.clear();

      go.resolve();
      assert.ok((await pushing).results.every((r) => r.ok));
      await clearing;
      assert.deepEqual(await repo.refs(), new Map());
      assert.equal((await repo.metrics()).objects, 0);

      const other = await newRepo();

      await other.commit({ expect: "any", changes: { b: "2" }, message: "2" });

      const writes: [string, () => Promise<object | void>][] = [
        ["commit", () => repo.commit({ expect: "any", changes: { a: "1" }, message: "1" })],
        ["push", () => push(git, repo, ["main"])],
        ["updateRefs", () => repo.updateRefs([{ name: "refs/heads/x", expect: null, to: null }])],
        ["init", () => repo.init({ defaultBranch: "main" })],
        ["seal", () => repo.seal({ readOnly: false, defaultBranchOnly: false })],
        ["unbundle", async () => repo.unbundle(await other.bundle())],
      ];

      for (const [what, write] of writes) await assert.rejects(write, ReadOnlyError, what);

      assert.equal((await repo.metrics()).objects, 0);
      assert.deepEqual(await repo.refs(), new Map());
    } finally {
      git.remove();
    }
  });
});

describe("Repository: refs", () => {
  it("a repeated move object reports the creation and the stale retry in input order", async () => {
    const repo = await newRepo();
    const { commit } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "one" });
    const name = "refs/heads/try";
    const move = { name, expect: null, to: commit };
    const change = { name, from: null, to: commit };

    assert.deepEqual(await repo.updateRefs([move, move]), {
      results: [{ name, ok: true, change }, { name, ok: false, reason: "stale info (ref moved)" }],
      moved: [change],
    });
    assert.equal(await repo.resolve("try"), commit);
  });

  it("creates, moves and deletes branches by compare-and-set, all or each", async () => {
    const repo = await newRepo();
    const { commit: a } = await repo.commit({ expect: "any", changes: { f: "1" }, message: "1" });
    const { commit: b } = await repo.commit({ expect: "any", changes: { f: "2" }, message: "2" });

    const created = await repo.updateRefs([{ name: "refs/heads/try", expect: null, to: a }]);

    assert.deepEqual(created.moved, [{ name: "refs/heads/try", from: null, to: a }]);

    const mixed = await repo.updateRefs([
      { name: "refs/heads/try", expect: a, to: b },
      { name: "refs/heads/main", expect: a, to: null },
      { name: "refs/heads/ghost", expect: null, to: "1".repeat(40) },
      { name: "refs/heads/bad..name", expect: null, to: a },
    ]);

    assert.deepEqual(mixed.results.map((r) => (r.ok ? "ok" : r.reason)), ["ok", "stale info (ref moved)", `missing commit ${"1".repeat(40)}`, "invalid ref name"]);
    assert.deepEqual(mixed.moved, [{ name: "refs/heads/try", from: a, to: b }]);

    const deleted = await repo.updateRefs([{ name: "refs/heads/try", expect: b, to: null }]);

    assert.deepEqual(deleted.moved, [{ name: "refs/heads/try", from: b, to: null }]);
    assert.deepEqual([...(await repo.refs()).keys()], ["refs/heads/main"]);
  });
});

describe("Repository: packs", () => {
  it("receives a pack git made; every ref change comes back", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      const r = await push(git, repo, ["main", "feature", "refs/tags/v1"]);

      assert.equal(r.unpack, "ok");
      assert.equal(await repo.needsGc(), false);
      assert.deepEqual(r.moved.map((m) => m.name), ["refs/heads/main", "refs/heads/feature", "refs/tags/v1"]);
      assert.equal(text(await repo.read("main", "a/b/deep.txt")), "deep\n");
      assert.equal(await repo.peel(git.run("rev-parse", "v1")), git.run("rev-parse", "main"));
      assert.equal((await repo.metrics()).objects, git.objects().size);
    } finally {
      git.remove();
    }
  });

  it("refuses a stale push and a broken one; only the stale one leaves garbage", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await push(git, repo, ["main=main~1"]);

      const stale = await repo.receive(git.pack(["main"]), [{ name: "refs/heads/main", expect: ZERO.replace(/0/g, "1"), to: git.run("rev-parse", "main") }]);

      assert.deepEqual(stale.results, [{ name: "refs/heads/main", ok: false, reason: "stale info (ref moved)" }]);
      assert.equal(await repo.needsGc(), true);

      const broken = git.pack(["main"]);

      broken.writeUInt32BE(broken.readUInt32BE(8) + 1, 8);

      const clean = await newRepo();
      const r = await clean.receive(broken, [{ name: "refs/heads/x", expect: null, to: git.run("rev-parse", "main") }]);

      assert.notEqual(r.unpack, "ok");
      assert.equal(await clean.needsGc(), false);
      assert.deepEqual(r.moved, []);
    } finally {
      git.remove();
    }
  });

  it("refuses a push over the limits before storing anything", async () => {
    const git = source();
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 64 << 20, maxObjects: 3, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 } });

    await repo.init({ defaultBranch: "main" });

    try {
      const r = await push(git, repo, ["main"]);

      assert.match(r.unpack, /over the limit of 3/);
      assert.equal(await repo.needsGc(), false);
      assert.equal((await repo.metrics()).objects, 0);
    } finally {
      git.remove();
    }
  });

  it("sends packs git accepts: a clone, and a fetch of only what's new", async () => {
    const git = source();
    const repo = await newRepo();

    try {
      await push(git, repo, ["main"]);

      const main = git.run("rev-parse", "main");
      const clone = await fetchInto(repo, [main]);

      git.verifyPack(clone.pack, main);

      const common = await repo.have([git.run("rev-parse", "main~1"), "f".repeat(40)]);

      assert.deepEqual(common, [git.run("rev-parse", "main~1")]);

      const fetch = await fetchInto(repo, [main], common);

      assert.equal(fetch.objects, 3);
    } finally {
      git.remove();
    }
  });
});

function fastImported(commits: number, mergeEvery: number): Git {
  const git = new Git();
  const out: string[] = [];
  const blob = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;

  const commit = (ref: string, mark: number, from: number, ...merges: number[]) =>
    `commit ${ref}\nmark :${mark}\ncommitter t <t@t> ${mark} +0000\n${blob(`c${mark}`)}${from ? `from :${from}\n` : ""}${merges.map((m) => `merge :${m}\n`).join("")}M 644 inline f\n${blob(String(mark))}`;


  for (let i = 1; i <= commits; i++) {
    const merges: number[] = [];

    if (i % mergeEvery === 0) {
      out.push(commit("refs/heads/side", 100_000 + i, i - 1), commit("refs/heads/side", 200_000 + i, 100_000 + i));
      merges.push(200_000 + i);
    }

    if (i % (5 * mergeEvery) === 0) {
      out.push(commit("refs/heads/other", 300_000 + i, i - 1));
      merges.push(300_000 + i);
    }

    out.push(commit("refs/heads/main", i, i - 1, ...merges));
  }

  git.bytes(Buffer.from(out.join("")), "fast-import", "--quiet");

  return git;
}

it("diff batches only differing trees at each depth and reports each changed path", async () => {
  const treeRows: number[] = [];
  const sql = spied(memorySql(), (q, rows) => { if (q.includes("o.type <> 'blob'")) treeRows.push(rows.length); });
  const repo = await newRepo(sql);
  const first = await repo.commit({ expect: "any", changes: { "a/x": "one", "b/x": "two", "c/x": "same" }, message: "first" });
  const second = await repo.commit({ expect: "any", changes: { "a/x": "three", "b/y": "four" }, message: "second" });

  treeRows.length = 0;

  const changes = await repo.diff(first.commit, second.commit);

  assert.deepEqual({ changes, treeRows }, {
    changes: [{ path: "a/x", status: "modified" }, { path: "b/y", status: "added" }],
    treeRows: [2, 4],
  });
});

it("a file read takes the branch and its loose commit in one statement, ahead of a same-named tag", async () => {
  const statements: string[] = [];
  const repo = await newRepo(spied(memorySql(), (q) => { statements.push(q); }));
  const first = await repo.commit({ expect: "any", changes: { file: "branch" }, message: "first" });
  const tagged = await repo.commit({ expect: "any", branch: "other", changes: { file: "tag" }, message: "tag" });

  await repo.updateRefs([{ name: "refs/tags/main", expect: null, to: tagged.commit }]);

  statements.length = 0;

  const branch = text(await repo.read("main", "file"));
  const byName = statements.length;

  statements.length = 0;

  const commit = text(await repo.read(first.commit, "file"));
  const byId = statements.length;

  assert.deepEqual({ branch, byName, commit, byId, tag: text(await repo.read("refs/tags/main", "file")) },
    { branch: "branch", byName: 3, commit: "branch", byId: 3, tag: "tag" });
});

describe("Repository: log", () => {
  it("reports a missing parent from an old commit whose parent line was longer than an id", async () => {
    const sql = memorySql();
    const repo = await newRepo(sql);
    const parent = "a".repeat(41);
    const body = Buffer.from(`tree ${ZERO}\nparent ${parent}\nauthor a <a@a> 0 +0000\ncommitter a <a@a> 0 +0000\n\nold\n`);
    const oid = await stored(sql, "commit", body);

    await sql.execute("DELETE FROM quarantine WHERE oid = ?", oid);

    await assert.rejects(repo.log(oid, { limit: 2 }), new MissingObject(`missing object ${parent}`));
  });

  it("an offset skips first parents as git log --first-parent --skip does, across merges and an octopus, with the parents index and without it", async () => {
    const git = fastImported(120, 4);
    const sql = memorySql();
    const repo = await newRepo(sql);

    try {
      await push(git, repo, ["main"]);

      const asGit = (offset: number) => git.run("log", "--first-parent", `--skip=${offset}`, "-n", "7", "--format=%H", "main").split("\n").filter(Boolean);
      const offsets = [0, 1, 3, 4, 5, 19, 20, 21, 64, 113, 119, 120, 125];
      const expected = offsets.map(asGit);
      const logged = async () => Promise.all(offsets.map(async (offset) => (await repo.log("main", { offset, limit: 7 })).map((c) => c.oid)));

      assert.deepEqual(await logged(), expected);
      await sql.execute("DELETE FROM parents");
      assert.deepEqual(await logged(), expected);
    } finally {
      git.remove();
    }
  });

  it("pages through after a cursor as git log --first-parent does, across merges and an octopus, and a commit that lands between pages shifts none of them", async () => {
    const git = fastImported(40, 4);
    const repo = await newRepo();

    try {
      await push(git, repo, ["main"]);

      const pages: string[][] = [(await repo.log("main", { limit: 7 })).map((c) => c.oid)];
      const tip = git.run("rev-parse", "main");

      await repo.commit({ expect: tip, changes: { g: "landed between pages" }, message: "between" });

      for (let after = pages.at(-1)?.at(-1); after !== undefined; after = pages.at(-1)?.at(-1)) {
        const page = (await repo.log("main", { limit: 7, after })).map((c) => c.oid);

        if (page.length === 0) break;

        pages.push(page);
      }

      assert.deepEqual(pages.flat(), git.run("log", "--first-parent", "--format=%H", "main").split("\n"));
      assert.deepEqual(pages.map((p) => p.length), [7, 7, 7, 7, 7, 5]);
    } finally {
      git.remove();
    }
  });

  it("an offset after a cursor skips from the cursor's first parent; a cursor that is no stored commit is not found, one that is no id is refused", async () => {
    const git = fastImported(20, 4);
    const repo = await newRepo();

    try {
      await push(git, repo, ["main"]);

      const after = git.run("rev-parse", "main~5");
      const tree = git.run("rev-parse", "main^{tree}");
      const logged = (await repo.log("main", { after, offset: 2, limit: 3 })).map((c) => c.oid);

      assert.deepEqual(logged, git.run("log", "--first-parent", "--skip=2", "-n", "3", "--format=%H", "main~6").split("\n"));
      await assert.rejects(repo.log("main", { after: tree }), NotFoundError);
      await assert.rejects(repo.log("main", { after: "f".repeat(40) }), NotFoundError);
      await assert.rejects(repo.log("main", { after: "main" }), InputError);
      assert.deepEqual(await repo.log("main", { after: git.run("rev-list", "--max-parents=0", "main") }), []);
    } finally {
      git.remove();
    }
  });

  it("an offset of 998 on a line of 1,000 commits reads the skip and the remaining ids in one query each", async () => {
    const git = fastImported(1000, Infinity);
    const statements: string[] = [];
    const repo = await newRepo(spied(memorySql(), (q) => void statements.push(q)));

    try {
      await push(git, repo, ["main"]);
      statements.length = 0;

      const logged = (await repo.log("main", { offset: 998, limit: 5 })).map((c) => c.oid);

      assert.deepEqual(logged, git.run("log", "--skip=998", "-n", "5", "--format=%H", "main").split("\n"));
      assert.deepEqual(statements.flatMap((q) => q.includes("FROM parents") ? [q.includes("max(n) AS n")] : []), [true, false]);
    } finally {
      git.remove();
    }
  });

  it("reads the first-parent ids and bodies of a page of loose commits in one query each", async () => {
    const reads: number[] = [];

    const repo = await newRepo(spied(memorySql(), (q, rows) => {
      if (q.includes("FROM parents") || q.includes("o.type <> 'blob'")) reads.push(rows.length);
    }));

    for (let i = 0; i < 6; i++) await repo.commit({ expect: "any", changes: { file: String(i) }, message: String(i) });

    reads.length = 0;

    const logged = await repo.log("main", { limit: 4 });

    assert.deepEqual({ messages: logged.map((c) => c.message), reads }, { messages: ["5\n", "4\n", "3\n", "2\n"], reads: [4, 4] });
  });
});
