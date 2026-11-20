// CheckWalk against real git, through each built binding (binding.ts): the check driven over the
// objects of repositories git made, as a push's driver drives it, refusing exactly the refs whose
// history `git fsck --strict` finds broken, in the words a pusher is told; every error with its
// code, whose fault it is and whether it is a limit, written out; the three answers a special
// file's check can give the store, which two calls keep apart; a check that is busy, closed, broken
// or dead after a trap; its limit; what the loader reads of its arguments.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { CheckWalk as CheckWalkType } from "../../crates/format-napi/index.js";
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

/** A repository git made, whose objects the check is answered from. */
class Repo {
  readonly dir = mkdtempSync(join(tmpdir(), "grove-check-"));

  constructor() {
    this.git("init", "-q", "-b", "main");
  }

  git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, env, maxBuffer: 1 << 28 }).toString();
  }

  /** Writes `bytes` as an object of `kind` as they are, which git's own commands would refuse to make. */
  literally(kind: string, bytes: Buffer): string {
    return execFileSync("git", ["hash-object", "-w", "--literally", "-t", kind, "--stdin"], { cwd: this.dir, env, input: bytes }).toString().trim();
  }

  file(path: string, text: string) {
    writeFileSync(join(this.dir, path), text);
    this.git("add", path);
  }

  commit(message: string): string {
    this.git("commit", "-q", "--allow-empty", "-m", message);

    return this.git("rev-parse", "HEAD").trim();
  }

  /** Every object, by id: its type and body. */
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

  /** Whether `git fsck --strict` finds the repository whole: every object there, of its type, and well formed. */
  fsckWhole(): boolean {
    return spawnSync("git", ["fsck", "--strict", "--no-dangling"], { cwd: this.dir, env }).status === 0;
  }

  remove() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Ids as a check takes them: 40 hex digits each, one after another. */
const packed = (ids: string[]) => Buffer.from(ids.join(""), "latin1");

/** The ids a step handed out. */
const unpacked = (ids: Uint8Array) => Buffer.from(ids).toString("latin1").match(/.{40}/g) ?? [];

const missing = (id: string) => Buffer.from(`${id}m`, "latin1");

const blobThere = (id: string) => Buffer.from(`${id}b`, "latin1");

const whole = (id: string, kind: "c" | "r" | "t" | "b") => Buffer.from(`${id}w${kind}`, "latin1");

