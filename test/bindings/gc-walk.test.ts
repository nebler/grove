// ReachWalk over everything, as gc drives it, through each built binding (binding.ts): walked over a
// repository git made, the objects it keeps are what `git rev-list --objects --all` lists and those it
// calls dead what `git fsck --unreachable --no-reflogs` finds; every error of the scope, the answers
// over everything and `mark`, with its code, whose fault it is and whether it is a limit, written
// out; a walk that is busy, closed or broken; what the loader reads of `mark`'s argument.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { ReachWalk as ReachWalkType } from "../../crates/format-napi/index.js";
import { api as binding, code } from "./binding.js";

const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

/**
 * A repository of what gc meets: a merge, a file two directories down, a submodule's entry, tags
 * of a commit, of a tag, of a tree and of a blob, a branch deleted with the commit, tree and file
 * only it had, and a blob written alone.
 */
class Repo {
  readonly dir = mkdtempSync(join(tmpdir(), "grove-gc-walk-"));

  constructor() {
    this.git("init", "-q", "-b", "main");
    this.write("a", "a\n");
    this.commit("one");
    this.git("checkout", "-q", "-b", "side");
    this.write("s/x", "side\n");
    this.commit("side");
    this.git("checkout", "-q", "main");
    this.write("d/e/f", "deep\n");
    this.commit("two");
    this.git("merge", "-q", "--no-ff", "-m", "merge", "side");
    this.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    this.git("commit", "-q", "-m", "submodule");
    this.git("tag", "-a", "t1", "-m", "t1", "main~1");
    this.git("-c", "advice.nestedTag=false", "tag", "-a", "t2", "-m", "t2", "t1");
    this.git("tag", "-a", "tt", "-m", "tt", "main~2^{tree}");
    this.git("tag", "-a", "tb", "-m", "tb", "main:a");
    this.git("checkout", "-q", "-b", "gone");
    this.write("g/h", "gone\n");
    this.commit("gone");
    this.git("checkout", "-q", "main");
    this.git("branch", "-q", "-D", "gone");
    // An object no ref reaches, written from stdin.
    execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: this.dir, env, input: "alone\n" });
  }

  write(path: string, text: string) {
    mkdirSync(join(this.dir, path, ".."), { recursive: true });
    writeFileSync(join(this.dir, path), text);
  }

  git(...args: string[]): string {
    // No input: a git that ends without reading its stdin fails the write on Linux (EPIPE).
    return execFileSync("git", args, { cwd: this.dir, env, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 }).toString();
  }

  commit(message: string) {
    this.git("add", "-A");
    this.git("commit", "-q", "-m", message);
  }

  /** The refs' ids, in the order git lists the refs. */
  tips(): string[] {
    return this.git("for-each-ref", "--format=%(objectname)").trim().split("\n");
  }

  /** Every object, by id: its type and body, as `git cat-file --batch-all-objects --batch` prints it. */
  objects(): Map<string, { kind: string; data: Buffer }> {
    const out = execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], { cwd: this.dir, env, maxBuffer: 1 << 28 });
    const objects = new Map<string, { kind: string; data: Buffer }>();

    for (let at = 0; at < out.length; ) {
      const nl = out.indexOf(10, at);
      const [id = "", kind = "", size = ""] = out.subarray(at, nl).toString().split(" ");

      objects.set(id, { kind, data: out.subarray(nl + 1, nl + 1 + Number(size)) });
      at = nl + 1 + Number(size) + 1;
    }

    return objects;
  }

  remove() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Ids as a walk takes them: 40 hex digits each, one after another. */
const packed = (ids: string[]) => Buffer.from(ids.join(""), "latin1");

const unpacked = (ids: Uint8Array) => Buffer.from(ids).toString("latin1").match(/.{40}/g) ?? [];

/** The byte a type crosses as, in an answer and in a stored object to mark. */
const BYTE = new Map([
  ["commit", "c"],
  ["tree", "r"],
  ["tag", "t"],
  ["blob", "b"],
]);

const missing = (id: string) => Buffer.from(`${id}m`, "latin1");

const blob = (id: string) => Buffer.from(`${id}b`, "latin1");

/** A body's answer: its id, its type's byte, its length in 8 bytes, little-endian, and the body. */
function body(id: string, what: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(8);

  length.writeBigUInt64LE(BigInt(data.length));

  return Buffer.concat([Buffer.from(`${id}${what}`, "latin1"), length, data]);
}

/** Stored objects to mark: each id and its type's byte. */
const stored = (objects: [string, string][]) => Buffer.from(objects.map(([id, kind]) => `${id}${BYTE.get(kind) ?? "?"}`).join(""), "latin1");

interface Thrown {
  code: string;
  causeCode?: string;
  blame: string;
  isLimit: boolean;
  message: string;
}

