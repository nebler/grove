// Each binding's object and special-file checks on a handful of the cases in
// packages/store/test/check-cases.ts, each with git's verdict (`git fsck --strict`, as
// fsck.test.ts and names.test.ts ask it) written beside what the binding throws; what JavaScript
// that a call runs can do to it; and bytes over a SharedArrayBuffer. Run for each built binding
// (binding.ts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import type { Kind, PushCommand, Spent } from "../../crates/format-napi/index.js";
import { type Api, bindings } from "./binding.js";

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

/** What a request's reading hands back. */
type Request = ReturnType<Api["readPush"]> | ReturnType<Api["readFetchV2"]> | ReturnType<Api["readFetchV1"]>;

/** A value a binding makes, or sets as a property of one. */
type Made = string | number | boolean | null | Uint8Array | string[] | Special | Special[] | Request | Spent | PushCommand | PushCommand[] | { packet: number } | Error;

/** What a call gave: the special files, a request read, nothing, or what it threw. */
type Answer = Special[] | Made | "nothing thrown" | Thrown;

/** What a call gave while a setter could move its bytes, and whether one ran. */
interface Moved {
  answer: Answer;
  moved: boolean;
}

/** What a child Node printed and how it ended. */
interface Ended {
  printed: string;
  status: number | null;
  signal: string | null;
}

