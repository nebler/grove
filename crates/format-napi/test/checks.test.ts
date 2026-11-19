// The addon's object and special-file checks on a handful of the cases in
// packages/store/test/check-cases.ts, each with git's verdict (`git fsck --strict`, as
// fsck.test.ts and names.test.ts ask it) written beside what the addon throws. Skipped, saying
// so, until scripts/build-addon.sh has built the addon.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import type { Kind } from "../index.js";

const built = existsSync(new URL("../grove-format.node", import.meta.url));
const addon = built ? await import("../index.js") : undefined;
const skip = built ? false : "the addon is not built: run scripts/build-addon.sh";

const raw = (s: string) => Buffer.from(s, "latin1");
const pkt = (s: string) => Buffer.concat([Buffer.from((Buffer.byteLength(s, "latin1") + 4).toString(16).padStart(4, "0")), raw(s)]);
const blobId = (data: Buffer) => createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

// The objects the cases name, as fsck-oracle.ts makes them: a blob "x\n", a tree holding it as
// `a`, a commit of that tree.
const blob = blobId(raw("x\n"));
const tree = (entries: [string, string, string][]) => Buffer.concat(entries.flatMap(([mode, name, id]) => [raw(`${mode} ${name}\0`), Buffer.from(id, "hex")]));
const baseTree = createHash("sha1").update(Buffer.concat([raw("tree 29\0"), tree([["100644", "a", blob]])])).digest("hex");
const who = "t <t@t> 0 +0000";
const commit = (head: string) => raw(`${head}\n\nm\n`);
const aCommit = commit(`tree ${baseTree}\nauthor ${who}\ncommitter ${who}`);
const aCommitId = createHash("sha1").update(raw(`commit ${aCommit.length}\0`)).update(aCommit).digest("hex");

/** What a check throws: its code and message, or null when it passes. */
function verdict(check: () => void): { code: unknown; message: string } | null {
  try {
    check();

    return null;
  } catch (e) {
    if (!(e instanceof Error)) throw e;

    return { code: "code" in e ? e.code : undefined, message: e.message };
  }
}

describe("the addon's object checks", { skip }, () => {
  // [case, kind, object, git's verdict, what the addon throws]
  const cases: [string, Kind, Buffer, "accepts" | "refuses", { code: string; message: string } | null][] = [
    ["a commit", "commit", aCommit, "accepts", null],
    ["no author", "commit", commit(`tree ${baseTree}\ncommitter ${who}`), "refuses", { code: "fsck.missing_author", message: "missing author line" }],
    ["a zero-padded date", "commit", commit(`tree ${baseTree}\nauthor t <t@t> 01 +0000\ncommitter ${who}`), "refuses", { code: "fsck.zero_padded_date", message: "zero-padded date" }],
    ["a tag without a tagger", "tag", raw(`object ${aCommitId}\ntype commit\ntag v1\n\nt\n`), "accepts", null],
    ["entries out of order", "tree", tree([["100644", "b", blob], ["100644", "a", blob]]), "refuses", { code: "fsck.not_sorted", message: "entries not sorted" }],
    ["an entry named .GIT", "tree", tree([["40000", ".GIT", baseTree]]), "refuses", { code: "fsck.dot_git", message: "an entry named .git" }],
    // grove is stricter: git only notes a mode it does not write, and reads it as 100644.
    ["mode 100645", "tree", tree([["100645", "a", blob]]), "accepts", { code: "fsck.bad_mode", message: "bad mode" }],
    ["a blob of anything", "blob", raw("\0\xff"), "accepts", null],
  ];

  for (const [what, kind, data, git, want] of cases) {
    test(`${what}: git ${git}`, () => {
      assert.deepEqual(verdict(() => addon?.checkObject(kind, data)), want);
    });
  }
});

