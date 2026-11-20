// Each binding's reading of what a client asks, its advertisement and the pkt-lines it writes:
// each reading export on requests captured from real git (a clone, a fetch, an ls-remote, a push
// and a push from a shallow clone, under protocol v2 and v0, each kept by a `tee` git runs as its
// server), every error's code and blame written out, and what a reading writes into `counted`.
// Run for each built binding (binding.ts).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { bindings } from "./binding.js";

// Within the MAX_SIZE of both bindings.
const ANY = { lines: 1 << 20, bytes: 2 ** 32 - 1 };
const ZERO = "0".repeat(40);

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
};

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: ENV, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

/** `body` cut after each flush: a v2 client sends one request after another on one stream. */
function requests(body: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let [start, p] = [0, 0];

  while (p + 4 <= body.length) {
    const len = Number.parseInt(body.subarray(p, p + 4).toString("latin1"), 16);

    p += len < 4 ? 4 : len;

    if (len === 0) {
      out.push(body.subarray(start, p));
      start = p;
    }
  }

  return out;
}

const pkt = (s: string | Buffer) => {
  const b = Buffer.isBuffer(s) ? s : Buffer.from(s);

  return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), b]);
};

const F = Buffer.from("0000");
const D = Buffer.from("0001");

describe("what real git sends", () => {
  const dir = mkdtempSync(join(tmpdir(), "grove-napi-requests-"));
  const origin = join(dir, "origin");
  // What git sent the server it ran, by name.
  const sent = new Map<string, Buffer>();
  let [first, second, third, tag] = ["", "", "", ""];

  /** Runs `git <version> <command> --<service> <a server that keeps a copy of what it is sent, as name> ...rest` in `cwd`. */
  const capturing = (name: string, cwd: string, service: "upload-pack" | "receive-pack", version: string, command: string, ...rest: string[]) => {
    const file = join(dir, name);

    git(cwd, "-c", `protocol.version=${version}`, command, `--${service}`, `tee '${file}' | git ${service}`, ...rest);
    sent.set(name, readFileSync(file));
  };

  before(() => {
    execFileSync("git", ["init", "-q", "-b", "main", origin], { env: ENV });
    git(origin, "commit", "-q", "--allow-empty", "-m", "one");
    first = git(origin, "rev-parse", "HEAD");
    git(origin, "tag", "-a", "v1", "-m", "a tag");
    tag = git(origin, "rev-parse", "v1");
    git(origin, "commit", "-q", "--allow-empty", "-m", "two");
    second = git(origin, "rev-parse", "HEAD");
    // Pushes are taken, and receive-pack takes a push from a shallow clone.
    git(origin, "config", "receive.denyCurrentBranch", "ignore");

    capturing("v2 clone", dir, "upload-pack", "2", "clone", "-q", `file://${origin}`, "c2");
    capturing("v0 clone", dir, "upload-pack", "0", "clone", "-q", `file://${origin}`, "c0");
    capturing("v2 ls-remote", dir, "upload-pack", "2", "ls-remote", `file://${origin}`);
    git(origin, "commit", "-q", "--allow-empty", "-m", "three");
    third = git(origin, "rev-parse", "HEAD");
    capturing("v2 fetch", join(dir, "c2"), "upload-pack", "2", "fetch", "-q", "origin");
    capturing("v0 fetch", join(dir, "c0"), "upload-pack", "0", "fetch", "-q", "origin");
    git(join(dir, "c2"), "commit", "-q", "--allow-empty", "-m", "pushed");
    capturing("push", join(dir, "c2"), "receive-pack", "0", "push", "-q", "origin", "HEAD:refs/heads/pushed");
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${origin}`, join(dir, "shallow")], { env: ENV });
    git(join(dir, "shallow"), "commit", "-q", "--allow-empty", "-m", "from a shallow clone");
    capturing("shallow push", join(dir, "shallow"), "receive-pack", "0", "push", "-q", "origin", "HEAD:refs/heads/shallow");
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  for (const { name, api: binding } of bindings) {
    test(`${name}: a v2 clone's ls-refs and fetch, an ls-remote's ls-refs, and a fetch's negotiation`, () => {
      // What each request asks, beside what reading it counted, which grows with git's agent string.
      const without = <T extends { spent: { lines: number; bytes: number } }>({ spent, ...rest }: T) => {
        assert.ok(spent.lines > 0 && spent.bytes >= 4 * spent.lines);

        return rest;
      };

      const read = (name: string) => requests(sent.get(name) ?? Buffer.alloc(0)).map((r) => without(binding.readFetchV2(ANY, r)));
      const lsRefs = { command: "ls-refs", peel: true, symrefs: true, unborn: true };

      assert.deepEqual(read("v2 clone"), [
        lsRefs,
        // A clone asks for HEAD, main and the tag: one want a ref.
        { command: "fetch", wants: [second, second, tag], haves: [], done: true, ofsDelta: true, thinPack: true, includeTag: false },
      ]);
      assert.deepEqual(read("v2 ls-remote"), [lsRefs, { command: "end" }]);
      // A fetch's first round tells what the clone has, the tag's commit first; the server, which
      // has a common commit, is ready, and the client sends no second.
      assert.deepEqual(read("v2 fetch"), [
        lsRefs,
        { command: "fetch", wants: [third], haves: [first, second], done: false, ofsDelta: true, thinPack: true, includeTag: true },
      ]);
    });

    test(`${name}: an ls-refs' prefixes, as git's clone sends them, want HEAD, branches and tags, and not notes`, () => {
      const [ls = Buffer.alloc(0)] = requests(sent.get("v2 clone") ?? Buffer.alloc(0));

      assert.deepEqual([...binding.refsWanted(ANY, ls, Buffer.from("HEAD\0refs/heads/main\0refs/tags/v1\0refs/notes/commits\0"))], [1, 1, 1, 0]);
      assert.deepEqual([...binding.refsWanted(ANY, ls, Buffer.alloc(0))], []);
    });

    test(`${name}: a v0 clone's wants and a fetch's, their side-band, ofs-delta and done`, () => {
      const read = (name: string) => {
        const { spent, ...rest } = binding.readFetchV1(ANY, sent.get(name) ?? Buffer.alloc(0));

        assert.ok(spent.lines > 0);

        return rest;
      };

      assert.deepEqual(read("v0 clone"), { wants: [second, second, tag], negotiation: "done", ofsDelta: true, framing: { packet: 65520 } });
      assert.deepEqual(read("v0 fetch"), { wants: [third], negotiation: "done", ofsDelta: true, framing: { packet: 65520 } });
    });

    test(`${name}: a push's command and a push from a shallow clone's, its shallow line read and skipped`, () => {
      const read = (name: string) => {
        const body = sent.get(name) ?? Buffer.alloc(0);
        const { commands, end } = binding.readPush(ANY, body);

        // What follows the commands is the pack.
        return { commands: commands.map((c) => ({ ...c, name: Buffer.from(c.name).toString() })), pack: body.subarray(end, end + 4).toString() };
      };

      const pushed = git(join(dir, "c2"), "rev-parse", "HEAD");
      const shallow = git(join(dir, "shallow"), "rev-parse", "HEAD");

      assert.deepEqual(read("push"), { commands: [{ old: null, new: pushed, name: "refs/heads/pushed", text: "refs/heads/pushed" }], pack: "PACK" });
      assert.deepEqual(read("shallow push"), { commands: [{ old: null, new: shallow, name: "refs/heads/shallow", text: "refs/heads/shallow" }], pack: "PACK" });
      // git writes a space after the NUL.
      assert.match(Buffer.from(binding.readPush(ANY, sent.get("push") ?? Buffer.alloc(0)).capabilities).toString(), /^ report-status/);
    });
  }
});

