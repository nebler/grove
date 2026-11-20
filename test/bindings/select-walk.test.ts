// SelectWalk and PlanWalk against real git, through each built binding (binding.ts): a clone's and
// an incremental fetch's selection driven over a repository git made, as the store's driver drives
// it, sending what `git rev-list --objects` lists; a plan's entries and counts; every error with
// its code, whose fault it is and whether it is a limit, written out; a selection that is busy,
// closed, taken by its plan, or dead after a trap.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SelectWalk as SelectWalkType } from "../../crates/format-napi/index.js";
import { bindings } from "./binding.js";

const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

/** A repository of 12 commits on main, each changing one of three files and keeping a shared directory, a branch merged in, and two annotated tags, one of the other. */
class Repo {
  readonly dir = mkdtempSync(join(tmpdir(), "grove-select-"));

  constructor() {
    this.git("init", "-q", "-b", "main");
    writeFileSync(join(this.dir, "same.txt"), "same\n");

    for (let i = 0; i < 12; i++) {
      writeFileSync(join(this.dir, `f${i % 3}.txt`), `${i}\n`);
      this.git("add", ".");
      this.git("commit", "-q", "-m", `main ${i}`, "--date", `${1700000000 + i} +0000`);
    }

    this.git("checkout", "-q", "-b", "side", "main~6");
    writeFileSync(join(this.dir, "side.txt"), "side\n");
    this.git("add", ".");
    this.git("commit", "-q", "-m", "side");
    this.git("checkout", "-q", "main");
    this.git("merge", "-q", "--no-ff", "-m", "merge side", "side");
    this.git("tag", "-a", "v1", "-m", "v1", "main~2");
    this.git("tag", "-a", "v1-of-v1", "-m", "v1 again", "v1");
  }

  git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, env: { ...env, GIT_COMMITTER_DATE: "1700000100 +0000" }, maxBuffer: 1 << 28 }).toString();
  }

  id(rev: string): string {
    return this.git("rev-parse", rev).trim();
  }

  /** What `git rev-list --objects` lists of `args`, sorted. */
  listed(...args: string[]): string[] {
    return this.git("rev-list", "--objects", ...args).trim().split("\n").map((l) => l.slice(0, 40)).toSorted();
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

  remove() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const packed = (ids: string[]) => Buffer.from(ids.join(""), "latin1");

const unpacked = (ids: Uint8Array) => Buffer.from(ids).toString("latin1").match(/.{40}/g) ?? [];

const ID = (c: string) => c.repeat(40);

/** A type's letter as answers carry it. */
const letter = (kind: string) => (kind === "commit" ? "c" : kind === "tree" ? "r" : kind === "tag" ? "t" : "b");

/** A body's record: its id, its type's letter, its length in 8 bytes, little-endian, and the body. */
function body(id: string, kind: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(8);

  length.writeBigUInt64LE(BigInt(data.length));

  return Buffer.concat([Buffer.from(`${id}${letter(kind)}`, "latin1"), length, data]);
}

const missing = (id: string) => Buffer.from(`${id}m`, "latin1");

const unread = (id: string, kind: string) => Buffer.from(`${id}u${letter(kind)}`, "latin1");

interface Thrown {
  code: string;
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

    return { code: String(e.code), blame: String(e.blame), isLimit: e.isLimit === true, message: e.message };
  }

  return "nothing thrown";
}