describe("the addon's special files and names", { skip }, () => {
  test("names each .gitmodules and .gitattributes a tree holds, in any spelling git reads as one, and no link", () => {
    const listed = tree([["100644", ".GITMODULES", blob], ["100644", ".gitattributes", "2".repeat(40)], ["120000", ".gitmodules", "3".repeat(40)], ["100644", "gitmod~1", "4".repeat(40)]]);

    assert.deepEqual(addon?.specialFiles(listed), [
      { id: blob, kind: "gitmodules" },
      { id: "2".repeat(40), kind: "gitattributes" },
      { id: "4".repeat(40), kind: "gitmodules" },
    ]);
  });

  // [case, file, content, git's verdict, what the addon throws]
  const cases: [string, "gitmodules" | "gitattributes", string, "accepts" | "refuses", { code: string; message: string } | null][] = [
    ["a submodule", "gitmodules", '[submodule "lib"]\n\tpath = lib\n\turl = https://example.com/lib.git\n\tupdate = rebase\n', "accepts", null],
    ["a name with ..", "gitmodules", '[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n', "refuses", { code: "fsck.submodule_name", message: "disallowed submodule name" }],
    ["a url that is an option", "gitmodules", '[submodule "x"]\n\turl = --upload-pack=touch /tmp/pwned\n', "refuses", { code: "fsck.submodule_url", message: "disallowed submodule url" }],
    ["an update command", "gitmodules", '[submodule "x"]\n\tupdate = !rm -rf /\n', "refuses", { code: "fsck.submodule_update", message: "disallowed submodule update setting" }],
    ["a line of 2,048 bytes", "gitattributes", `*.c text\n${"a".repeat(2048)}\n`, "refuses", { code: "fsck.gitattributes_long_line", message: ".gitattributes has too long lines to parse" }],
  ];

  for (const [what, kind, content, git, want] of cases) {
    test(`.${kind}: ${what}: git ${git}`, () => {
      assert.deepEqual(verdict(() => addon?.checkSpecial(kind, Buffer.from(content))), want);
    });
  }

  test("reads .git as git does on NTFS and HFS+: .GIT, git~1 and .g‌it (a joiner inside) are .git, .gitx is not", () => {
    const names = [".git", ".GIT", "git~1", ".g‌it", ".gitx", "a.git"];

    assert.deepEqual(names.map((n) => addon?.isDotGit(Buffer.from(n, "utf8"))), [true, true, true, true, false, false]);
  });

  test("an unknown kind and an unknown special file are refused with the addon's codes", () => {
    // SAFETY: the types say what JavaScript may pass; these pass what they may not.
    assert.deepEqual(verdict(() => addon?.checkObject("blobx" as Kind, Buffer.alloc(0))), { code: "napi.bad_kind", message: "an object's type is blob, tree, commit or tag" });
    // SAFETY: as above.
    assert.deepEqual(verdict(() => addon?.checkSpecial("gitconfig" as "gitmodules", Buffer.alloc(0))), { code: "napi.bad_special", message: "a special file is gitmodules or gitattributes" });
  });
});

/** A special file as specialFiles gives it. */
interface Special {
  id: string;
  kind: "gitmodules" | "gitattributes";
}

/** An Error's fields as answerOf reads them, each "absent" if the Error lacks it. */
interface Thrown {
  code: string;
  causeCode: string;
  blame: string;
  isLimit: string;
  message: string;
}

/** A value the addon makes, or sets as a property of one: what a request's reading hands back. */
type Made = string | number | boolean | null | Uint8Array | Made[] | { [key: string]: Made };

/** What a call gave: the special files, a request read, nothing, or what it threw. */
type Answer = Special[] | Made | "nothing thrown" | Thrown;

/** What a call gave while a setter could move its bytes, and whether one ran. */
interface Moved {
  answer: Answer;
  moved: boolean;
}