/** What a call threw, as written out: its code, whose fault, and whether a limit. */
function thrown(call: () => void): string {
  try {
    call();

    return "nothing thrown";
  } catch (e) {
    if (!(e instanceof Error)) throw e;

    return `${"code" in e ? String(e.code) : "no code"}, ${"blame" in e ? String(e.blame) : "no blame"}${"isLimit" in e && e.isLimit === true ? ", a limit" : ""}`;
  }
}

for (const { name, api: binding, code } of bindings) {
  describe(`${name}: errors for requests`, () => {
    test("each says its code, whose fault it is, and whether it is a limit", () => {
      const fetch = Buffer.concat([pkt("command=fetch\n"), D, pkt(`want ${"a".repeat(40)}\n`), F]);
      const ls = Buffer.concat([pkt("command=ls-refs\n"), F]);
      const push = Buffer.concat([pkt(`${ZERO} ${"a".repeat(40)} refs/heads/x\n`), F]);
      const head = Buffer.from(`${ZERO}refs/heads/main`);
      const ref = (s: string) => Buffer.from(s);

      const cases: [string, () => void, string][] = [
        ["a bad length", () => binding.readPush(ANY, Buffer.from("00zz")), "pktline.bad_length, input"],
        // A second line: a first one cut short git, and the core, take for the request's end.
        ["a line cut short", () => binding.readFetchV2(ANY, Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("0009ab")])), "pktline.truncated, input"],
        ["a line longer than git reads", () => binding.readFetchV1(ANY, Buffer.from("fff8")), "pktline.line_too_long, input"],
        ["past the bound's bytes", () => binding.readPush({ lines: 10, bytes: 10 }, push), "pktline.too_much, limit, a limit"],
        ["past the bound's lines", () => binding.readPush({ lines: 1, bytes: 1000 }, push), "pktline.too_many_lines, limit, a limit"],
        ["a push line that is no command", () => binding.readPush(ANY, Buffer.concat([pkt("bogus\n"), F])), "request.bad_command, input"],
        ["a push without its flush", () => binding.readPush(ANY, pkt(`${ZERO} ${"a".repeat(40)} refs/heads/x\n`)), "request.unflushed, input"],
        ["a v2 capability grove does not advertise", () => binding.readFetchV2(ANY, Buffer.concat([pkt("command=ls-refs\n"), pkt("bogus\n"), F])), "request.unknown_capability, input"],
        ["a v2 command grove does not serve", () => binding.readFetchV2(ANY, Buffer.concat([pkt("command=bogus\n"), F])), "request.unknown_command, input"],
        ["a v0 want that is no want", () => binding.readFetchV1(ANY, Buffer.concat([pkt("bogus\n"), F])), "request.bad_want, input"],
        ["a bound that is not a whole number", () => binding.readPush({ lines: 1.5, bytes: 10 }, push), `${code("bad_number")}, host`],
        ["a bound of Infinity", () => binding.readFetchV2({ lines: 10, bytes: Infinity }, fetch), `${code("bad_number")}, host`],
        ["refs asked of a fetch", () => binding.refsWanted(ANY, fetch, ref("HEAD\0")), `${code("not_ls_refs")}, host`],
        ["names without their last NUL", () => binding.refsWanted(ANY, ls, ref("HEAD")), `${code("bad_names")}, host`],
        // SAFETY: the types say what JavaScript may pass; this passes what it may not.
        ["an unknown service", () => binding.advertisement("git-bogus" as "git-upload-pack", false, head, ref("")), `${code("bad_service")}, host`],
        ["a ref not packed", () => binding.advertisement("git-upload-pack", false, head, ref("refs/heads/main\0")), `${code("bad_refs")}, host`],
        ["a ref without its NUL", () => binding.advertisement("git-upload-pack", false, head, ref(`${"a".repeat(40)}${ZERO}refs/heads/main`)), `${code("bad_refs")}, host`],
        ["a ref of the zero id", () => binding.advertisement("git-upload-pack", false, head, ref(`${ZERO}${ZERO}refs/heads/main\0`)), `${code("bad_refs")}, host`],
        ["a ref too long for a pkt-line", () => binding.advertisement("git-receive-pack", false, head, ref(`${"a".repeat(40)}${ZERO}${"a".repeat(65_475)}\0`)), "pktline.too_long, host"],
        ["a line too long to write", () => binding.pkt(Buffer.alloc(65_517)), "pktline.too_long, host"],
        ["side-band packets with no room", () => binding.sideband(1, Buffer.from("x"), 5), "pktline.bad_packet_size, host"],
        ["a band past a byte", () => binding.sideband(256, Buffer.from("x"), 1000), `${code("bad_number")}, host`],
        // SAFETY: the types say what JavaScript may pass; this passes what it may not.
        ["side-band data that is no Uint8Array, with no room either: the data is refused first", () => binding.sideband(1, new Int8Array(1) as never, 5), "InvalidArg, no blame"],
      ];

      assert.deepEqual(cases.map(([what, call]) => [what, thrown(call)]), cases.map(([what, , want]) => [what, want]));
    });
  });

  describe(`${name}: a bound's sizes`, () => {
    // The shared tests read within a bound both bindings take (ANY); each binding's own limit is here.
    test("are at most the binding's MAX_SIZE: a bound of it is read within, and one past it is refused as no size", () => {
      const push = Buffer.concat([pkt(`${ZERO} ${"a".repeat(40)} refs/heads/x\n`), F]);
      const most = binding.MAX_SIZE;

      assert.deepEqual(
        [
          thrown(() => binding.readPush({ lines: most, bytes: most }, push)),
          thrown(() => binding.readPush({ lines: 10, bytes: most + 1 }, push)),
          thrown(() => binding.readPush({ lines: most + 1, bytes: 10 }, push)),
          thrown(() => binding.sideband(1, Buffer.from("x"), most + 1)),
        ],
        ["nothing thrown", `${code("bad_number")}, host`, `${code("bad_number")}, host`, `${code("bad_number")}, host`],
      );
    });
  });

  describe(`${name}: the refusal of a request`, () => {
    test("says what reading it had counted, a line refused for a bound or its length not counted, and a bound that is no number nothing", () => {
      const push = Buffer.concat([pkt(`${ZERO} ${"a".repeat(40)} refs/heads/x\n`), F]);

      const spent = (call: () => void) => {
        try {
          call();
        } catch (e) {
          return e instanceof Error && "spent" in e ? e.spent : "no spent";
        }

        return "read";
      };

      // "bogus\n" is 10 bytes, the push's command 99, "command=ls-refs\n" 20.
      assert.deepEqual(
        {
          command: spent(() => binding.readPush(ANY, Buffer.concat([pkt("bogus\n"), F]))),
          lines: spent(() => binding.readPush({ lines: 1, bytes: 1000 }, push)),
          bytes: spent(() => binding.readPush({ lines: 10, bytes: 100 }, push)),
          cut: spent(() => binding.readFetchV2(ANY, Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("0009ab")]))),
          length: spent(() => binding.readFetchV1(ANY, Buffer.concat([pkt(`want ${"a".repeat(40)}\n`), F, Buffer.from("00zz")]))),
          number: spent(() => binding.readPush({ lines: 1.5, bytes: 10 }, push)),
        },
        {
          command: { lines: 2, bytes: 14 },
          lines: { lines: 1, bytes: 99 },
          bytes: { lines: 1, bytes: 99 },
          cut: { lines: 2, bytes: 29 },
          length: { lines: 2, bytes: 54 },
          number: "no spent",
        },
      );
    });
  });

  describe(`${name}: the advertisement and pkt-lines`, () => {
    test("are the core's bytes: an advertisement written out, a pkt-line, side-band packets, a flush and a delim", () => {
      const a = "a".repeat(40);
      const b = "b".repeat(40);
      const refs = Buffer.from(`${a}${ZERO}refs/heads/main\0${b}${a}refs/tags/v1\0`);
      const written = Buffer.from(binding.advertisement("git-upload-pack", false, Buffer.from(`${a}refs/heads/main`), refs)).toString("latin1");

      assert.equal(
        written,
        [
          "001e# service=git-upload-pack\n0000",
          `0082${a} HEAD\0side-band-64k ofs-delta no-progress symref=HEAD:refs/heads/main agent=grove/0.1\n`,
          `003d${a} refs/heads/main\n`,
          `003a${b} refs/tags/v1\n`,
          `003d${a} refs/tags/v1^{}\n`,
          "0000",
        ].join(""),
      );
      assert.equal(Buffer.from(binding.pkt(Buffer.from("a\n"))).toString(), "0006a\n");
      assert.deepEqual([...binding.sideband(2, Buffer.from("xyz"), 6)], [...Buffer.from("0006\x02x0006\x02y0006\x02z")]);
      assert.deepEqual([Buffer.from(binding.FLUSH).toString(), Buffer.from(binding.DELIM).toString()], ["0000", "0001"]);
      assert.deepEqual([binding.validRefName(Buffer.from("refs/x"), false), binding.validRefName(Buffer.from("refs/x"), true), binding.validRefName(Buffer.from("refs/heads/\xff", "latin1"), false)], [false, true, true]);
    });

    test("a bound whose getter moves the body away reads the body as empty", () => {
      const body = new Uint8Array(Buffer.concat([pkt(`${ZERO} ${"a".repeat(40)} refs/heads/x\n`), F]));

      const bound = {
        lines: 100,
        get bytes() {
          // Moved before the addon reads the body's address: it finds it empty, without the flush git waits for.
          if (body.buffer instanceof ArrayBuffer) new Uint8Array(body.buffer.transfer()).fill(0);

          return 1000;
        },
      };

      assert.equal(thrown(() => binding.readPush(bound, body)), "request.unflushed, input");
    });
  });

  describe(`${name}: what a reading writes into counted`, () => {
    const push = Buffer.concat([pkt(`${ZERO} ${"a".repeat(40)} refs/heads/x\n`), F]);
    const bogus = Buffer.concat([pkt("bogus\n"), F]);
    const fetch = Buffer.concat([pkt("command=fetch\n"), D, pkt(`want ${"a".repeat(40)}\n`), F]);
    const v1 = Buffer.concat([pkt(`want ${"a".repeat(40)} side-band-64k\n`), F, pkt("done\n")]);
    const fromSetter = new Error("from the setter");

    /** What `call` threw (the setter's error named so), and what it wrote into a counter of two NaNs it was given, while a setter on Object.prototype for `key`, if any, throws. */
    function counting(call: (counted: Float64Array) => void, key?: string): [string, number[]] {
      const counted = new Float64Array([Number.NaN, Number.NaN]);

      if (key !== undefined) {
        Object.defineProperty(Object.prototype, key, {
          configurable: true,
          set() {
            throw fromSetter;
          },
        });
      }

      try {
        return [thrown(() => call(counted)).replace("no code, no blame", "the setter's error"), [...counted]];
      } finally {
        if (key !== undefined) Reflect.deleteProperty(Object.prototype, key);
      }
    }

    test("is [lines, bytes] as the core counted them, whether the reading returned, the core refused it, or making its result or its error threw; nothing when the bound is refused", () => {
      const nothing = [Number.NaN, Number.NaN];

      // The push is a command of 99 bytes and a flush; "bogus\n" is 10 bytes; the fetch is 18,
      // 4, 50 and 4; the v1 fetch 64, 4 and 9.
      assert.deepEqual(
        [
          counting((c) => binding.readPush(ANY, push, c)),
          counting((c) => binding.readPush(ANY, bogus, c)),
          counting((c) => binding.readPush(ANY, push, c), "commands"),
          counting((c) => binding.readPush(ANY, bogus, c), "spent"),
          counting((c) => binding.readFetchV2(ANY, fetch, c), "wants"),
          counting((c) => binding.readFetchV1(ANY, v1, c), "packet"),
          counting((c) => binding.readPush({ lines: 1.5, bytes: 10 }, push, c)),
          counting((c) => binding.readFetchV1({ lines: 1, bytes: 1000 }, v1, c)),
        ],
        [
          ["nothing thrown", [2, 103]],
          ["request.bad_command, input", [2, 14]],
          ["the setter's error", [2, 103]],
          ["the setter's error", [2, 14]],
          ["the setter's error", [4, 76]],
          ["the setter's error", [3, 77]],
          [`${code("bad_number")}, host`, nothing],
          ["pktline.too_many_lines, limit, a limit", [1, 64]],
        ],
      );
    });

    test("is written where the array lies in its buffer, by the engine's length, whatever the array's own length says", () => {
      const doubles = new Float64Array(4).fill(-1);
      /** A Float64Array whose class says its length is 3. */

      class Longer extends Float64Array {
        override get length() {
          return 3;
        }
      }

      const longer = new Longer(2);
      const saying = Object.defineProperty(new Float64Array(2), "length", { value: 0 });

      binding.readPush(ANY, push, doubles.subarray(1, 3));
      binding.readPush(ANY, push, longer);
      binding.readPush(ANY, push, saying);

      assert.deepEqual([[...doubles], [...new Float64Array(longer.buffer)], [...new Float64Array(saying.buffer)]], [[-1, 2, 103, -1], [2, 103], [2, 103]]);
    });

    test("is refused as an argument of the wrong type, once the core has run, if it is not a Float64Array of two: after the bound's refusal, before the core's", () => {
      const detached = new Float64Array(2);

      detached.buffer.transfer();

      const counters: [string, unknown][] = [
        ["a number", 5],
        ["an array of two numbers", [0, 0]],
        ["a Float32Array of two", new Float32Array(2)],
        ["a Float64Array of three", new Float64Array(3)],
        ["a Float64Array of one", new Float64Array(1)],
        ["a detached Float64Array", detached],
        ["an object made with Float64Array.prototype", Object.create(Float64Array.prototype, { length: { value: 2 } })],
      ];

      const wrong = "InvalidArg, no blame";

      // SAFETY: the types say what JavaScript may pass; each counter is what it may not.
      assert.deepEqual(
        counters.map(([what, counted]) => [
          what,
          thrown(() => binding.readPush(ANY, push, counted as never)),
          thrown(() => binding.readPush(ANY, Buffer.from("00zz"), counted as never)),
          thrown(() => binding.readPush({ lines: -1, bytes: 1 }, push, counted as never)),
        ]),
        counters.map(([what]) => [what, wrong, wrong, `${code("bad_number")}, host`]),
      );
      // Undefined and null are no counter. SAFETY: the type says what JavaScript may pass; null
      // is what it may not.
      assert.deepEqual([thrown(() => binding.readPush(ANY, push, undefined)), thrown(() => binding.readPush(ANY, push, null as never))], ["nothing thrown", "nothing thrown"]);
    });

    test("is refused as detached if a getter of the bound detached its buffer, as it is read after the bound", () => {
      const counted = new Float64Array(2);

      const bound = {
        lines: 10,
        get bytes() {
          counted.buffer.transfer();

          return 1000;
        },
      };

      assert.equal(thrown(() => binding.readPush(bound, push, counted)), "InvalidArg, no blame");
    });

    test("over a SharedArrayBuffer is refused before anything is read, as the bytes are", () => {
      let read = false;

      const bound = {
        lines: 10,
        get bytes() {
          read = true;

          return 1000;
        },
      };

      assert.deepEqual(
        [thrown(() => binding.readPush(bound, push, new Float64Array(new SharedArrayBuffer(16)))), read],
        [`${code("shared_buffer")}, host`, false],
      );
    });
  });

  describe(`${name}: what a reading takes of its arguments`, () => {
    const push = Buffer.concat([pkt(`${ZERO} ${"a".repeat(40)} refs/heads/x\n`), F]);
    const ls = Buffer.concat([pkt("command=ls-refs\n"), D, pkt("ref-prefix refs/heads/\n"), F]);
    const head = Buffer.from(`${ZERO}refs/heads/main`);
    /** `bytes`, with an own `length` of `length`, which the engine does not read. */
    const saying = (bytes: Uint8Array, length: number) => Object.defineProperty(new Uint8Array(bytes), "length", { value: length });
    /** A Uint8Array whose class says its length is 0. */

    class Shorter extends Uint8Array {
      override get length() {
        return 0;
      }
    }

    test("bytes are read as the engine holds them, whatever their own length or their class says", () => {
      const names = new Shorter(Buffer.from("refs/heads/a\0HEAD\0"));

      assert.deepEqual(
        [
          binding.readPush(ANY, saying(push, 0)).spent,
          [...binding.refsWanted(ANY, saying(ls, 1), names)],
          binding.advertisement("git-upload-pack", false, saying(head, 3), new Shorter(0)).length,
          binding.validRefName(new Shorter(Buffer.from("refs/heads/a")), false),
          [...binding.pkt(saying(Buffer.from("a\n"), 0))],
          [...binding.sideband(1, new Shorter(Buffer.from("x")), 6)],
        ],
        [{ lines: 2, bytes: 103 }, [1, 0], 179, true, [...Buffer.from("0006a\n")], [...Buffer.from("0006\x01x")]],
      );
    });

    test("a bound whose getter throws makes the reading throw its error, and the binding reads the next one as ever", () => {
      const fromGetter = new Error("from the getter");

      const bound = {
        lines: 10,
        get bytes(): number {
          throw fromGetter;
        },
      };

      const threw = (call: () => void) => {
        try {
          call();

          return "nothing thrown";
        } catch (e) {
          return e === fromGetter ? "the getter's error" : "another error";
        }
      };

      assert.deepEqual(
        [threw(() => binding.readPush(bound, push)), threw(() => binding.readFetchV2(bound, ls)), threw(() => binding.readFetchV1(bound, push)), threw(() => binding.refsWanted(bound, ls, Buffer.alloc(0)))],
        Array.from({ length: 4 }, () => "the getter's error"),
      );

      for (let round = 0; round < 1000; round++) threw(() => binding.readPush(bound, push));

      assert.deepEqual(binding.readPush(ANY, push).spent, { lines: 2, bytes: 103 });
    });

    // Zeroed pages are not touched until they are written: the 2 GiB costs no real memory.
    test("a body of 2 GiB is read as far as its bound reaches, data of 2 GiB to frame is refused by its length, and a side-band size with no room before the data is read", () => {
      const big = new Uint8Array(2 ** 31);
      const bound = { lines: 10, bytes: 100 };
      const zeros = "pktline.bad_length, input";

      assert.deepEqual(
        [
          thrown(() => binding.readPush(bound, big)),
          thrown(() => binding.readFetchV2(bound, big)),
          thrown(() => binding.readFetchV1(bound, big)),
          thrown(() => binding.refsWanted(bound, big, Buffer.alloc(0))),
          thrown(() => binding.pkt(big)),
          thrown(() => binding.sideband(1, big, 5)),
        ],
        [zeros, zeros, zeros, zeros, "pktline.too_long, host", "pktline.bad_packet_size, host"],
      );
    });

    // No limit of the core's bounds these: the addon reads the bytes where they lie, and the
    // WebAssembly binding must copy them into a module whose allocations are under 2 GiB.
    test("bytes of 2 GiB that no length bounds (names to match, a ref's name, HEAD or refs to advertise) are read by the addon; the WebAssembly binding cannot copy them in, and says out of memory", () => {
      const big = new Uint8Array(2 ** 31);
      const head = Buffer.from(`${ZERO}refs/heads/main`);
      const memory = `${code("out_of_memory")}, host`;

      assert.deepEqual(
        [
          thrown(() => binding.refsWanted(ANY, F, big)),
          thrown(() => binding.validRefName(big, false)),
          thrown(() => binding.advertisement("git-upload-pack", false, big, Buffer.alloc(0))),
          thrown(() => binding.advertisement("git-upload-pack", false, head, big)),
        ],
        // The addon finds a flush alone no ls-refs, 2 GiB of zeros a valid name's bytes, and
        // zeros no id.
        name === "napi" ? [`${code("not_ls_refs")}, host`, "nothing thrown", `${code("bad_refs")}, host`, `${code("bad_refs")}, host`] : [memory, memory, memory, memory],
      );
    });

    test("a push's body is read as far as its bound reaches: what follows the commands, a pack, is not read, whatever it is", () => {
      const pack = Buffer.concat([push, Buffer.from("PACK"), Buffer.alloc(1 << 20, 0xff)]);

      assert.deepEqual(
        [binding.readPush({ lines: 10, bytes: 103 }, pack).end, thrown(() => binding.readPush({ lines: 10, bytes: 102 }, pack))],
        [103, "pktline.too_much, limit, a limit"],
      );
    });
  });
}
