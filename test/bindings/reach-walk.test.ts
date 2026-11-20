// ReachWalk against real git, through each built binding (binding.ts): the walk driven over a
// repository git made, as a fetch's driver drives it, reaching what `git rev-list --all` lists and
// nothing else; every error with its code, whose fault it is and whether it is a limit, written
// out; a walk that is busy, closed, or dead after a trap; what the loader reads of its arguments.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { ReachWalk as ReachWalkType } from "../../crates/format-napi/index.js";
import { bindings } from "./binding.js";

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
 * A repository of a file and 30 commits on main, a branch merged into it and one that is not, a lightweight
 * tag of a tree, an annotated tag, a tag of that tag at a commit no branch has, and a commit no ref
 * reaches.
 */
class Repo {
  readonly dir = mkdtempSync(join(tmpdir(), "grove-walk-"));

  constructor() {
    this.git("init", "-q", "-b", "main");
    writeFileSync(join(this.dir, "f.txt"), "x\n");
    this.git("add", "f.txt");

    for (let i = 0; i < 30; i++) this.commit(`main ${i}`);

    this.git("checkout", "-q", "-b", "side", "main~20");

    for (let i = 0; i < 5; i++) this.commit(`side ${i}`);

    this.git("checkout", "-q", "main");
    this.git("merge", "-q", "--no-ff", "-m", "merge side", "side");
    this.git("checkout", "-q", "-b", "alone", "main~3");
    this.commit("alone");
    this.git("checkout", "-q", "--detach", "main");
    this.commit("only a tag has me");
    this.git("tag", "-a", "inner", "-m", "inner");
    this.git("tag", "-a", "outer", "-m", "outer", "inner");
    this.git("tag", "-d", "inner");
    this.commit("no ref has me");
    this.git("checkout", "-q", "main");
    this.git("tag", "a-tree", "main^{tree}");
    this.git("tag", "-a", "v1", "-m", "v1", "main~10");
  }