describe("a buffer moved away by JavaScript the addon runs", { skip }, () => {
  // Every name the addon sets a property of on the way out (a special file's, a request's, an
  // Error's, and what napi_create_error sets with a code), and the indices of an array it fills.
  const requestNames = ["commands", "capabilities", "end", "spent", "old", "new", "text", "name", "lines", "bytes", "command", "peel", "symrefs", "unborn", "wants", "haves", "done", "ofsDelta", "thinPack", "includeTag", "framing", "packet"];
  const names = ["id", "kind", "code", "causeCode", "blame", "isLimit", ...requestNames, ...Array.from({ length: 8 }, (_, i) => String(i))];

  /** What `call` gives: the special files, nothing (a check that passed), or the Error it threw, every field the addon sets on one (its own, not a setter's on Object.prototype). */
  function answerOf(call: () => Answer | void): Answer {
    try {
      return call() ?? "nothing thrown";
    } catch (e) {
      if (!(e instanceof Error)) throw e;

      return {
        code: Object.hasOwn(e, "code") && "code" in e ? String(e.code) : "absent",
        causeCode: Object.hasOwn(e, "causeCode") && "causeCode" in e ? String(e.causeCode) : "absent",
        blame: Object.hasOwn(e, "blame") && "blame" in e ? String(e.blame) : "absent",
        isLimit: Object.hasOwn(e, "isLimit") && "isLimit" in e ? String(e.isLimit) : "absent",
        message: e.message,
      };
    }
  }

  /**
   * What `call` gives of a fresh copy of `bytes`, and whether a setter ran, while Object.prototype
   * has a setter for each of `names` that, the first time any runs, transfers the copy's
   * ArrayBuffer and fills the memory it moved to with zeros (V8 moves a buffer of the same length
   * without copying it: a slice the addon still held would read the zeros); then defines the
   * property, as setting it would have. Object.prototype is restored whatever happens.
   */
  function moving(bytes: Uint8Array, call: (b: Uint8Array) => Answer | void): Moved {
    const copy = new Uint8Array(bytes);
    let moved = false;

    try {
      for (const name of names) {
        Object.defineProperty(Object.prototype, name, {
          configurable: true,
          set(this: Special | Special[] | Error | Made[] | { [key: string]: Made }, value: Made | Special) {
            if (!moved && copy.buffer instanceof ArrayBuffer) {
              moved = true;
              new Uint8Array(copy.buffer.transfer()).fill(0);
            }

            Object.defineProperty(this, name, { value, writable: true, enumerable: true, configurable: true });
          },
        });
      }

      const answer = answerOf(() => call(copy));

      return { answer, moved };
    } finally {
      for (const name of names) Reflect.deleteProperty(Object.prototype, name);
    }
  }

  test("changes no answer and no error of specialFiles, the checks, giveBase, the requests' readings, the advertisement or the pkt-lines: each reads the bytes before it makes a JavaScript value", () => {
    if (!addon) return;

    const { PackIngest } = addon;

    const several = tree([
      ["100644", ".GITMODULES", blob],
      ["100644", ".gitattributes", "2".repeat(40)],
      ["100644", "a", "5".repeat(40)],
      ["100644", "gitmod~1", "4".repeat(40)],
      ["100644", "b", "6".repeat(40)],
      ["100644", ".gitmodules", "7".repeat(40)],
      ["40000", "c", "8".repeat(40)],
      ["100644", ".gitattributes", "9".repeat(40)],
    ]);

    const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
    const bound = { lines: 1000, bytes: 1 << 20 };
    const id = "a".repeat(40);
    const push = Buffer.concat([pkt(`shallow ${id}\n`), pkt(`${"0".repeat(40)} ${id} refs/heads/\xff\0report-status\n`), Buffer.from("0000")]);
    const fetch = Buffer.concat([pkt("command=fetch\n"), Buffer.from("0001"), pkt(`want ${id}\n`), pkt(`have ${id}\n`), pkt("done\n"), Buffer.from("0000")]);
    const lsRefs = Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("0001"), pkt("peel\n"), Buffer.from("0000")]);
    const v1 = Buffer.concat([pkt(`want ${id} side-band-64k\n`), Buffer.from("0000"), pkt("done\n")]);

    const calls: [string, Uint8Array, (b: Uint8Array) => Answer | void][] = [
      ["specialFiles", several, (b) => addon.specialFiles(b)],
      ["checkObject, a tree out of order", tree([["100644", "b", blob], ["100644", "a", blob]]), (b) => addon.checkObject("tree", b)],
      ["checkObject, a commit without an author", commit(`tree ${baseTree}\ncommitter ${who}`), (b) => addon.checkObject("commit", b)],
      ["checkSpecial", Buffer.from('[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n'), (b) => addon.checkSpecial("gitmodules", b)],
      ["giveBase, unasked", Buffer.from("hello"), (b) => new PackIngest(limits, Buffer.alloc(0)).giveBase("blob", b)],
      // What the requests' readings hand back is made after the body's borrow ends; and the
      // errors of those that hand back bytes alone (validRefName makes no value that runs any).
      ["readPush", push, (b) => addon.readPush(bound, b)],
      ["readFetchV2, a fetch", fetch, (b) => addon.readFetchV2(bound, b)],
      ["readFetchV2, an ls-refs", lsRefs, (b) => addon.readFetchV2(bound, b)],
      ["readFetchV1", v1, (b) => addon.readFetchV1(bound, b)],
      ["readFetchV1, refused", Buffer.concat([pkt("bogus\n"), Buffer.from("0000")]), (b) => addon.readFetchV1(bound, b)],
      ["refsWanted, of a fetch", fetch, (b) => addon.refsWanted(bound, b, Buffer.from("HEAD\0"))],
      ["advertisement, refs not packed", Buffer.from("refs/heads/main\0"), (b) => addon.advertisement("git-upload-pack", false, Buffer.from(`${"0".repeat(40)}refs/heads/main`), b)],
      ["pkt, too long", Buffer.alloc(65_517), (b) => addon.pkt(b)],
      ["sideband, no room", Buffer.from("x"), (b) => addon.sideband(1, b, 5)],
    ];

    const plain = calls.map(([what, bytes, call]) => [what, answerOf(() => call(new Uint8Array(bytes)))]);

    const withSetters = calls.map(([what, bytes, call]) => {
      const { answer, moved } = moving(bytes, call);

      assert.ok(moved, `no setter ran in ${what}`);

      return [what, answer];
    });

    assert.deepEqual(withSetters, plain);
    assert.deepEqual(plain[0], [
      "specialFiles",
      [
        { id: blob, kind: "gitmodules" },
        { id: "2".repeat(40), kind: "gitattributes" },
        { id: "4".repeat(40), kind: "gitmodules" },
        { id: "7".repeat(40), kind: "gitmodules" },
        { id: "9".repeat(40), kind: "gitattributes" },
      ],
    ]);
  });
});

