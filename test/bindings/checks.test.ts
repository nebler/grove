import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import type { PushCommand, Spent } from "../../crates/format-napi/index.js";
import { type Api, api as binding, code, index } from "./binding.js";

const raw = (s: string) => Buffer.from(s, "latin1");
const pkt = (s: string) => Buffer.concat([Buffer.from((Buffer.byteLength(s, "latin1") + 4).toString(16).padStart(4, "0")), raw(s)]);

interface Thrown {
  code: string;
  causeCode: string;
  blame: string;
  isLimit: string;
  message: string;
}

type Request = ReturnType<Api["readPush"]> | ReturnType<Api["readFetchV2"]> | ReturnType<Api["readFetchV1"]>;

type Made = string | number | boolean | null | Uint8Array | string[] | Request | Spent | PushCommand | PushCommand[] | { packet: number } | Error;

type Answer = Made | "nothing thrown" | Thrown;

interface Moved {
  answer: Answer;
  moved: boolean;
}

interface Ended {
  printed: string;
  status: number | null;
  signal: string | null;
}

const name = "napi";

describe(`${name}: names`, () => {
    test("reads .git as git does on NTFS and HFS+: .GIT, git~1 and .g‌it (a joiner inside) are .git, .gitx is not", () => {
      const names = [".git", ".GIT", "git~1", ".g‌it", ".gitx", "a.git"];

      assert.deepEqual(names.map((n) => binding.isDotGit(Buffer.from(n, "utf8"))), [true, true, true, true, false, false]);
    });

});

  describe(`${name}: a buffer moved away by JavaScript the binding runs`, () => {
    const requestNames = ["commands", "capabilities", "end", "spent", "old", "new", "text", "name", "lines", "bytes", "command", "peel", "symrefs", "unborn", "wants", "haves", "done", "ofsDelta", "thinPack", "includeTag", "framing", "packet"];
    const names = ["id", "kind", "code", "causeCode", "blame", "isLimit", ...requestNames, ...Array.from({ length: 8 }, (_, i) => String(i))];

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

    test("changes no answer and no error of giveBase, the requests' readings, the advertisement or the pkt-lines: each reads the bytes before it makes a JavaScript value", () => {
      const { PackStream } = binding;

      const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
      const bound = { lines: 1000, bytes: 1 << 20 };
      const id = "a".repeat(40);
      const push = Buffer.concat([pkt(`shallow ${id}\n`), pkt(`${"0".repeat(40)} ${id} refs/heads/\xff\0report-status\n`), Buffer.from("0000")]);
      const fetch = Buffer.concat([pkt("command=fetch\n"), Buffer.from("0001"), pkt(`want ${id}\n`), pkt(`have ${id}\n`), pkt("done\n"), Buffer.from("0000")]);
      const lsRefs = Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("0001"), pkt("peel\n"), Buffer.from("0000")]);
      const v1 = Buffer.concat([pkt(`want ${id} side-band-64k\n`), Buffer.from("0000"), pkt("done\n")]);

      const calls: [string, Uint8Array, (b: Uint8Array) => Answer | void][] = [
        ["giveBase, unasked", Buffer.from("hello"), (b) => new PackStream(limits).giveBase("blob", b)],
        ["read, unasked", Buffer.from("hello"), (b) => new PackStream(limits).read(b)],
        ["feed, over its limit", Buffer.from("hello"), (b) => new PackStream(limits).feed(b, 1)],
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

      const plain = calls.map(([what, bytes, call]) => [what, answerOf(() => call(new Uint8Array(bytes)))]);

      const withSetters = calls.map(([what, bytes, call]) => {
        const { answer, moved } = moving(bytes, call);

        assert.ok(moved, `no setter ran in ${what}`);

        return [what, answer];
      });

      assert.deepEqual(withSetters, plain);    });
  });

  describe(`${name}: a setter on Object.prototype for \`code\` that throws`, () => {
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
      const failing = 'binding.hashObject("unknown", Buffer.alloc(0))';

      assert.deepEqual(withThrowingCode(failing), { printed: "the setter's error", status: 0, signal: null });
    });
  });

  describe(`${name}: bytes over a SharedArrayBuffer`, () => {
    test("are refused at every export that takes bytes, each of a call's bytes, with the binding's shared_buffer blamed on the host; the same bytes in an ArrayBuffer, or a Buffer, are read", () => {
      const { PackStream, ReachWalk, CheckWalk, SelectWalk } = binding;
      const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
      const bound = { lines: 1000, bytes: 1 << 20 };
      const walkLimits = { maxBytes: 1 << 20 };
      const none = new Uint8Array(0);

      const planOfNothing = () => {
        const select = new SelectWalk(walkLimits, none, none, false);

        select.step(1);

        return select.plan(false);
      };

      const calls: [string, (b: Uint8Array) => void][] = [
        ["hashObject", (b) => void binding.hashObject("blob", b)],
        ["commitParents", (b) => void binding.commitParents(b)],
        ["isDotGit", (b) => void binding.isDotGit(b)],
        ["tagTarget", (b) => void binding.tagTarget(b, true)],
        ["applyDelta, its base", (b) => void binding.applyDelta(b, Buffer.from([1, 1, 1, 0x78]), 1)],
        ["applyDelta, its delta", (b) => void binding.applyDelta(Buffer.from([1]), b, 1)],
        ["feed", (b) => void new PackStream(limits).feed(b, 1)],
        ["read", (b) => new PackStream(limits).read(b)],
        ["giveBase", (b) => new PackStream(limits).giveBase("blob", b)],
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
        ["ReachWalk, its targets", (b) => void new ReachWalk(walkLimits, b)],
        ["ReachWalk.tips", (b) => void new ReachWalk(walkLimits, none).tips(b)],
        ["ReachWalk.answer", (b) => new ReachWalk(walkLimits, none).answer(b)],
        ["ReachWalk.reached", (b) => void new ReachWalk(walkLimits, none).reached(b)],
        ["ReachWalk.mark", (b) => void new ReachWalk(walkLimits, none, "everything").mark(b)],
        ["CheckWalk.root", (b) => new CheckWalk(walkLimits).root(b)],
        ["CheckWalk.answer", (b) => new CheckWalk(walkLimits).answer(b)],
        ["CheckWalk.offer", (b) => new CheckWalk(walkLimits).offer(b)],
        ["CheckWalk.kept, its id", (b) => new CheckWalk(walkLimits).kept(b, "gitmodules")],
        ["CheckWalk.kept, its problem", (b) => new CheckWalk(walkLimits).kept(none, "gitmodules", b)],
        ["CheckWalk.judge, its id", (b) => void new CheckWalk(walkLimits).judge(b, "gitmodules", none)],
        ["CheckWalk.judge, its blob", (b) => void new CheckWalk(walkLimits).judge(none, "gitmodules", b)],
        ["CheckWalk.reached", (b) => void new CheckWalk(walkLimits).reached(b)],
        ["SelectWalk, its wants", (b) => void new SelectWalk(walkLimits, b, none, false)],
        ["SelectWalk, its common", (b) => void new SelectWalk(walkLimits, none, b, false)],
        ["SelectWalk.answer", (b) => new SelectWalk(walkLimits, none, none, false).answer(b)],
        ["SelectWalk.page", (b) => new SelectWalk(walkLimits, none, none, false).page(b, true)],
        ["PlanWalk.answer", (b) => planOfNothing().answer(b)],
      ];

      const outcome = (call: () => void): string => {
        try {
          call();

          return "read";
        } catch (e) {
          if (!(e instanceof Error)) throw e;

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