/** A body's answer: its id, `c`, `r` or `t`, its length in 8 bytes, little-endian, and the body. */
function body(id: string, what: "c" | "r" | "t", data: Uint8Array): Buffer {
  const length = Buffer.alloc(8);

  length.writeBigUInt64LE(BigInt(data.length));

  return Buffer.concat([Buffer.from(`${id}${what}`, "latin1"), length, data]);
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

const ID = (c: string) => c.repeat(40);

const WHO = "t <t@t> 1 +0000";

/** A commit's body of `tree` and `parents`. */
const commitBody = (tree: string, ...parents: string[]) => Buffer.from(`tree ${tree}\n${parents.map((p) => `parent ${p}\n`).join("")}author ${WHO}\ncommitter ${WHO}\n\nm\n`);

/** A tree's body of `entries`, in the order given. */
const treeBody = (...entries: [string, string, string][]) => Buffer.concat(entries.map(([mode, name, id]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")])));

/** What a step asked, or what else it said. */
function asked(ask: Uint8Array | "wait" | "special" | "settled"): string[] | "wait" | "special" | "settled" {
  return ask instanceof Uint8Array ? unpacked(ask) : ask;
}

for (const { name, api: binding, code } of bindings) {
  const WIDE = { maxBytes: binding.MAX_SIZE };

  /**
   * Drives `check` to the verdict of the root it was handed, every object of `objects` in
   * quarantine (`out`, those out of it) and answered at once, the special files from their bytes;
   * the refusal's text, or what the root took out of quarantine.
   */
  function settle(check: CheckWalkType, objects: Map<string, { kind: string; data: Buffer }>, out = new Set<string>()): { refused: string } | { checked: string[] } {
    for (let ask = asked(check.step(400)); ask !== "settled"; ask = asked(check.step(400))) {
      assert.notEqual(ask, "wait", "every id handed out was answered");

      if (ask === "special") {
        const files = Buffer.from(check.specials()).toString("latin1").match(/.{41}/g) ?? [];

        for (const f of files) check.judge(Buffer.from(f.slice(0, 40), "latin1"), f[40] === "m" ? "gitmodules" : "gitattributes", objects.get(f.slice(0, 40))?.data ?? Buffer.alloc(0));

        continue;
      }

      const answers = (ask === "wait" ? [] : ask).map((id) => {
        const o = objects.get(id);
        const letter = o?.kind === "commit" ? "c" : o?.kind === "tree" ? "r" : o?.kind === "tag" ? "t" : "b";

        if (!o) return missing(id);

        if (out.has(id)) return whole(id, letter);

        return letter === "b" ? blobThere(id) : body(id, letter, o.data);
      });

      check.answer(Buffer.concat(answers));
    }

    const refused = check.refusal();

    return refused === null ? { checked: unpacked(check.checked()) } : { refused };
  }

  /** The verdict on `root` of a new check, as `settle` drives it. */
  function verdictOn(repo: Repo, root: string, mustBe: "commit" | undefined = "commit"): { refused: string } | { checked: string[] } {
    const check = new binding.CheckWalk(WIDE);

    check.root(packed([root]), mustBe);

    try {
      return settle(check, repo.objects());
    } finally {
      check.close();
    }
  }

  describe(`${name}: CheckWalk`, () => {
    let repo: Repo;
    let good: string;
    let blobs: string;
    // A repository of main's history and one branch, `broken`, of one thing git's fsck --strict
    // refuses, written past git's own checks, for each such thing: fsck reads every object a
    // repository holds, so each is a repository of its own.
    const broken = new Map<string, Repo>();

    /** main: a history of two commits, a good .gitmodules and .gitattributes, an executable and an annotated tag. */
    const history = (r: Repo) => {
      r.file("a.txt", "a\n");
      r.commit("one");
      writeFileSync(join(r.dir, ".gitmodules"), '[submodule "lib"]\n\tpath = lib\n\turl = https://example.com/lib\n');
      writeFileSync(join(r.dir, ".gitattributes"), "*.c text\n");
      r.git("add", ".gitmodules", ".gitattributes");
      r.file("run.sh", "#!/bin/sh\n");
      r.git("update-index", "--chmod=+x", "run.sh");
      r.git("commit", "-q", "-m", "two");
      r.git("tag", "-a", "v1", "-m", "v1");

      return r.git("rev-parse", "HEAD").trim();
    };

    before(() => {
      repo = new Repo();
      good = history(repo);
      blobs = repo.git("rev-parse", "HEAD:a.txt").trim();

      const breaks: [string, (r: Repo, tip: string, blob: string) => string][] = [
        ["dot-git", (r, tip, blob) => r.literally("commit", commitBody(r.literally("tree", treeBody(["100644", ".git", blob])), tip))],
        ["bad-url", (r, tip) => r.literally("commit", commitBody(r.literally("tree", treeBody(["100644", ".gitmodules", r.literally("blob", Buffer.from('[submodule "lib"]\n\tpath = lib\n\turl = -x\n'))])), tip))],
        ["blob-as-dir", (r, tip, blob) => r.literally("commit", commitBody(r.literally("tree", treeBody(["40000", "d", blob])), tip))],
        ["unsorted", (r, tip, blob) => r.literally("commit", commitBody(r.literally("tree", treeBody(["100644", "b", blob], ["100644", "a", blob])), tip))],
        ["no-author", (r, tip) => r.literally("commit", Buffer.from(`tree ${r.git("rev-parse", "HEAD^{tree}").trim()}\nparent ${tip}\ncommitter ${WHO}\n\nm\n`))],
        [
          "missing-blob",
          (r, tip) => {
            const gone = r.literally("blob", Buffer.from("not here for long\n"));
            const commit = r.literally("commit", commitBody(r.literally("tree", treeBody(["100644", "f", gone])), tip));

            unlinkSync(join(r.dir, ".git", "objects", gone.slice(0, 2), gone.slice(2)));

            return commit;
          },
        ],
      ];

      for (const [what, make] of breaks) {
        const r = new Repo();
        const tip = history(r);

        r.git("update-ref", "refs/heads/broken", make(r, tip, r.git("rev-parse", "HEAD:a.txt").trim()));
        broken.set(what, r);
      }
    });

    after(() => {
      repo?.remove();

      for (const r of broken.values()) r.remove();
    });

    test("refuses exactly the branches whose history git fsck --strict finds broken, each in its words", () => {
      const said = (r: Repo, ref: string) => {
        const v = verdictOn(r, r.git("rev-parse", ref).trim());

        return [r.fsckWhole(), "refused" in v ? v.refused.replace(/[0-9a-f]{40}/g, "<id>") : "ok"];
      };

      assert.deepEqual(
        [["main", ...said(repo, "main")], ...[...broken].map(([what, r]) => [what, ...said(r, "broken")])],
        [
          ["main", true, "ok"],
          ["dot-git", false, "tree <id>: an entry named .git"],
          ["bad-url", false, "blob <id>: disallowed submodule url"],
          ["blob-as-dir", false, "<id> is a blob, not a tree"],
          ["unsorted", false, "tree <id>: entries not sorted"],
          ["no-author", false, "commit <id>: missing author line"],
          ["missing-blob", false, "missing blob <id>"],
        ],
      );
    });

    test("a whole root takes out of quarantine every object git rev-list --objects lists of it, each once", () => {
      const v = verdictOn(repo, good);
      const listed = repo.git("rev-list", "--objects", good).trim().split("\n").map((l) => l.slice(0, 40));

      assert.ok("checked" in v);
      assert.deepEqual(v.checked.toSorted(), listed.toSorted());
      assert.equal(new Set(v.checked).size, v.checked.length);
    });

    test("roots share one graph: a later root lists none of what an earlier took out, and a tag's root may be any type", () => {
      const objects = repo.objects();
      const check = new binding.CheckWalk(WIDE);
      const tag = repo.git("rev-parse", "v1").trim();

      check.root(packed([repo.git("rev-parse", "main~1").trim()]), "commit");

      const first = settle(check, objects);

      check.root(packed([tag]));

      const second = settle(check, objects);

      assert.ok("checked" in first && "checked" in second);
      assert.deepEqual(new Set([...first.checked].filter((id) => second.checked.includes(id))), new Set());
      assert.deepEqual([...check.reached(packed([tag, good, ID("1")]))], [1, 1, 0]);
      check.close();
    });

    test("stops at an object out of quarantine and reads nothing below it", () => {
      const objects = repo.objects();
      const check = new binding.CheckWalk(WIDE);
      const parent = repo.git("rev-parse", "main~1").trim();

      objects.delete(blobs);
      check.root(packed([good]), "commit");

      // a.txt's blob is gone, but the parent and the tree that names it are out of quarantine.
      const v = settle(check, objects, new Set([parent, repo.git("rev-parse", "main~1^{tree}").trim(), repo.git("rev-parse", "HEAD^{tree}").trim()]));

      assert.deepEqual(v, { checked: [good] });
      check.close();
    });

    test("a special file's answer says what the store keeps: kept says nothing, judge says no problem or the problem", () => {
      const at = () => {
        const check = new binding.CheckWalk(WIDE);
        const blob = ID("b");
        const tree = treeBody(["100644", ".gitmodules", blob]);

        check.root(packed([ID("a")]));
        check.step(400);
        check.answer(body(ID("a"), "r", tree));
        check.step(400);
        check.answer(blobThere(blob));
        assert.equal(check.step(400), "special");
        assert.equal(Buffer.from(check.specials()).toString("latin1"), `${blob}m`);

        return check;
      };

      const id = packed([ID("b")]);

      const answers = [
        at().kept(id, "gitmodules"),
        at().kept(id, "gitmodules", Buffer.from("disallowed submodule url: -x")),
        at().judge(id, "gitmodules", Buffer.from('[submodule "lib"]\n\tpath = lib\n\turl = https://example.com/lib\n')),
        at().judge(id, "gitmodules", Buffer.from('[submodule "lib"]\n\tpath = lib\n\turl = -x\n')),
        at().judge(id, "gitmodules", Buffer.alloc((1 << 20) + 1, 0x20)),
      ];

      assert.deepEqual(answers, [undefined, undefined, null, "disallowed submodule url", ".gitmodules over 1 MiB"]);

      // A kept problem refuses with its text as kept.
      const kept = at();

      kept.kept(id, "gitmodules", Buffer.from("disallowed submodule url: -x"));
      assert.deepEqual([kept.step(400), kept.refusal()], ["settled", `blob ${ID("b")}: disallowed submodule url: -x`]);
    });

    test("counts its work: a root, an id handed out, an answer and each name read, and its settling", () => {
      const check = new binding.CheckWalk(WIDE);

      check.root(packed([ID("a")]), "commit");
      check.step(400);
      check.answer(missing(ID("a")));
      assert.deepEqual([check.step(400), check.refusal(), check.work()], ["settled", `missing commit ${ID("a")}`, 4]);
    });

    test("every error has the core's code or the binding's, its cause's code, whose fault it is, and whether it is a limit", () => {
      const stepped = (limits = WIDE) => {
        const check = new binding.CheckWalk(limits);

        check.root(packed([ID("a")]));
        check.step(400);

        return check;
      };

      const broken = () => {
        const check = stepped();

        thrownBy(() => check.answer(missing(ID("e"))));

        return check;
      };

      const isBroken = { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" };

      // Ids that are not hashes: the commit A names an empty tree and A itself as its parent.
      const cycle = () => {
        const check = new binding.CheckWalk(WIDE);

        check.root(packed([ID("a")]));
        check.step(400);
        check.answer(body(ID("a"), "c", commitBody(ID("1"), ID("a"))));
        check.step(400);
        check.answer(body(ID("1"), "r", treeBody()));

        return check.step(400);
      };

      const cases: [string, () => void, Thrown][] = [
        ["a tree whose names are past the limit", () => stepped({ maxBytes: 4096 }).answer(body(ID("a"), "r", treeBody(...Array.from({ length: 1000 }, (_, i): [string, string, string] => ["100644", `f${String(i).padStart(4, "0")}`, (i + 1).toString(16).padStart(40, "0")])))), { code: "walk.too_large", blame: "limit", isLimit: true, message: "the walk would hold over 4096 bytes" }],
        ["an object below itself", cycle, { code: "walk.cycle", blame: "input", isLimit: false, message: `${ID("a")} is below itself: the graph cannot be judged` }],
        ["an answer for an id not handed out", () => stepped().answer(missing(ID("e"))), { code: "walk.unasked", blame: "host", isLimit: false, message: `an answer for ${ID("e")}, which the walk did not ask for` }],
        ["a root before the last is settled", () => stepped().root(packed([ID("b")])), { code: "walk.root_open", blame: "host", isLimit: false, message: "a root handed in before the last was settled" }],
        ["a step with no root", () => new binding.CheckWalk(WIDE).step(400), { code: "walk.no_root", blame: "host", isLimit: false, message: "the check was stepped with no root to walk" }],
        ["what it checked, before it is settled", () => stepped().checked(), { code: "walk.unsettled", blame: "host", isLimit: false, message: "the check was asked what a root reached before it was settled whole" }],
        ["its refusal, before it is settled", () => stepped().refusal(), { code: "walk.unsettled", blame: "host", isLimit: false, message: "the check was asked what a root reached before it was settled whole" }],
        ["what it reached, before it is settled", () => stepped().reached(packed([ID("a")])), { code: "walk.unsettled", blame: "host", isLimit: false, message: "the check was asked what a root reached before it was settled whole" }],
        ["a special answer not handed out", () => stepped().kept(packed([ID("a")]), "gitmodules"), { code: "walk.unasked", blame: "host", isLimit: false, message: `an answer for ${ID("a")}, which the walk did not ask for` }],
        ["a step after an error", () => broken().step(400), isBroken],
        ["a root after an error", () => broken().root(packed([ID("b")])), isBroken],
        ["an empty batch of answers, after an error", () => broken().answer(packed([])), isBroken],
        ["answers not packed so, after an error", () => broken().answer(Buffer.from("x")), isBroken],
        ["the special files, after an error", () => broken().specials(), isBroken],
        ["a kept verdict, after an error", () => broken().kept(Buffer.from("x"), "gitmodules"), isBroken],
        ["a blob's bytes, after an error", () => broken().judge(Buffer.from("x"), "gitmodules", Buffer.alloc(0)), isBroken],
        ["its refusal, after an error", () => broken().refusal(), isBroken],
        ["what it checked, after an error", () => broken().checked(), isBroken],
        ["ids not packed so asked of, after an error", () => broken().reached(Buffer.from("x")), isBroken],
        ["forgetting, after an error", () => broken().forget(), isBroken],
        ["a root that is no id", () => new binding.CheckWalk(WIDE).root(Buffer.from(`${ID("a")}b`)), { code: code("bad_ids"), blame: "host", isLimit: false, message: "ids are 40 lowercase hex digits each, one after another" }],
        ["a root in uppercase", () => new binding.CheckWalk(WIDE).root(packed([ID("A")])), { code: code("bad_ids"), blame: "host", isLimit: false, message: "ids are 40 lowercase hex digits each, one after another" }],
        // SAFETY: the type says what JavaScript may pass; this passes what it may not.
        ["a root of a type that is none", () => new binding.CheckWalk(WIDE).root(packed([ID("a")]), "branch" as never), { code: code("bad_kind"), blame: "host", isLimit: false, message: "an object's type is blob, tree, commit or tag" }],
        ["an answer of another kind", () => stepped().answer(Buffer.from(`${ID("a")}x`)), { code: code("bad_answers"), blame: "host", isLimit: false, message: "a walk's answers are packed as index.d.ts says" }],
        ["a budget spent, which a check does not take", () => stepped().answer(Buffer.from(`${ID("a")}s`)), { code: code("bad_answers"), blame: "host", isLimit: false, message: "a walk's answers are packed as index.d.ts says" }],
        // SAFETY: the type says what JavaScript may pass; this passes what it may not.
        ["a special file of no kind", () => stepped().kept(packed([ID("a")]), "readme" as never), { code: code("bad_special"), blame: "host", isLimit: false, message: "a special file is gitmodules or gitattributes" }],
        ["a limit that is negative", () => new binding.CheckWalk({ maxBytes: -1 }), { code: code("bad_number"), blame: "host", isLimit: false, message: "maxBytes must be a whole number from 0 to 2^53 - 1 that its field holds" }],
        ["a step of NaN ids", () => stepped().step(Number.NaN), { code: code("bad_number"), blame: "host", isLimit: false, message: "maxIds must be a whole number from 0 to 2^53 - 1 that its field holds" }],
      ];

      assert.deepEqual(
        cases.map(([what, call]) => [what, thrownBy(call)]),
        cases.map(([what, , want]) => [what, want]),
      );
    });

    test("an object answered as a blob is a blob: a branch's root answered so is refused for its type", () => {
      const check = new binding.CheckWalk(WIDE);

      check.root(packed([ID("a")]), "commit");
      check.step(400);

      // `b` says a blob in quarantine, unread: there is no other way to answer an object unread.
      check.answer(blobThere(ID("a")));
      assert.deepEqual([check.step(400), check.refusal()], ["settled", `${ID("a")} is a blob, not a commit`]);
    });

    test("a kept verdict's text that is not UTF-8 is the binding's, and changes nothing: the file is still to be answered", () => {
      const check = new binding.CheckWalk(WIDE);
      const blob = ID("b");

      check.root(packed([ID("a")]));
      check.step(400);
      check.answer(body(ID("a"), "r", treeBody(["100644", ".gitmodules", blob])));
      check.step(400);
      check.answer(blobThere(blob));
      check.step(400);
      assert.deepEqual(thrownBy(() => check.kept(packed([blob]), "gitmodules", Buffer.from([0xff]))), { code: code("bad_text"), blame: "host", isLimit: false, message: "a kept verdict's text is UTF-8" });
      check.kept(packed([blob]), "gitmodules");
      assert.deepEqual([check.step(400), check.refusal()], ["settled", null]);
    });

    test("forgets everything it met: what was out needs no answer, and the next root starts from nothing", () => {
      const check = new binding.CheckWalk(WIDE);

      check.root(packed([ID("a")]), "commit");
      check.step(400);
      check.forget();
      assert.equal(thrownBy(() => check.answer(missing(ID("a")))) !== "nothing thrown", true);

      const fresh = new binding.CheckWalk(WIDE);

      fresh.root(packed([ID("a")]), "commit");
      fresh.step(400);
      fresh.forget();
      fresh.root(packed([ID("a")]), "commit");
      assert.deepEqual(asked(fresh.step(400)), [ID("a")]);
    });

    test("holds within its limit: a tree too wide for it is refused as a limit, and one a limit holds is read", () => {
      const tree = treeBody(...Array.from({ length: 300 }, (_, i): [string, string, string] => ["100644", `f${String(i).padStart(3, "0")}`, (i + 1).toString(16).padStart(40, "0")]));

      const read = (maxBytes: number) => {
        const check = new binding.CheckWalk({ maxBytes });

        check.root(packed([ID("a")]));
        check.step(400);

        return thrownBy(() => check.answer(body(ID("a"), "r", tree)));
      };

      assert.deepEqual([read(1 << 20), read(4096)], ["nothing thrown", { code: "walk.too_large", blame: "limit", isLimit: true, message: "the walk would hold over 4096 bytes" }]);
    });

    test("close frees the check, and every later call, close too, throws the binding's closed", () => {
      const check = new binding.CheckWalk(WIDE);

      check.close();

      const closed = { code: code("closed"), blame: "host", isLimit: false, message: "this CheckWalk was closed" };

      const calls = [
        () => check.root(packed([ID("a")])),
        () => check.step(1),
        () => check.answer(missing(ID("a"))),
        () => check.specials(),
        () => check.kept(packed([ID("a")]), "gitmodules"),
        () => check.judge(packed([ID("a")]), "gitmodules", Buffer.alloc(0)),
        () => check.refusal(),
        () => check.checked(),
        () => check.reached(packed([])),
        () => check.forget(),
        () => check.work(),
        () => check.close(),
      ];

      assert.deepEqual(calls.map(thrownBy), calls.map(() => closed));
    });

    test("a call made while a call on the same check runs, from a setter on Object.prototype as an Error is made, throws the binding's busy", () => {
      const check = new binding.CheckWalk(WIDE);

      check.root(packed([ID("a")]));
      check.step(400);

      const inner: (Thrown | "nothing thrown")[] = [];
      let calling = false;
      const names = ["code", "causeCode", "blame", "isLimit"];
      const everyMethod = [() => check.root(packed([ID("a")])), () => check.step(1), () => check.answer(missing(ID("a"))), () => check.specials(), () => check.refusal(), () => check.forget(), () => check.work(), () => check.close()];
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

        outer = thrownBy(() => check.answer(missing(ID("e"))));
      } finally {
        for (const key of names) Reflect.deleteProperty(Object.prototype, key);
      }

      assert.deepEqual(outer, { code: "walk.unasked", blame: "host", isLimit: false, message: `an answer for ${ID("e")}, which the walk did not ask for` });
      assert.ok(inner.length > 0, "no setter ran");
      assert.deepEqual(new Set(inner.map((t) => (t === "nothing thrown" ? t : t.code))), new Set([code("busy")]));
      assert.deepEqual(thrownBy(() => check.step(1)), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" });
    });

    test("bytes are read as the engine holds them, whatever their length says, and bytes over a SharedArrayBuffer are refused", () => {
      const check = new binding.CheckWalk(WIDE);

      check.root(Object.defineProperty(packed([ID("a")]), "length", { value: 0 }));
      assert.deepEqual(asked(check.step(400)), [ID("a")]);
      check.answer(Object.defineProperty(body(ID("a"), "c", commitBody(ID("b"))), "length", { value: 1 }));
      assert.deepEqual(asked(check.step(400)), [ID("b")]);

      const shared = new Uint8Array(new SharedArrayBuffer(40));
      const fault = { code: code("shared_buffer"), blame: "host", isLimit: false, message: "bytes over a SharedArrayBuffer, which another thread may write, are not read" };

      assert.deepEqual(
        [
          thrownBy(() => new binding.CheckWalk(WIDE).root(shared)),
          thrownBy(() => check.answer(shared)),
          thrownBy(() => check.reached(shared)),
          thrownBy(() => check.kept(shared, "gitmodules")),
          thrownBy(() => check.kept(packed([ID("b")]), "gitmodules", shared)),
          thrownBy(() => check.judge(packed([ID("b")]), "gitmodules", shared)),
        ],
        [fault, fault, fault, fault, fault, fault],
      );
    });

    test("a limit's getter that throws makes its error the constructor's", () => {
      const own = new Error("a getter's own");

      const limits = {
        get maxBytes(): number {
          throw own;
        },
      };

      assert.throws(() => new binding.CheckWalk(limits), (e) => e === own);
    });

    const trapping = new URL("../../crates/format-wasm/pkg-trapping/", import.meta.url);
    const trapSkip = name === "napi" ? "the addon has no export that panics" : existsSync(new URL("grove_format_wasm_bg.wasm", trapping)) ? false : "the trapping build is absent: run scripts/build-wasm.sh --trapping";

    test("once its instance trapped, every call throws wasm.dead, whatever it is given", { skip: trapSkip }, async () => {
      const glue = await import(`${new URL("grove_format_wasm.js", trapping).href}?${Math.random()}`);
      const { bind } = await import("../../crates/format-wasm/instance.js");
      const { api, fresh } = bind(glue, readFileSync(new URL("grove_format_wasm_bg.wasm", trapping)));
      const check = new api.CheckWalk(WIDE);

      check.root(packed([ID("a")]));
      assert.throws(() => fresh(() => glue.trap()), { code: "wasm.trap" });

      const dead = { code: "wasm.dead", blame: "host", isLimit: false, message: "this was made by a WebAssembly instance that trapped, which was thrown away" };
      // SAFETY: the type says what JavaScript may pass; the last passes what it may not, which a dead check does not look at.
      const calls = [() => check.root(packed([])), () => check.step(1), () => check.answer(missing(ID("a"))), () => check.specials(), () => check.kept(packed([ID("a")]), "gitmodules"), () => check.judge(packed([ID("a")]), "gitmodules", Buffer.alloc(0)), () => check.refusal(), () => check.checked(), () => check.reached(packed([])), () => check.forget(), () => check.work(), () => check.close(), () => check.answer(5 as never)];

      assert.deepEqual(calls.map(thrownBy), calls.map(() => dead));

      const anew = new api.CheckWalk(WIDE);

      anew.root(packed([ID("a")]));
      assert.deepEqual(asked(anew.step(400)), [ID("a")]);
    });
  });
}