/** What a child Node printed and how it ended. */
interface Ended {
  printed: string;
  status: number | null;
  signal: string | null;
}

describe("a setter on Object.prototype for `code` that throws", { skip }, () => {
  /**
   * What a child Node prints and how it ends, after it calls `call` (JavaScript calling `addon`) with
   * such a setter: "the setter's error" if that is what the call throws. A child, so that an abort
   * is a failed test and not the end of the run. Also whether it printed a Rust panic.
   */
  function withThrowingCode(call: string): [Ended, boolean] {
    const script = `
      const addon = await import(${JSON.stringify(new URL("../index.js", import.meta.url).href)});
      const thrown = new Error("from the setter");

      Object.defineProperty(Object.prototype, "code", { configurable: true, set() { throw thrown; } });

      try {
        ${call};
        console.log("nothing thrown");
      } catch (e) {
        console.log(e === thrown ? "the setter's error" : "another error");
      } finally {
        delete Object.prototype.code;
      }
    `;

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });

    return [{ printed: child.stdout.trim(), status: child.status, signal: child.signal }, child.stderr.includes("panicked")];
  }

  test("makes an error the addon makes throw the setter's error, and Node lives on; one napi's glue makes aborts a debug build only", () => {
    const failing = `addon.checkObject("tree", Buffer.from(${JSON.stringify(tree([["100644", "b", blob], ["100644", "a", blob]]).toString("latin1"))}, "latin1"))`;
    // A debug build panics as it makes the Error (napi-rs's debug_assert), and catches it; a release build has no such assert.
    const [addonMade, debug] = withThrowingCode(failing);
    // A kind that is not a string: napi's glue refuses it, and makes the Error, before the addon runs.
    const [glueMade] = withThrowingCode("addon.checkObject(7, Buffer.alloc(1))");
    const lives: Ended = { printed: "the setter's error", status: 0, signal: null };

    assert.deepEqual([addonMade, glueMade], [lives, debug ? { printed: "", status: null, signal: "SIGABRT" } : lives]);
  });
});