  git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, env, maxBuffer: 1 << 28 }).toString();
  }

  commit(message: string) {
    this.git("commit", "-q", "--allow-empty", "-m", message);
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

/** The ids a step handed out. */
const unpacked = (ids: Uint8Array) => Buffer.from(ids).toString("latin1").match(/.{40}/g) ?? [];

const missing = (id: string) => Buffer.from(`${id}m`, "latin1");

const spent = (id: string) => Buffer.from(`${id}s`, "latin1");

/** A body's answer: its id, `c` or `t`, its length in 8 bytes, little-endian, and the body. */
function body(id: string, what: "c" | "t", data: Uint8Array): Buffer {
  const length = Buffer.alloc(8);

  length.writeBigUInt64LE(BigInt(data.length));

  return Buffer.concat([Buffer.from(`${id}${what}`, "latin1"), length, data]);
}

/** A walk, and the first ids it handed out. */
interface Asking {
  walk: ReachWalkType;
  ids: string[];
}

/** What a binding throws: the core's code or its own, its cause's code if any, whose fault it is, whether it is a limit, and the message. */
interface Thrown {
  code: string;
  causeCode?: string;
  blame: string;
  isLimit: boolean;
  message: string;
}

/** What `fn` throws, read off the Error the binding makes; "nothing thrown" if it returns. */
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

/** The ids a step handed out, or what else it said. */
function asked(ask: Uint8Array | "wait" | "done"): string[] | "wait" | "done" {
  return ask instanceof Uint8Array ? unpacked(ask) : ask;
}

const ID = (c: string) => c.repeat(40);

/** A commit's body naming `parents`. */
const commitBody = (...parents: string[]) => Buffer.from(`tree ${ID("0")}\n${parents.map((p) => `parent ${p}\n`).join("")}author t <t@t> 1 +0000\ncommitter t <t@t> 1 +0000\n\nm\n`);

for (const { name, api: binding, code } of bindings) {
  const WIDE = { maxBytes: binding.MAX_SIZE };

  /** A walk for `targets`, its tips taken, and the first ids it hands out. */
  function asking(targets: string[], tips: string[], limits = WIDE): Asking {
    const walk = new binding.ReachWalk(limits, packed(targets));

    walk.tips(packed(tips));

    const ids = asked(walk.step(400));

    return { walk, ids: Array.isArray(ids) ? ids : [] };
  }

  describe(`${name}: ReachWalk`, () => {
    let repo: Repo;

    before(() => {
      repo = new Repo();
    });

    after(() => repo?.remove());

    /** Drives a walk for `targets` over the repository as a fetch's driver does, `maxIds` at a time, each step's answers in one call; what it reached of them. */
    function walked(targets: string[], maxIds = 400): string[] {
      const objects = repo.objects();
      const walk = new binding.ReachWalk(WIDE, packed(targets));

      walk.tips(packed(repo.tips()));

      for (let ask = asked(walk.step(maxIds)); ask !== "done"; ask = asked(walk.step(maxIds))) {
        assert.notEqual(ask, "wait", "every id handed out was answered");

        const answers = (ask === "wait" ? [] : ask).map((id) => {
          const o = objects.get(id);

          if (o?.kind === "commit") return body(id, "c", o.data);

          return o?.kind === "tag" ? body(id, "t", o.data) : missing(id);
        });

        walk.answer(Buffer.concat(answers));
      }

      const flags = walk.reached(packed(targets));

      walk.close();

      return targets.filter((_, k) => flags[k] === 1).toSorted();
    }

    test("reaches every commit git rev-list --all lists and no other, whatever it is handed out at a time", () => {
      const listed = repo.git("rev-list", "--all").trim().split("\n").toSorted();
      const commits = repo.git("cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)").trim().split("\n").flatMap((l) => (l.endsWith(" commit") ? [l.slice(0, 40)] : []));
      const targets = [...commits, ID("1"), ID("2")];

      // The commit no ref reaches is among those stored, and git lists the tag's commit.
      assert.equal(commits.length, listed.length + 1);
      assert.deepEqual(walked(targets), listed);
      assert.deepEqual(walked(targets, 1), listed);
      assert.deepEqual(walked(targets, 7), listed);
    });

    test("reaches a ref's own object, a tag's, and what a tag of a tag points at, but nothing inside a tree", () => {
      const tree = repo.git("rev-parse", "a-tree").trim();
      const file = repo.git("rev-parse", "main:f.txt").trim();
      // outer's object line names inner, which no ref names.
      const inner = repo.git("cat-file", "-p", "outer").split("\n")[0]?.slice("object ".length) ?? "";
      const tagged = repo.git("rev-parse", "outer^{commit}").trim();

      assert.equal(repo.git("cat-file", "-t", inner).trim(), "tag");
      assert.deepEqual(walked([tree, file, inner, tagged]), [inner, tagged, tree].toSorted());
    });

    test("with no targets it reads no ref: tips say so of an empty page, and the walk is done", () => {
      const walk = new binding.ReachWalk(WIDE, packed([]));

      assert.deepEqual([walk.tips(packed([])), walk.step(400), [...walk.reached(packed([ID("a")]))], walk.work()], [true, "done", [0], 0]);
    });

    test("waits for the last answer of a level before the next, and a spent budget ends the walk where it is", () => {
      const { walk, ids } = asking([ID("c")], [ID("a"), ID("b")]);

      assert.deepEqual(ids, [ID("a"), ID("b")]);
      walk.answer(body(ID("a"), "c", commitBody(ID("d"))));
      assert.equal(walk.step(400), "wait");
      walk.answer(spent(ID("b")));
      assert.equal(walk.step(400), "done");
      assert.deepEqual([...walk.reached(packed([ID("c"), ID("d")]))], [0, 1]);
    });

    test("counts its work: an id taken from the refs, an answer taken, and each name it read", () => {
      const { walk } = asking([ID("c")], [ID("a")]);

      walk.answer(body(ID("a"), "c", commitBody(ID("b"), ID("c"))));

      // One tip, one answer, two parents.
      assert.deepEqual([walk.step(400), walk.work()], ["done", 4]);
    });

    test("every error has the core's code or the binding's, its cause's code, whose fault it is, and whether it is a limit", () => {
      const broken = () => {
        const { walk } = asking([ID("c")], [ID("a")]);

        thrownBy(() => walk.answer(missing(ID("e"))));

        return walk;
      };

      const cases: [string, () => void, Thrown][] = [
        ["targets past the limit", () => void new binding.ReachWalk({ maxBytes: 39 }, packed([ID("a"), ID("b")])), { code: "walk.too_large", blame: "limit", isLimit: true, message: "the walk would hold over 39 bytes" }],
        ["targets past the limit, by their length, though they are not hex", () => void new binding.ReachWalk({ maxBytes: 0 }, Buffer.from("z".repeat(40))), { code: "walk.too_large", blame: "limit", isLimit: true, message: "the walk would hold over 0 bytes" }],
        ["refs past the limit", () => new binding.ReachWalk({ maxBytes: 4096 }, packed([ID("e")])).tips(packed(Array.from({ length: 1000 }, (_, i) => i.toString(16).padStart(40, "0")))), { code: "walk.too_large", blame: "limit", isLimit: true, message: "the walk would hold over 4096 bytes" }],
        ["a tag without its object and type lines", () => asking([ID("c")], [ID("a")]).walk.answer(body(ID("a"), "t", Buffer.from("tag v\n\nm\n"))), { code: "walk.bad_tag", blame: "input", isLimit: false, message: `tag ${ID("a")}: no object and type lines` }],
        ["a commit whose parent is not hex", () => asking([ID("c")], [ID("a")]).walk.answer(body(ID("a"), "c", Buffer.from(`tree ${ID("0")}\nparent ${"z".repeat(40)}\n\n`))), { code: "walk.bad_commit", causeCode: "object.bad_commit", blame: "input", isLimit: false, message: `commit ${ID("a")}: commit with a bad tree or parent line at 46` }],
        ["an answer for an id not handed out", () => asking([ID("c")], [ID("a")]).walk.answer(missing(ID("e"))), { code: "walk.unasked", blame: "host", isLimit: false, message: `an answer for ${ID("e")}, which the walk did not ask for` }],
        ["refs after the walk started", () => asking([ID("c")], [ID("a")]).walk.tips(packed([ID("b")])), { code: "walk.late_tips", blame: "host", isLimit: false, message: "refs handed in after the walk started" }],
        ["what it reached, before it is done", () => asking([ID("c")], [ID("a")]).walk.reached(packed([ID("c")])), { code: "walk.unfinished", blame: "host", isLimit: false, message: "the walk was asked what it reached before it was done" }],
        ["a step after an error", () => broken().step(400), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" }],
        // An argument that is no size is refused as that, before the walk is asked, broken or not.
        ["a step of no size, after an error", () => broken().step(-1), { code: code("bad_number"), blame: "host", isLimit: false, message: "maxIds must be a whole number from 0 to 2^53 - 1 that its field holds" }],
        ["what it reached, after an error", () => broken().reached(packed([ID("c")])), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" }],
        ["refs after an error", () => broken().tips(packed([])), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" }],
        ["an answer after an error", () => broken().answer(missing(ID("a"))), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" }],
        ["an empty batch of answers, after an error", () => broken().answer(packed([])), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" }],
        ["no ids asked of, after an error", () => broken().reached(packed([])), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" }],
        ["answers not packed so, after an error", () => broken().answer(Buffer.from(`${ID("a")}x`)), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" }],
        ["refs not packed so, after an error", () => broken().tips(Buffer.from("x")), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" }],
        ["ids not packed so asked of, after an error", () => broken().reached(Buffer.from("x")), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" }],
        ["no ids asked of, before it is done", () => asking([ID("c")], [ID("a")]).walk.reached(packed([])), { code: "walk.unfinished", blame: "host", isLimit: false, message: "the walk was asked what it reached before it was done" }],
        ["targets that are no whole number of ids", () => void new binding.ReachWalk(WIDE, Buffer.from(`${ID("a")}b`)), { code: code("bad_ids"), blame: "host", isLimit: false, message: "ids are 40 lowercase hex digits each, one after another" }],
        ["a ref's id in uppercase", () => new binding.ReachWalk(WIDE, packed([])).tips(packed([ID("A")])), { code: code("bad_ids"), blame: "host", isLimit: false, message: "ids are 40 lowercase hex digits each, one after another" }],
        ["an id asked of that is not hex", () => new binding.ReachWalk(WIDE, packed([])).reached(packed([ID("x")])), { code: code("bad_ids"), blame: "host", isLimit: false, message: "ids are 40 lowercase hex digits each, one after another" }],
        ["an answer of another kind", () => asking([ID("c")], [ID("a")]).walk.answer(Buffer.from(`${ID("a")}x`)), { code: code("bad_answers"), blame: "host", isLimit: false, message: "a walk's answers are packed as index.d.ts says" }],
        ["a body shorter than its length", () => asking([ID("c")], [ID("a")]).walk.answer(body(ID("a"), "c", commitBody()).subarray(0, 60)), { code: code("bad_answers"), blame: "host", isLimit: false, message: "a walk's answers are packed as index.d.ts says" }],
        ["a limit that is negative", () => void new binding.ReachWalk({ maxBytes: -1 }, packed([])), { code: code("bad_number"), blame: "host", isLimit: false, message: "maxBytes must be a whole number from 0 to 2^53 - 1 that its field holds" }],
        ["a limit past MAX_SIZE", () => void new binding.ReachWalk({ maxBytes: binding.MAX_SIZE + 1 }, packed([])), { code: code("bad_number"), blame: "host", isLimit: false, message: "maxBytes must be a whole number from 0 to 2^53 - 1 that its field holds" }],
        ["a step of NaN ids", () => asking([ID("c")], [ID("a")]).walk.step(Number.NaN), { code: code("bad_number"), blame: "host", isLimit: false, message: "maxIds must be a whole number from 0 to 2^53 - 1 that its field holds" }],
      ];

      assert.deepEqual(
        cases.map(([what, call]) => [what, thrownBy(call)]),
        cases.map(([what, , want]) => [what, want]),
      );
    });

    test("after an error its work still says what was done: one tip, and the answer refused uncounted", () => {
      const { walk } = asking([ID("c")], [ID("a")]);

      thrownBy(() => walk.answer(missing(ID("e"))));
      assert.equal(walk.work(), 1);
    });

    test("what it reached asked before it is done, and ids or refs not packed so, leave the walk as it was: it goes on, and answers as one never asked", () => {
      const { walk, ids } = asking([ID("c")], [ID("a")]);
      const later = new binding.ReachWalk(WIDE, packed([ID("c")]));

      assert.deepEqual(ids, [ID("a")]);

      const codes = [() => walk.reached(packed([ID("c")])), () => walk.reached(Buffer.from("x")), () => later.tips(Buffer.from("x"))].map((call) => {
        const thrown = thrownBy(call);

        return thrown === "nothing thrown" ? thrown : thrown.code;
      });

      assert.deepEqual(codes, ["walk.unfinished", code("bad_ids"), code("bad_ids")]);
      walk.answer(body(ID("a"), "c", commitBody(ID("c"))));
      assert.equal(walk.step(400), "done");
      assert.deepEqual([[...walk.reached(packed([ID("c"), ID("e")]))], walk.work()], [[1, 0], 3]);
      assert.deepEqual([later.tips(packed([ID("c")])), later.step(400), [...later.reached(packed([ID("c")]))]], [true, "done", [1]]);
    });

    test("a batch the core refuses has given the answers before the bad one and counted their work, and the walk is broken for good", () => {
      const named = body(ID("a"), "c", commitBody(ID("d"), ID("e")));
      const limited = new binding.ReachWalk({ maxBytes: 4096 }, packed([ID("c")]));

      limited.tips(packed([ID("a"), ID("b")]));
      limited.step(400);

      const many = body(ID("b"), "c", commitBody(...Array.from({ length: 1000 }, (_, i) => (i + 1).toString(16).padStart(40, "0"))));

      const batches: [string, ReachWalkType, Buffer][] = [
        ["an id not handed out", asking([ID("c")], [ID("a"), ID("b")]).walk, Buffer.concat([named, missing(ID("f"))])],
        ["an id twice", asking([ID("c")], [ID("a"), ID("b")]).walk, Buffer.concat([named, missing(ID("a"))])],
        ["a body that cannot be read", asking([ID("c")], [ID("a"), ID("b")]).walk, Buffer.concat([named, body(ID("b"), "t", Buffer.from("tag v\n\nm\n"))])],
        ["the limit", limited, Buffer.concat([named, many])],
      ];

      const after = batches.map(([what, walk, answers]) => {
        const thrown = thrownBy(() => walk.answer(answers));

        return [what, thrown === "nothing thrown" ? thrown : thrown.code, walk.work(), thrownBy(() => walk.answer(packed([])))];
      });

      const broken = { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" };

      // Two tips, a's answer and its two parents: 5; and b's answer where it was taken, a body
      // the walk then could not read or hold, but not an answer it would not take.
      assert.deepEqual(after, [
        ["an id not handed out", "walk.unasked", 5, broken],
        ["an id twice", "walk.unasked", 5, broken],
        ["a body that cannot be read", "walk.bad_tag", 6, broken],
        ["the limit", "walk.too_large", 6, broken],
      ]);
    });

    test("a batch not packed as index.d.ts says gives no answer: the ids in it are still out, and answer after", () => {
      const { walk, ids } = asking([ID("c")], [ID("a"), ID("b")]);

      assert.deepEqual(ids, [ID("a"), ID("b")]);
      assert.equal(thrownBy(() => walk.answer(Buffer.concat([missing(ID("a")), Buffer.from(ID("b"))]))) !== "nothing thrown", true);
      walk.answer(Buffer.concat([missing(ID("a")), missing(ID("b"))]));
      assert.equal(walk.step(400), "done");
    });

    test("close frees the walk, and every later call, close too, throws the binding's closed", () => {
      const { walk } = asking([ID("c")], [ID("a")]);

      walk.close();

      const closed = { code: code("closed"), blame: "host", isLimit: false, message: "this ReachWalk was closed" };
      const calls = [() => walk.tips(packed([])), () => walk.step(1), () => walk.answer(missing(ID("a"))), () => walk.reached(packed([])), () => walk.mark(packed([])), () => walk.work(), () => walk.close()];

      assert.deepEqual(calls.map(thrownBy), calls.map(() => closed));
    });

    test("a call made while a call on the same walk runs, from a setter on Object.prototype as an Error is made, throws the binding's busy, and the outer call's error is its own", () => {
      const { walk } = asking([ID("c")], [ID("a")]);
      const inner: (Thrown | "nothing thrown")[] = [];
      let calling = false;
      const names = ["code", "causeCode", "blame", "isLimit"];

      const everyMethod = [() => walk.tips(packed([])), () => walk.step(1), () => walk.answer(missing(ID("a"))), () => walk.reached(packed([])), () => walk.mark(packed([])), () => walk.work(), () => walk.close()];

      let outer: Thrown | "nothing thrown" = "nothing thrown";

      try {
        for (const key of names) {
          Object.defineProperty(Object.prototype, key, {
            configurable: true,
            set(this: Error, value: string | boolean) {
              if (!calling) {
                calling = true;
                inner.push(...everyMethod.map(thrownBy));
                calling = false;
              }

              Object.defineProperty(this, key, { value, writable: true, enumerable: true, configurable: true });
            },
          });
        }

        outer = thrownBy(() => walk.answer(missing(ID("e"))));
      } finally {
        for (const key of names) Reflect.deleteProperty(Object.prototype, key);
      }

      assert.deepEqual(outer, { code: "walk.unasked", blame: "host", isLimit: false, message: `an answer for ${ID("e")}, which the walk did not ask for` });
      assert.ok(inner.length > 0, "no setter ran");
      assert.deepEqual(new Set(inner.map((t) => (t === "nothing thrown" ? t : t.code))), new Set([code("busy")]));
      // No call made while it was busy closed it: it is broken by the outer call's error, as any walk is.
      assert.deepEqual(thrownBy(() => walk.step(1)), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" });
    });

    test("reads its limits before it takes the targets: a getter that transfers their buffer leaves no targets", () => {
      const bytes = new Uint8Array(packed([ID("c")]));

      const limits = {
        get maxBytes() {
          bytes.buffer.transfer(0);

          return 1 << 20;
        },
      };

      const walk = new binding.ReachWalk(limits, bytes);

      assert.deepEqual([walk.tips(packed([])), walk.step(400)], [true, "done"]);
    });

    test("a limit's getter that throws makes its error the constructor's, and the binding goes on", () => {
      const own = new Error("a getter's own");

      const limits = {
        get maxBytes(): number {
          throw own;
        },
      };

      assert.throws(() => new binding.ReachWalk(limits, packed([])), (e) => e === own);
      assert.deepEqual(walked([ID("1")]), []);
    });

    test("bytes are read as the engine holds them, whatever their length says, and bytes over a SharedArrayBuffer are refused", () => {
      const target = repo.git("rev-parse", "main~5").trim();
      const saying = Object.defineProperty(packed([target]), "length", { value: 0 });
      const walk = new binding.ReachWalk(WIDE, saying);

      walk.tips(Object.defineProperty(packed(repo.tips()), "length", { value: 1 }));

      const shared = new Uint8Array(new SharedArrayBuffer(40));
      const fault = { code: code("shared_buffer"), blame: "host", isLimit: false, message: "bytes over a SharedArrayBuffer, which another thread may write, are not read" };

      assert.equal(walk.step(400) instanceof Uint8Array, true);
      assert.deepEqual(
        [thrownBy(() => new binding.ReachWalk(WIDE, shared)), thrownBy(() => walk.answer(shared)), thrownBy(() => walk.reached(shared)), thrownBy(() => new binding.ReachWalk(WIDE, packed([])).tips(shared))],
        [fault, fault, fault, fault],
      );
    });

    test("a size is taken up to the binding's MAX_SIZE, and a step's ids too", () => {
      const walk = new binding.ReachWalk({ maxBytes: binding.MAX_SIZE }, packed([ID("c")]));

      walk.tips(packed([ID("a")]));

      assert.deepEqual(asked(walk.step(binding.MAX_SIZE)), [ID("a")]);
      assert.deepEqual(thrownBy(() => walk.step(binding.MAX_SIZE + 1)), { code: code("bad_number"), blame: "host", isLimit: false, message: "maxIds must be a whole number from 0 to 2^53 - 1 that its field holds" });

      // 2^32, past a 32-bit usize: the addon takes it, the WebAssembly binding refuses it as it
      // refuses every size past its MAX_SIZE.
      const past: (Thrown | "nothing thrown")[] =
        name === "napi" ? ["nothing thrown", "nothing thrown"] : ["maxBytes", "maxIds"].map((field) => ({ code: code("bad_number"), blame: "host", isLimit: false, message: `${field} must be a whole number from 0 to 2^53 - 1 that its field holds` }));

      const other = new binding.ReachWalk(WIDE, packed([ID("c")]));

      other.tips(packed([ID("a")]));
      assert.deepEqual([thrownBy(() => new binding.ReachWalk({ maxBytes: 2 ** 32 }, packed([ID("c")]))), thrownBy(() => other.step(2 ** 32))], past);
    });

    const trapping = new URL("../../crates/format-wasm/pkg-trapping/", import.meta.url);
    const trapSkip = name === "napi" ? "the addon has no export that panics" : existsSync(new URL("grove_format_wasm_bg.wasm", trapping)) ? false : "the trapping build is absent: run scripts/build-wasm.sh --trapping";

    test("once its instance trapped, every call throws wasm.dead, whatever it is given", { skip: trapSkip }, async () => {
      const glue = await import(`${new URL("grove_format_wasm.js", trapping).href}?${Math.random()}`);
      const { bind } = await import("../../crates/format-wasm/instance.js");
      const { api, fresh } = bind(glue, readFileSync(new URL("grove_format_wasm_bg.wasm", trapping)));
      const walk = new api.ReachWalk(WIDE, packed([ID("c")]));

      walk.tips(packed([ID("a")]));
      assert.throws(() => fresh(() => glue.trap()), { code: "wasm.trap" });

      const dead = { code: "wasm.dead", blame: "host", isLimit: false, message: "this was made by a WebAssembly instance that trapped, which was thrown away" };
      // SAFETY: the type says what JavaScript may pass; the last passes what it may not, which a dead walk does not look at.
      const calls = [() => walk.tips(packed([])), () => walk.step(1), () => walk.answer(missing(ID("a"))), () => walk.reached(packed([])), () => walk.mark(packed([])), () => walk.work(), () => walk.close(), () => walk.answer(5 as never)];

      assert.deepEqual(calls.map(thrownBy), calls.map(() => dead));
      // The fresh instance walks: with no targets, done at once.
      const anew = new api.ReachWalk(WIDE, packed([]));

      assert.deepEqual([anew.tips(packed([])), anew.step(400), [...anew.reached(packed([]))]], [true, "done", []]);
    });
  });
}