for (const { name, api: binding, code, index } of bindings) {
  const WIDE = { maxBytes: binding.MAX_SIZE };

  describe(`${name}: SelectWalk and PlanWalk`, () => {
    let repo: Repo;
    let objects: Map<string, { kind: string; data: Buffer }>;

    before(() => {
      repo = new Repo();
      objects = repo.objects();
    });

    after(() => repo?.remove());

    /** The parents a commit's body names. */
    const parents = (id: string) => [...(objects.get(id)?.data.toString("latin1") ?? "").matchAll(/^parent ([0-9a-f]{40})$/gm)].map((m) => m[1] ?? "");

    /** `ids` and their ancestors, breadth first, each once, as the parents index gives them. */
    function ancestors(ids: string[]): string[] {
      const seen = new Set<string>();

      for (const queue = [...ids]; queue.length; ) {
        const id = queue.shift() ?? "";

        if (seen.has(id)) continue;

        seen.add(id);
        queue.push(...parents(id).toSorted());
      }

      return [...seen];
    }

    /** One answer of a lookup of `kinds` (bodies) for `id`, the rest there and not read; missing where it is none of `only`. */
    function answerOf(id: string, kinds: string[], only?: string): Buffer {
      const o = objects.get(id);

      if (o === undefined || (only !== undefined && o.kind !== only)) return missing(id);

      return kinds.includes(o.kind) ? body(id, o.kind, o.data) : unread(id, o.kind);
    }

    /** Drives `walk` to its end as the store's driver does, two ids a page; the asks it made, by name. */
    function driven(walk: SelectWalkType, maxIds = 400): string[] {
      const asks: string[] = [];

      for (let ask = walk.step(maxIds); ask !== "done"; ask = walk.step(maxIds)) {
        assert.notEqual(ask, "wait", "every id handed out was answered");
        asks.push(ask);

        const ids = unpacked(walk.ids());

        if (ask === "expand" || ask === "tagRefs") {
          const rows = ask === "expand" ? ancestors(ids) : repo.git("for-each-ref", "--format=%(objectname)", "refs/tags/").trim().split("\n");

          for (let at = 0; at < rows.length; at += 2) walk.page(packed(rows.slice(at, at + 2)), false);

          walk.page(packed([]), true);
          continue;
        }

        const kinds = ask === "trees" ? ["tree", "commit", "tag"] : ["commit", "tag"];
        const only = ask === "commits" ? "commit" : ask === "tags" ? "tag" : undefined;

        walk.answer(Buffer.concat(ids.map((id) => answerOf(id, kinds, only))));
      }

      return asks;
    }

    test("a clone's selection expands its round once and sends what git rev-list --objects lists, its tags with include-tag", () => {
      const walk = new binding.SelectWalk(WIDE, packed([repo.id("main")]), packed([]), true);
      const asks = driven(walk);

      assert.equal(asks[0], "expand");
      assert.deepEqual(unpacked(walk.selected()).toSorted(), repo.listed("main", "refs/tags/v1", "refs/tags/v1-of-v1"));
      assert.deepEqual(unpacked(walk.known()), []);
    });

    test("an incremental fetch sends what the client lacks, as git rev-list --objects lists it, and knows the border's trees", () => {
      const common = repo.id("main~3");
      const walk = new binding.SelectWalk(WIDE, packed([repo.id("main")]), packed([common]), false);

      assert.equal(driven(walk, 2).includes("expand"), false);
      assert.deepEqual(unpacked(walk.selected()).toSorted(), repo.listed("main", `^${common}`));
      // The border: main~3, and the side branch's parent; the client has their trees.
      const border = [common, repo.id("side~1")].flatMap((c) => [repo.id(`${c}^{tree}`), ...repo.git("ls-tree", "-r", "-t", "--format=%(objectname)", c).trim().split("\n")]);

      assert.deepEqual(unpacked(walk.known()), [...new Set(border)].toSorted());
      // Counted without copying them out.
      assert.deepEqual([...walk.counts()], [repo.listed("main", `^${common}`).length, new Set(border).size]);
    });

    test("a plan asks each selected id's base, counts before the first entry, sends a delta after its base in the pack, and one on a base the client has only in a thin pack", () => {
      const common = repo.id("main~3");
      // What is sent, by name: the four commits above the client's, their trees, and three blobs.
      const revs = ["main", "main~1", "main~2", "side", "main^{tree}", "main~1^{tree}", "main~2^{tree}", "side^{tree}", "main:f1.txt", "main:f2.txt", "main:side.txt"];
      const named = new Map(revs.map((r) => [repo.id(r), r]));
      const nameOf = (id: string) => (id === ID("0") ? "-" : (named.get(id) ?? "main~3:same.txt"));
      // f1.txt is stored as a delta of f2.txt, which is sent after it in the selection; side.txt as
      // one of same.txt, which the client has.
      const bases = new Map([[repo.id("main:f1.txt"), repo.id("main:f2.txt")], [repo.id("main:side.txt"), repo.id(`${common}:same.txt`)]]);

      const planned = (thin: boolean) => {
        const walk = new binding.SelectWalk(WIDE, packed([repo.id("main")]), packed([common]), false);

        driven(walk);

        const selected = unpacked(walk.selected());
        const plan = walk.plan(thin);

        assert.equal(plan.step(4096), "bases");
        assert.deepEqual(unpacked(plan.ids()), selected);
        assert.deepEqual(thrownBy(() => plan.objects()), { code: "walk.unfinished", blame: "host", isLimit: false, message: "the walk was asked what it reached before it was done" });
        plan.answer(Buffer.from(selected.map((id) => `${id}${bases.get(id) ?? ID("0")}`).join(""), "latin1"));

        const counts = [plan.objects(), plan.deltas()];
        const entries: string[] = [];

        for (let ask = plan.step(400); ask !== "done"; ask = plan.step(400)) {
          assert.equal(ask, "send");

          for (const e of Buffer.from(plan.entries()).toString("latin1").match(/.{80}/g) ?? []) entries.push(`${nameOf(e.slice(0, 40))} on ${nameOf(e.slice(40))}`);
        }

        plan.close();

        return { counts, entries };
      };

      // The selection's order, but f2.txt moved before f1.txt, its delta.
      const order = (side: string) => [
        "main on -",
        "main~1 on -",
        "side on -",
        "main~2 on -",
        "main^{tree} on -",
        "main~1^{tree} on -",
        "side^{tree} on -",
        "main~2^{tree} on -",
        "main:f2.txt on -",
        "main:f1.txt on main:f2.txt",
        side,
      ];

      assert.deepEqual(
        [planned(false), planned(true)],
        [
          { counts: [11, 1], entries: order("main:side.txt on -") },
          { counts: [11, 2], entries: order("main:side.txt on main~3:same.txt") },
        ],
      );
    });

    test("a plan of a selection takes it: the selection is closed, and one not done is refused and kept", () => {
      const walk = new binding.SelectWalk(WIDE, packed([repo.id("main")]), packed([repo.id("main~1")]), false);

      assert.deepEqual(thrownBy(() => walk.plan(false)), { code: "walk.unfinished", blame: "host", isLimit: false, message: "the walk was asked what it reached before it was done" });
      driven(walk);
      walk.plan(false).close();

      const closed = { code: code("closed"), blame: "host", isLimit: false, message: "this SelectWalk was closed, or a plan was made of it" };
      const calls = [() => walk.step(1), () => walk.ids(), () => walk.answer(missing(ID("a"))), () => walk.page(packed([]), true), () => walk.selected(), () => walk.known(), () => walk.work(), () => walk.plan(false), () => walk.close()];

      assert.deepEqual(calls.map(thrownBy), calls.map(() => closed));
    });

    test("a want that is not stored and that the client does not have is walk.absent, the input's, and breaks the selection", () => {
      const walk = new binding.SelectWalk(WIDE, packed([ID("a")]), packed([repo.id("main")]), false);

      assert.equal(walk.step(400), "look");
      walk.answer(Buffer.concat(unpacked(walk.ids()).map((id) => answerOf(id, ["commit", "tag"]))));
      assert.deepEqual(thrownBy(() => driven(walk)), { code: "walk.absent", blame: "input", isLimit: false, message: `${ID("a")} is to be sent and is not stored` });
      assert.deepEqual(thrownBy(() => walk.step(400)), { code: "walk.broken", blame: "host", isLimit: false, message: "the walk was driven on after an error" });
    });

    test("ids, answers and bases not packed as index.d.ts says are refused as the binding's, and change nothing", () => {
      const badIds = { code: code("bad_ids"), blame: "host", isLimit: false, message: "ids are 40 lowercase hex digits each, one after another" };
      const badAnswers = { code: code("bad_answers"), blame: "host", isLimit: false, message: "a walk's answers are packed as index.d.ts says" };
      const walk = new binding.SelectWalk(WIDE, packed([repo.id("main")]), packed([repo.id("main~1")]), false);

      assert.deepEqual([thrownBy(() => new binding.SelectWalk(WIDE, Buffer.from(ID("A")), packed([]), false)), thrownBy(() => new binding.SelectWalk(WIDE, packed([]), Buffer.from("ab"), false))], [badIds, badIds]);
      assert.equal(walk.step(400), "look");

      const [first = "", second = ""] = unpacked(walk.ids());

      assert.deepEqual([thrownBy(() => walk.answer(Buffer.concat([missing(first), Buffer.from(`${second}x`)]))), thrownBy(() => walk.answer(Buffer.from(`${first}uz`)))], [badAnswers, badAnswers]);
      // Neither was answered: both are still out.
      walk.answer(Buffer.concat([first, second].map((id) => answerOf(id, ["commit", "tag"]))));
      driven(walk);

      const plan = walk.plan(false);

      assert.equal(plan.step(4096), "bases");

      const ids = unpacked(plan.ids());

      assert.deepEqual(thrownBy(() => plan.answer(Buffer.from(`${ids[0]}${"0".repeat(39)}`))), badAnswers);
      plan.answer(Buffer.from(ids.map((id) => `${id}${ID("0")}`).join("")));
      assert.equal(plan.objects(), ids.length);
    });

    test("a selection past its limit is walk.too_large, a limit's", () => {
      assert.deepEqual(thrownBy(() => new binding.SelectWalk({ maxBytes: 39 }, packed([ID("a"), ID("b")]), packed([]), false)), { code: "walk.too_large", blame: "limit", isLimit: true, message: "the walk would hold over 39 bytes" });
    });

    test("a call made while a call on the same selection runs, from a setter on Object.prototype as an Error is made, throws the binding's busy", () => {
      const walk = new binding.SelectWalk(WIDE, packed([repo.id("main")]), packed([repo.id("main~1")]), false);
      const inner: (Thrown | "nothing thrown")[] = [];
      let calling = false;

      try {
        Object.defineProperty(Object.prototype, "blame", {
          configurable: true,
          set(this: Error, value: string) {
            if (!calling) {
              calling = true;
              inner.push(thrownBy(() => walk.step(1)), thrownBy(() => walk.close()), thrownBy(() => walk.plan(false)));
              calling = false;
            }

            Object.defineProperty(this, "blame", { value, writable: true, enumerable: true, configurable: true });
          },
        });
        thrownBy(() => walk.answer(missing(ID("e"))));
      } finally {
        Reflect.deleteProperty(Object.prototype, "blame");
      }

      assert.deepEqual(new Set(inner.map((t) => (t === "nothing thrown" ? t : t.code))), new Set([code("busy")]));
    });

    test("a plan is made by its selection alone: no class of the binding is an argument, and nothing JavaScript passes makes a plan's class", () => {
      // In a child, since taking another class's object for a selection could abort the process.
      const script = `
        const api = await import(${JSON.stringify(index.href)});
        const limits = { maxBytes: 1 << 20 };
        const none = new Uint8Array(0);
        const done = new api.SelectWalk(limits, none, none, false);

        done.step(1);

        const plan = done.plan(false);
        const closed = new api.CheckWalk(limits);

        closed.close();

        const given = [new api.ReachWalk(limits, none), new api.CheckWalk(limits), closed, plan, new api.SelectWalk(limits, none, none, false), {}, undefined];
        const made = given.map((g) => { try { new plan.constructor(g, false); return "made"; } catch (e) { return [e.code, e.message]; } });

        console.log(JSON.stringify({ exported: Object.keys(api).filter((k) => k.startsWith("Plan")), made }));
      `;

      const out = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }));

      // napi's words for a class with no constructor, which the WebAssembly binding's loader throws alike.
      const refused = [null, "Class contains no `constructor`, can not new it!"];

      assert.deepEqual(out, { exported: [], made: Array.from({ length: 7 }, () => refused) });
    });

    const trapping = new URL("../../crates/format-wasm/pkg-trapping/", import.meta.url);
    const trapSkip = name === "napi" ? "the addon has no export that panics" : existsSync(new URL("grove_format_wasm_bg.wasm", trapping)) ? false : "the trapping build is absent: run scripts/build-wasm.sh --trapping";

    test("once its instance trapped, every call of a selection and of a plan throws wasm.dead", { skip: trapSkip }, async () => {
      const glue = await import(`${new URL("grove_format_wasm.js", trapping).href}?${Math.random()}`);
      const { bind } = await import("../../crates/format-wasm/instance.js");
      const { api, fresh } = bind(glue, readFileSync(new URL("grove_format_wasm_bg.wasm", trapping)));
      const walk = new api.SelectWalk(WIDE, packed([]), packed([]), false);
      const done = new api.SelectWalk(WIDE, packed([]), packed([]), false);

      assert.equal(done.step(1), "done");

      const plan = done.plan(false);

      assert.throws(() => fresh(() => glue.trap()), { code: "wasm.trap" });

      const dead = { code: "wasm.dead", blame: "host", isLimit: false, message: "this was made by a WebAssembly instance that trapped, which was thrown away" };
      const calls = [() => walk.step(1), () => walk.ids(), () => walk.selected(), () => walk.work(), () => walk.close(), () => plan.step(1), () => plan.objects(), () => plan.close()];

      assert.deepEqual(calls.map(thrownBy), calls.map(() => dead));
    });
  });
}