describe("bytes over a SharedArrayBuffer", { skip }, () => {
  test("are refused at every export that takes bytes, each of a call's bytes, with napi.shared_buffer blamed on the host; the same bytes in an ArrayBuffer, or a Buffer, are read", () => {
    if (!addon) return;

    const { PackIngest } = addon;
    const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
    const bound = { lines: 1000, bytes: 1 << 20 };

    const calls: [string, (b: Uint8Array) => void][] = [
      ["hashObject", (b) => void addon.hashObject("blob", b)],
      ["checkObject", (b) => addon.checkObject("blob", b)],
      ["specialFiles", (b) => void addon.specialFiles(b)],
      ["checkSpecial", (b) => addon.checkSpecial("gitattributes", b)],
      ["isDotGit", (b) => void addon.isDotGit(b)],
      ["new PackIngest", (b) => new PackIngest(limits, b).close()],
      ["giveBase", (b) => new PackIngest(limits, Buffer.alloc(0)).giveBase("blob", b)],
      ["readPush", (b) => void addon.readPush(bound, b)],
      ["readFetchV2", (b) => void addon.readFetchV2(bound, b)],
      ["refsWanted, its request", (b) => void addon.refsWanted(bound, b, Buffer.alloc(0))],
      ["refsWanted, its names", (b) => void addon.refsWanted(bound, Buffer.from("0000"), b)],
      ["readFetchV1", (b) => void addon.readFetchV1(bound, b)],
      ["validRefName", (b) => void addon.validRefName(b, false)],
      ["advertisement, its HEAD", (b) => void addon.advertisement("git-upload-pack", false, b, Buffer.alloc(0))],
      ["advertisement, its refs", (b) => void addon.advertisement("git-upload-pack", false, Buffer.from(`${"0".repeat(40)}refs/heads/main`), b)],
      ["pkt", (b) => void addon.pkt(b)],
      ["sideband", (b) => void addon.sideband(1, b, 1000)],
    ];

    const outcome = (call: () => void): string => {
      try {
        call();

        return "read";
      } catch (e) {
        if (!(e instanceof Error)) throw e;

        // giveBase on a reader that asked for nothing, a request the bytes do not make, HEAD
        // packed wrong: the core's or the addon's own refusal, past the bytes.
        if ("code" in e && e.code !== "napi.shared_buffer") return "read";

        return `${"code" in e ? String(e.code) : "no code"}, blamed on ${"blame" in e ? String(e.blame) : "nobody"}, ${"isLimit" in e && e.isLimit === false ? "not " : ""}a limit`;
      }
    };

    const shared = new Uint8Array(new SharedArrayBuffer(1));

    assert.deepEqual(
      calls.map(([what, call]) => [what, outcome(() => call(shared)), outcome(() => call(new Uint8Array(1))), outcome(() => call(Buffer.from([1])))]),
      calls.map(([what]) => [what, "napi.shared_buffer, blamed on host, not a limit", "read", "read"]),
    );
  });
});