function thrownBy(fn: () => void): Thrown | "nothing thrown" {
  try {
    fn();
  } catch (e) {
    if (!(e instanceof Error) || !("code" in e) || !("isLimit" in e) || !("blame" in e)) throw e;

    const thrown: Thrown = { code: String(e.code), blame: String(e.blame), isLimit: e.isLimit === true, message: e.message };

    if ("causeCode" in e && Object.hasOwn(e, "causeCode")) thrown.causeCode = String(e.causeCode);

    return thrown;
  }

  return "nothing thrown";
}

const ID = (c: string) => c.repeat(40);

/** A tree's body of `entries`, each its mode, its name and its id, in the order given. */
const treeBody = (...entries: [string, string, string][]) => Buffer.concat(entries.map(([mode, name, id]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")])));

const commitOf = (tree: string) => Buffer.from(`tree ${tree}\nauthor t <t@t> 1 +0000\ncommitter t <t@t> 1 +0000\n\nm\n`);

/** A walk, and the ids its first step handed out. */
interface Walking {
  walk: ReachWalkType;
  ids: string[];
}

/** The stored objects a walk keeps, and those it deletes, each sorted. */
interface Marked {
  live: string[];
  dead: string[];
}

const name = "napi";
  const WIDE = { maxBytes: binding.MAX_SIZE };

  /** A walk over everything from `tips`, and the ids its first step hands out. */
  function everything(tips: string[], limits = WIDE): Walking {
    const walk = new binding.ReachWalk(limits, packed([]), "everything");

    walk.tips(packed(tips));

    const ask = walk.step(400);

    return { walk, ids: ask instanceof Uint8Array ? unpacked(ask) : [] };
  }

  /** A walk over everything from `A`, a commit of the tree `T` that names `entries`, driven to its end: T's entries' own answers missing. */
  function done(entries: [string, string, string][]): ReachWalkType {
    const { walk } = everything([ID("a")]);

    walk.answer(body(ID("a"), "c", commitOf(ID("7"))));
    walk.step(400);
    walk.answer(body(ID("7"), "r", treeBody(...entries)));

    for (let ask = walk.step(400); ask !== "done"; ask = walk.step(400)) {
      if (ask === "wait") throw new Error("a wait with every id answered");

      walk.answer(Buffer.concat(unpacked(ask).map(missing)));
    }

    return walk;
  }

  describe(`${name}: ReachWalk over everything`, () => {
    let repo: Repo;

    before(() => {
      repo = new Repo();
    });

    after(() => repo?.remove());

    /** Drives a walk over everything over the repository as gc's driver does, `maxIds` at a time; the stored objects it keeps and those it deletes. */
    function marked(maxIds: number): Marked {
      const objects = repo.objects();
      const walk = new binding.ReachWalk(WIDE, packed([]), "everything");

      assert.equal(walk.tips(packed(repo.tips())), false);

      for (let ask = walk.step(maxIds); ask !== "done"; ask = walk.step(maxIds)) {
        assert.notEqual(ask, "wait", "every id handed out was answered");

        const answers = (ask === "wait" ? [] : unpacked(ask)).map((id) => {
          const o = objects.get(id);

          if (o === undefined) return missing(id);

          return o.kind === "blob" ? blob(id) : body(id, BYTE.get(o.kind) ?? "?", o.data);
        });

        walk.answer(Buffer.concat(answers));
      }

      const all = [...objects].map(([id, o]): [string, string] => [id, o.kind]);
      const verdicts = walk.mark(stored(all));

      walk.close();

      return { live: all.flatMap(([id], k) => (verdicts[k] === 1 ? [id] : [])).toSorted(), dead: all.flatMap(([id], k) => (verdicts[k] === 0 ? [id] : [])).toSorted() };
    }

    test("keeps what git rev-list --objects --all lists and calls dead what git fsck --unreachable finds, whatever it is handed out at a time", () => {
      const listed = repo.git("rev-list", "--objects", "--all").trim().split("\n").map((l) => l.slice(0, 40)).toSorted();
      const unreachable = repo.git("fsck", "--unreachable", "--no-reflogs", "--no-progress").trim().split("\n").map((l) => l.split(" ")[2] ?? "").toSorted();

      // Something of each type is dead: the deleted branch's commit, its trees and its file, and the blob alone.
      assert.equal(unreachable.length, 5);

      for (const maxIds of [400, 1, 7]) assert.deepEqual(marked(maxIds), { live: listed, dead: unreachable }, `${maxIds} at a time`);
    });

    test("a file is kept unread, a directory read, a submodule's commit not met, and an id met as a file then named as a directory read", () => {
      const walk = done([
        ["100644", "f", ID("1")],
        ["040000", "g", ID("2")],
        ["160000", "s", ID("3")],
        ["100644", "x", ID("4")],
        ["40000", "y", ID("4")],
      ]);

      // Each directory among them answered missing.
      assert.deepEqual([...walk.mark(stored([[ID("1"), "blob"], [ID("2"), "tree"], [ID("3"), "commit"], [ID("4"), "tree"], [ID("5"), "blob"]]))], [1, 1, 0, 1, 0]);
      // One tip; four answers (A, T and the two directories); the commit's one name and the tree's
      // four, the submodule's not among them; and the five verdicts.
      assert.equal(walk.work(), 1 + 4 + 5 + 5);
    });

    test("every error has the core's code or the binding's, its cause's code, whose fault it is, and whether it is a limit", () => {
      const filed = () => done([["100644", "t", ID("2")]]);

      const broken = () => {
        const walk = everything([ID("a")]).walk;

        thrownBy(() => walk.answer(missing(ID("e"))));

        return walk;
      };

      const unread = { code: "walk.unfinished", blame: "host", isLimit: false, message: "the walk was asked what it reached before it was done" };
      const isBroken = { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" };
      const badStored = { code: code("bad_stored"), blame: "host", isLimit: false, message: "stored objects to mark are packed as index.d.ts says" };
      const badScope = { code: code("bad_scope"), blame: "host", isLimit: false, message: "a walk's scope is history or everything" };
      const wide = Array.from({ length: 1000 }, (_, i): [string, string, string] => ["40000", `d${String(i).padStart(4, "0")}`, (i + 1).toString(16).padStart(40, "0")]);

      // SAFETY, for every `as never` below: the type says which scopes JavaScript may pass; each passes one it may not.
      const cases: [string, () => void, Thrown][] = [
        // SAFETY: passing an invalid scope at runtime to verify addon refusal.
        ["a scope of no name", () => void new binding.ReachWalk(WIDE, packed([]), "all" as never), badScope],
        // SAFETY: passing an invalid scope at runtime to verify addon refusal.
        ["a scope in capitals", () => void new binding.ReachWalk(WIDE, packed([]), "Everything" as never), badScope],
        // SAFETY: passing an invalid scope at runtime to verify addon refusal.
        ["a scope far too long, after the limits", () => void new binding.ReachWalk({ maxBytes: -1 }, packed([]), "everything".repeat(1000) as never), { code: code("bad_number"), blame: "host", isLimit: false, message: "maxBytes must be a whole number from 0 to 2^53 - 1 that its field holds" }],
        // SAFETY: passing an invalid scope at runtime to verify addon refusal.
        ["a scope far too long", () => void new binding.ReachWalk(WIDE, packed([]), "everything".repeat(1000) as never), badScope],
        ["a tree past the limit", () => everything([ID("7")], { maxBytes: 4096 }).walk.answer(body(ID("7"), "r", treeBody(...wide))), { code: "walk.too_large", blame: "limit", isLimit: true, message: "the walk would hold over 4096 bytes" }],
        ["a tree cut short", () => everything([ID("7")]).walk.answer(body(ID("7"), "r", Buffer.from("40000 d\0ab"))), { code: "walk.bad_tree", causeCode: "object.truncated_tree", blame: "input", isLimit: false, message: `tree ${ID("7")}: truncated tree entry at 0` }],
        ["a commit with no tree line", () => everything([ID("a")]).walk.answer(body(ID("a"), "c", Buffer.from("author t <t@t> 1 +0000\n\nm\n"))), { code: "walk.bad_commit", causeCode: "object.bad_commit", blame: "input", isLimit: false, message: `commit ${ID("a")}: commit with a bad tree or parent line at 0` }],
        ["a budget spent, over everything", () => everything([ID("a")]).walk.answer(Buffer.from(`${ID("a")}s`)), { code: "walk.partial", blame: "host", isLimit: false, message: `an answer for ${ID("a")} below which the walk cannot go on` }],
        ["a stored tree that a tree names as a file", () => filed().mark(stored([[ID("1"), "blob"], [ID("2"), "tree"]])), { code: "walk.unfollowed", blame: "input", isLimit: false, message: `tree ${ID("2")} is named only as a file: what is below it was not met` }],
        ["a stored commit that a tree names as a file", () => filed().mark(stored([[ID("2"), "commit"]])), { code: "walk.unfollowed", blame: "input", isLimit: false, message: `commit ${ID("2")} is named only as a file: what is below it was not met` }],
        ["a stored tag that a tree names as a file", () => filed().mark(stored([[ID("2"), "tag"]])), { code: "walk.unfollowed", blame: "input", isLimit: false, message: `tag ${ID("2")} is named only as a file: what is below it was not met` }],
        ["a walk over history asked to mark", () => {
          const walk = new binding.ReachWalk(WIDE, packed([]));

          walk.step(400);
          walk.mark(packed([]));
        }, { code: "walk.not_everything", blame: "host", isLimit: false, message: "a walk over history was asked what gc keeps" }],
        ["marking before it is done", () => everything([ID("a")]).walk.mark(stored([[ID("a"), "commit"]])), unread],
        ["marking nothing before it is done", () => everything([ID("a")]).walk.mark(packed([])), unread],
        ["marking after an error", () => broken().mark(stored([[ID("a"), "commit"]])), isBroken],
        ["marking nothing after an error", () => broken().mark(packed([])), isBroken],
        ["marking objects not packed so, after an error", () => broken().mark(Buffer.from("x")), isBroken],
        ["an object of no type", () => filed().mark(Buffer.from(`${ID("1")}x`)), badStored],
        ["an object cut short", () => filed().mark(Buffer.from(ID("1"))), badStored],
        ["an object whose id is in capitals", () => filed().mark(Buffer.from(`${ID("A")}b`)), badStored],
        ["an answer of another kind, over everything", () => everything([ID("a")]).walk.answer(Buffer.from(`${ID("a")}x`)), { code: code("bad_answers"), blame: "host", isLimit: false, message: "a walk's answers are packed as index.d.ts says" }],
      ];

      assert.deepEqual(
        cases.map(([what, call]) => [what, thrownBy(call)]),
        cases.map(([what, , want]) => [what, want]),
      );
    });

    test("a refusal to mark leaves what the walk reached as it was, and the walk usable: objects not packed so, and a stored tree named as a file, and then it marks what it can", () => {
      const walk = done([["100644", "t", ID("2")], ["100644", "u", ID("3")]]);

      const codes = [() => walk.mark(Buffer.from("x")), () => walk.mark(stored([[ID("3"), "blob"], [ID("2"), "tree"]]))].map((call) => {
        const thrown = thrownBy(call);

        return thrown === "nothing thrown" ? thrown : thrown.code;
      });

      assert.deepEqual(codes, [code("bad_stored"), "walk.unfollowed"]);
      assert.deepEqual([...walk.mark(stored([[ID("3"), "blob"], [ID("2"), "blob"], [ID("9"), "tree"]]))], [1, 1, 0]);
      assert.deepEqual([...walk.reached(packed([ID("2"), ID("9")]))], [1, 0]);
    });

    test("a scope that is null or undefined is history, as none is", () => {
      for (const scope of [null, undefined]) {
        // SAFETY: the type says what JavaScript may pass; null is what it may not, and is taken as none.
        const walk = new binding.ReachWalk(WIDE, packed([ID("c")]), scope as never);

        assert.deepEqual([walk.tips(packed([ID("c")])), walk.step(400)], [true, "done"]);
      }
    });

    test("close frees the walk, and mark throws the binding's closed after it", () => {
      const walk = done([]);

      walk.close();
      assert.deepEqual(thrownBy(() => walk.mark(packed([]))), { code: code("closed"), blame: "host", isLimit: false, message: "this ReachWalk was closed" });
    });

    test("mark called while a call on the same walk runs, from a setter on Object.prototype as an Error is made, throws the binding's busy", () => {
      const walk = done([["100644", "t", ID("2")]]);
      const inner: (Thrown | "nothing thrown")[] = [];
      let calling = false;
      let outer: Thrown | "nothing thrown" = "nothing thrown";

      try {
        Object.defineProperty(Object.prototype, "blame", {
          configurable: true,
          set(this: Error, value: string) {
            if (!calling) {
              calling = true;
              inner.push(thrownBy(() => walk.mark(stored([[ID("2"), "blob"]]))));
              calling = false;
            }

            Object.defineProperty(this, "blame", { value, writable: true, enumerable: true, configurable: true });
          },
        });

        outer = thrownBy(() => walk.mark(stored([[ID("2"), "tree"]])));
      } finally {
        Reflect.deleteProperty(Object.prototype, "blame");
      }

      assert.equal(outer === "nothing thrown" ? outer : outer.code, "walk.unfollowed");
      assert.deepEqual(inner.map((t) => (t === "nothing thrown" ? t : t.code)), [code("busy")]);
      assert.deepEqual([...walk.mark(stored([[ID("2"), "blob"]]))], [1]);
    });

    test("mark reads its bytes as the engine holds them, whatever their length says, and refuses bytes over a SharedArrayBuffer", () => {
      const walk = done([["100644", "f", ID("1")]]);
      const saying = Object.defineProperty(stored([[ID("1"), "blob"], [ID("9"), "blob"]]), "length", { value: 41 });
      const shared = new Uint8Array(new SharedArrayBuffer(41));

      assert.deepEqual([...walk.mark(saying)], [1, 0]);
      assert.deepEqual(thrownBy(() => walk.mark(shared)), { code: code("shared_buffer"), blame: "host", isLimit: false, message: "bytes over a SharedArrayBuffer, which another thread may write, are not read" });
    });
  });