for (const { name, api: binding, code, index } of bindings) {
  describe(`${name}: object checks`, () => {
    // [case, kind, object, git's verdict, what the binding throws]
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
        assert.deepEqual(verdict(() => binding.checkObject(kind, data)), want);
      });
    }
  });

  describe(`${name}: special files and names`, () => {
    test("names each .gitmodules and .gitattributes a tree holds, in any spelling git reads as one, and no link", () => {
      const listed = tree([["100644", ".GITMODULES", blob], ["100644", ".gitattributes", "2".repeat(40)], ["120000", ".gitmodules", "3".repeat(40)], ["100644", "gitmod~1", "4".repeat(40)]]);

      assert.deepEqual(binding.specialFiles(listed), [
        { id: blob, kind: "gitmodules" },
        { id: "2".repeat(40), kind: "gitattributes" },
        { id: "4".repeat(40), kind: "gitmodules" },
      ]);
    });

    // [case, file, content, git's verdict, what the binding throws]
    const cases: [string, "gitmodules" | "gitattributes", string, "accepts" | "refuses", { code: string; message: string } | null][] = [
      ["a submodule", "gitmodules", '[submodule "lib"]\n\tpath = lib\n\turl = https://example.com/lib.git\n\tupdate = rebase\n', "accepts", null],
      ["a name with ..", "gitmodules", '[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n', "refuses", { code: "fsck.submodule_name", message: "disallowed submodule name" }],
      ["a url that is an option", "gitmodules", '[submodule "x"]\n\turl = --upload-pack=touch /tmp/pwned\n', "refuses", { code: "fsck.submodule_url", message: "disallowed submodule url" }],
      ["an update command", "gitmodules", '[submodule "x"]\n\tupdate = !rm -rf /\n', "refuses", { code: "fsck.submodule_update", message: "disallowed submodule update setting" }],
      ["a line of 2,048 bytes", "gitattributes", `*.c text\n${"a".repeat(2048)}\n`, "refuses", { code: "fsck.gitattributes_long_line", message: ".gitattributes has too long lines to parse" }],
    ];

    for (const [what, kind, content, git, want] of cases) {
      test(`.${kind}: ${what}: git ${git}`, () => {
        assert.deepEqual(verdict(() => binding.checkSpecial(kind, Buffer.from(content))), want);
      });
    }

    test("reads .git as git does on NTFS and HFS+: .GIT, git~1 and .g‌it (a joiner inside) are .git, .gitx is not", () => {
      const names = [".git", ".GIT", "git~1", ".g‌it", ".gitx", "a.git"];

      assert.deepEqual(names.map((n) => binding.isDotGit(Buffer.from(n, "utf8"))), [true, true, true, true, false, false]);
    });

    // Zeroed pages are not touched until they are written: the 2 GiB costs no real memory.
    test("a .gitmodules or a .gitattributes too large to read is refused by its length, 1 MiB and a byte, or 2 GiB, never copied", () => {
      const big = new Uint8Array(2 ** 31);
      const modules = { code: "fsck.gitmodules_too_large", message: ".gitmodules over 1 MiB" };

      assert.deepEqual(
        [verdict(() => binding.checkSpecial("gitmodules", new Uint8Array((1 << 20) + 1))), verdict(() => binding.checkSpecial("gitmodules", big)), verdict(() => binding.checkSpecial("gitattributes", big))],
        [modules, modules, { code: "fsck.gitattributes_too_large", message: ".gitattributes too large to parse" }],
      );
    });

    // No limit of the core's bounds these: the addon reads the bytes where they lie, and the
    // WebAssembly binding must copy them into a module whose allocations are under 2 GiB.
    test("bytes of 2 GiB at a check no length bounds are read by the addon; the WebAssembly binding cannot copy them in, and says out of memory, blamed on the host", () => {
      const big = new Uint8Array(2 ** 31);
      const memory = { code: "wasm.out_of_memory", message: "no room in the WebAssembly instance for a copy of 2147483648 bytes" };

      // The addon reads the 2 GiB of zeros, which are not `.git`.
      assert.deepEqual(
        [verdict(() => binding.checkObject("blob", big)), verdict(() => assert.equal(binding.isDotGit(big), false))],
        name === "napi" ? [null, null] : [memory, memory],
      );
    });

    test("an unknown kind and an unknown special file are refused with the binding's codes", () => {
      // SAFETY: the types say what JavaScript may pass; these pass what they may not.
      assert.deepEqual(verdict(() => binding.checkObject("blobx" as Kind, Buffer.alloc(0))), { code: code("bad_kind"), message: "an object's type is blob, tree, commit or tag" });
      // SAFETY: as above.
      assert.deepEqual(verdict(() => binding.checkSpecial("gitconfig" as "gitmodules", Buffer.alloc(0))), { code: code("bad_special"), message: "a special file is gitmodules or gitattributes" });
    });
  });

  describe(`${name}: a buffer moved away by JavaScript the binding runs`, () => {
    // Every name a binding sets a property of on the way out (a special file's, a request's, an
    // Error's, and what napi_create_error sets with a code), and the indices of an array it fills.
    const requestNames = ["commands", "capabilities", "end", "spent", "old", "new", "text", "name", "lines", "bytes", "command", "peel", "symrefs", "unborn", "wants", "haves", "done", "ofsDelta", "thinPack", "includeTag", "framing", "packet"];
    const names = ["id", "kind", "code", "causeCode", "blame", "isLimit", ...requestNames, ...Array.from({ length: 8 }, (_, i) => String(i))];

    /** What `call` gives: the special files, nothing (a check that passed), or the Error it threw, every field the binding sets on one (its own, not a setter's on Object.prototype). */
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
     * without copying it: a slice the addon still held would read the zeros; the WebAssembly
     * binding reads a copy of its own); then defines the property, as setting it would have.
     * Object.prototype is restored whatever happens.
     */
    function moving(bytes: Uint8Array, call: (b: Uint8Array) => Answer | void): Moved {
      const copy = new Uint8Array(bytes);
      let moved = false;

      try {
        for (const name of names) {
          Object.defineProperty(Object.prototype, name, {
            configurable: true,
            set(this: Made, value: Made) {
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
      const { PackIngest } = binding;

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
        ["specialFiles", several, (b) => binding.specialFiles(b)],
        ["checkObject, a tree out of order", tree([["100644", "b", blob], ["100644", "a", blob]]), (b) => binding.checkObject("tree", b)],
        ["checkObject, a commit without an author", commit(`tree ${baseTree}\ncommitter ${who}`), (b) => binding.checkObject("commit", b)],
        ["checkSpecial", Buffer.from('[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n'), (b) => binding.checkSpecial("gitmodules", b)],
        ["giveBase, unasked", Buffer.from("hello"), (b) => new PackIngest(limits, Buffer.alloc(0)).giveBase("blob", b)],
      ];

      // The WebAssembly binding has no request functions yet.
      const requestCalls: typeof calls = [
        // What the requests' readings hand back is made after the body's borrow ends; and the
        // errors of those that hand back bytes alone (validRefName makes no value that runs any).
        ["readPush", push, (b) => binding.readPush(bound, b)],
        ["readFetchV2, a fetch", fetch, (b) => binding.readFetchV2(bound, b)],
        ["readFetchV2, an ls-refs", lsRefs, (b) => binding.readFetchV2(bound, b)],
        ["readFetchV1", v1, (b) => binding.readFetchV1(bound, b)],
        ["readFetchV1, refused", Buffer.concat([pkt("bogus\n"), Buffer.from("0000")]), (b) => binding.readFetchV1(bound, b)],
        ["refsWanted, of a fetch", fetch, (b) => binding.refsWanted(bound, b, Buffer.from("HEAD\0"))],
        ["advertisement, refs not packed", Buffer.from("refs/heads/main\0"), (b) => binding.advertisement("git-upload-pack", false, Buffer.from(`${"0".repeat(40)}refs/heads/main`), b)],
        ["pkt, too long", Buffer.alloc(65_517), (b) => binding.pkt(b)],
        ["sideband, no room", Buffer.from("x"), (b) => binding.sideband(1, b, 5)],
      ];

      if (name === "napi") calls.push(...requestCalls);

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

  describe(`${name}: a setter on Object.prototype for \`code\` that throws`, () => {
    /**
     * What a child Node prints and how it ends, after it calls `call` (JavaScript calling `binding`)
     * with such a setter: "the setter's error" if that is what the call throws. A child, so that an
     * abort is a failed test and not the end of the run.
     */
    function withThrowingCode(call: string): Ended {
      const script = `
        const binding = await import(${JSON.stringify(index.href)});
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

      return { printed: child.stdout.trim(), status: child.status, signal: child.signal };
    }

    test("makes an error the binding makes throw the setter's error, and Node lives on", () => {
      const failing = `binding.checkObject("tree", Buffer.from(${JSON.stringify(tree([["100644", "b", blob], ["100644", "a", blob]]).toString("latin1"))}, "latin1"))`;

      assert.deepEqual(withThrowingCode(failing), { printed: "the setter's error", status: 0, signal: null });
    });
  });

  describe(`${name}: bytes over a SharedArrayBuffer`, () => {
    test("are refused at every export that takes bytes, each of a call's bytes, with the binding's shared_buffer blamed on the host; the same bytes in an ArrayBuffer, or a Buffer, are read", () => {
      const { PackIngest } = binding;
      const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
      const bound = { lines: 1000, bytes: 1 << 20 };

      const calls: [string, (b: Uint8Array) => void][] = [
        ["hashObject", (b) => void binding.hashObject("blob", b)],
        ["checkObject", (b) => binding.checkObject("blob", b)],
        ["specialFiles", (b) => void binding.specialFiles(b)],
        ["checkSpecial", (b) => binding.checkSpecial("gitattributes", b)],
        ["isDotGit", (b) => void binding.isDotGit(b)],
        ["new PackIngest", (b) => new PackIngest(limits, b).close()],
        ["giveBase", (b) => new PackIngest(limits, Buffer.alloc(0)).giveBase("blob", b)],
      ];

      // The WebAssembly binding has no request functions yet.
      const requestCalls: typeof calls = [
        ["readPush", (b) => void binding.readPush(bound, b)],
        ["readFetchV2", (b) => void binding.readFetchV2(bound, b)],
        ["refsWanted, its request", (b) => void binding.refsWanted(bound, b, Buffer.alloc(0))],
        ["refsWanted, its names", (b) => void binding.refsWanted(bound, Buffer.from("0000"), b)],
        ["readFetchV1", (b) => void binding.readFetchV1(bound, b)],
        ["validRefName", (b) => void binding.validRefName(b, false)],
        ["advertisement, its HEAD", (b) => void binding.advertisement("git-upload-pack", false, b, Buffer.alloc(0))],
        ["advertisement, its refs", (b) => void binding.advertisement("git-upload-pack", false, Buffer.from(`${"0".repeat(40)}refs/heads/main`), b)],
        ["pkt", (b) => void binding.pkt(b)],
        ["sideband", (b) => void binding.sideband(1, b, 1000)],
      ];

      if (name === "napi") calls.push(...requestCalls);

      const outcome = (call: () => void): string => {
        try {
          call();

          return "read";
        } catch (e) {
          if (!(e instanceof Error)) throw e;

          // giveBase on a reader that asked for nothing, a request the bytes do not make, HEAD
          // packed wrong: the core's or the binding's own refusal, past the bytes.
          if ("code" in e && e.code !== code("shared_buffer")) return "read";

          return `${"code" in e ? String(e.code) : "no code"}, blamed on ${"blame" in e ? String(e.blame) : "nobody"}, ${"isLimit" in e && e.isLimit === false ? "not " : ""}a limit`;
        }
      };

      const shared = new Uint8Array(new SharedArrayBuffer(1));

      assert.deepEqual(
        calls.map(([what, call]) => [what, outcome(() => call(shared)), outcome(() => call(new Uint8Array(1))), outcome(() => call(Buffer.from([1])))]),
        calls.map(([what]) => [what, `${code("shared_buffer")}, blamed on host, not a limit`, "read", "read"]),
      );
    });
  });
}
