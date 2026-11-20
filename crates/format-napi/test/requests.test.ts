// The addon's reading of what a client asks, its advertisement and the pkt-lines it writes: each
// reading export on requests captured from real git (a clone, a fetch, an ls-remote, a push and a
// push from a shallow clone, under protocol v2 and v0, each kept by a `tee` git runs as its
// server), and every error's code and blame written out. Skipped, saying so, until
// scripts/build-addon.sh has built the addon.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

const built = existsSync(new URL("../grove-format.node", import.meta.url));
const addon = built ? await import("../index.js") : undefined;
const skip = built ? false : "the addon is not built: run scripts/build-addon.sh";

const ANY = { lines: 1 << 20, bytes: 2 ** 32 };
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

describe("the addon reads what real git sends", { skip }, () => {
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

  test("a v2 clone's ls-refs and fetch, an ls-remote's ls-refs, and a fetch's negotiation", () => {
    if (!addon) return;

    // What each request asks, beside what reading it counted, which grows with git's agent string.
    const without = <T extends { spent: { lines: number; bytes: number } }>({ spent, ...rest }: T) => {
      assert.ok(spent.lines > 0 && spent.bytes >= 4 * spent.lines);

      return rest;
    };

    const read = (name: string) => requests(sent.get(name) ?? Buffer.alloc(0)).map((r) => without(addon.readFetchV2(ANY, r)));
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

  test("an ls-refs' prefixes, as git's clone sends them, want HEAD, branches and tags, and not notes", () => {
    if (!addon) return;

    const [ls = Buffer.alloc(0)] = requests(sent.get("v2 clone") ?? Buffer.alloc(0));

    assert.deepEqual([...addon.refsWanted(ANY, ls, Buffer.from("HEAD\0refs/heads/main\0refs/tags/v1\0refs/notes/commits\0"))], [1, 1, 1, 0]);
    assert.deepEqual([...addon.refsWanted(ANY, ls, Buffer.alloc(0))], []);
  });

  test("a v0 clone's wants and a fetch's, their side-band, ofs-delta and done", () => {
    if (!addon) return;

    const read = (name: string) => {
      const { spent, ...rest } = addon.readFetchV1(ANY, sent.get(name) ?? Buffer.alloc(0));

      assert.ok(spent.lines > 0);

      return rest;
    };

    assert.deepEqual(read("v0 clone"), { wants: [second, second, tag], negotiation: "done", ofsDelta: true, framing: { packet: 65520 } });
    assert.deepEqual(read("v0 fetch"), { wants: [third], negotiation: "done", ofsDelta: true, framing: { packet: 65520 } });
  });

  test("a push's command and a push from a shallow clone's, its shallow line read and skipped", () => {
    if (!addon) return;

    const read = (name: string) => {
      const body = sent.get(name) ?? Buffer.alloc(0);
      const { commands, end } = addon.readPush(ANY, body);

      // What follows the commands is the pack.
      return { commands: commands.map((c) => ({ ...c, name: Buffer.from(c.name).toString() })), pack: body.subarray(end, end + 4).toString() };
    };

    const pushed = git(join(dir, "c2"), "rev-parse", "HEAD");
    const shallow = git(join(dir, "shallow"), "rev-parse", "HEAD");

    assert.deepEqual(read("push"), { commands: [{ old: null, new: pushed, name: "refs/heads/pushed", text: "refs/heads/pushed" }], pack: "PACK" });
    assert.deepEqual(read("shallow push"), { commands: [{ old: null, new: shallow, name: "refs/heads/shallow", text: "refs/heads/shallow" }], pack: "PACK" });
    // git writes a space after the NUL.
    assert.match(Buffer.from(addon.readPush(ANY, sent.get("push") ?? Buffer.alloc(0)).capabilities).toString(), /^ report-status/);
  });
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

describe("the addon's errors for requests", { skip }, () => {
  test("each says its code, whose fault it is, and whether it is a limit", () => {
    if (!addon) return;

    const fetch = Buffer.concat([pkt("command=fetch\n"), D, pkt(`want ${"a".repeat(40)}\n`), F]);
    const ls = Buffer.concat([pkt("command=ls-refs\n"), F]);
    const push = Buffer.concat([pkt(`${ZERO} ${"a".repeat(40)} refs/heads/x\n`), F]);
    const head = Buffer.from(`${ZERO}refs/heads/main`);
    const ref = (s: string) => Buffer.from(s);

    const cases: [string, () => void, string][] = [
      ["a bad length", () => addon.readPush(ANY, Buffer.from("00zz")), "pktline.bad_length, input"],
      // A second line: a first one cut short git, and the core, take for the request's end.
      ["a line cut short", () => addon.readFetchV2(ANY, Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("0009ab")])), "pktline.truncated, input"],
      ["a line longer than git reads", () => addon.readFetchV1(ANY, Buffer.from("fff8")), "pktline.line_too_long, input"],
      ["past the bound's bytes", () => addon.readPush({ lines: 10, bytes: 10 }, push), "pktline.too_much, limit, a limit"],
      ["past the bound's lines", () => addon.readPush({ lines: 1, bytes: 1000 }, push), "pktline.too_many_lines, limit, a limit"],
      ["a push line that is no command", () => addon.readPush(ANY, Buffer.concat([pkt("bogus\n"), F])), "request.bad_command, input"],
      ["a push without its flush", () => addon.readPush(ANY, pkt(`${ZERO} ${"a".repeat(40)} refs/heads/x\n`)), "request.unflushed, input"],
      ["a v2 capability grove does not advertise", () => addon.readFetchV2(ANY, Buffer.concat([pkt("command=ls-refs\n"), pkt("bogus\n"), F])), "request.unknown_capability, input"],
      ["a v2 command grove does not serve", () => addon.readFetchV2(ANY, Buffer.concat([pkt("command=bogus\n"), F])), "request.unknown_command, input"],
      ["a v0 want that is no want", () => addon.readFetchV1(ANY, Buffer.concat([pkt("bogus\n"), F])), "request.bad_want, input"],
      ["a bound that is not a whole number", () => addon.readPush({ lines: 1.5, bytes: 10 }, push), "napi.bad_number, host"],
      ["a bound of Infinity", () => addon.readFetchV2({ lines: 10, bytes: Infinity }, fetch), "napi.bad_number, host"],
      ["refs asked of a fetch", () => addon.refsWanted(ANY, fetch, ref("HEAD\0")), "napi.not_ls_refs, host"],
      ["names without their last NUL", () => addon.refsWanted(ANY, ls, ref("HEAD")), "napi.bad_names, host"],
      // SAFETY: the types say what JavaScript may pass; this passes what it may not.
      ["an unknown service", () => addon.advertisement("git-bogus" as "git-upload-pack", false, head, ref("")), "napi.bad_service, host"],
      ["a ref not packed", () => addon.advertisement("git-upload-pack", false, head, ref("refs/heads/main\0")), "napi.bad_refs, host"],
      ["a ref without its NUL", () => addon.advertisement("git-upload-pack", false, head, ref(`${"a".repeat(40)}${ZERO}refs/heads/main`)), "napi.bad_refs, host"],
      ["a ref of the zero id", () => addon.advertisement("git-upload-pack", false, head, ref(`${ZERO}${ZERO}refs/heads/main\0`)), "napi.bad_refs, host"],
      ["a ref too long for a pkt-line", () => addon.advertisement("git-receive-pack", false, head, ref(`${"a".repeat(40)}${ZERO}${"a".repeat(65_475)}\0`)), "pktline.too_long, host"],
      ["a line too long to write", () => addon.pkt(Buffer.alloc(65_517)), "pktline.too_long, host"],
      ["side-band packets with no room", () => addon.sideband(1, Buffer.from("x"), 5), "pktline.bad_packet_size, host"],
      ["a band past a byte", () => addon.sideband(256, Buffer.from("x"), 1000), "napi.bad_number, host"],
    ];

    assert.deepEqual(cases.map(([what, call]) => [what, thrown(call)]), cases.map(([what, , want]) => [what, want]));
  });
});

describe("the addon's refusal of a request", { skip }, () => {
  test("says what reading it had counted, a line refused for a bound or its length not counted, and a bound that is no number nothing", () => {
    if (!addon) return;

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
        command: spent(() => addon.readPush(ANY, Buffer.concat([pkt("bogus\n"), F]))),
        lines: spent(() => addon.readPush({ lines: 1, bytes: 1000 }, push)),
        bytes: spent(() => addon.readPush({ lines: 10, bytes: 100 }, push)),
        cut: spent(() => addon.readFetchV2(ANY, Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("0009ab")]))),
        length: spent(() => addon.readFetchV1(ANY, Buffer.concat([pkt(`want ${"a".repeat(40)}\n`), F, Buffer.from("00zz")]))),
        number: spent(() => addon.readPush({ lines: 1.5, bytes: 10 }, push)),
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

describe("the addon's advertisement and pkt-lines", { skip }, () => {
  test("are the core's bytes: an advertisement written out, a pkt-line, side-band packets, a flush and a delim", () => {
    if (!addon) return;

    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const refs = Buffer.from(`${a}${ZERO}refs/heads/main\0${b}${a}refs/tags/v1\0`);
    const written = Buffer.from(addon.advertisement("git-upload-pack", false, Buffer.from(`${a}refs/heads/main`), refs)).toString("latin1");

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
    assert.equal(Buffer.from(addon.pkt(Buffer.from("a\n"))).toString(), "0006a\n");
    assert.deepEqual([...addon.sideband(2, Buffer.from("xyz"), 6)], [...Buffer.from("0006\x02x0006\x02y0006\x02z")]);
    assert.deepEqual([Buffer.from(addon.FLUSH).toString(), Buffer.from(addon.DELIM).toString()], ["0000", "0001"]);
    assert.deepEqual([addon.validRefName(Buffer.from("refs/x"), false), addon.validRefName(Buffer.from("refs/x"), true), addon.validRefName(Buffer.from("refs/heads/\xff", "latin1"), false)], [false, true, true]);
  });

  test("a bound whose getter moves the body away reads the body as empty", () => {
    if (!addon) return;

    const body = new Uint8Array(Buffer.concat([pkt(`${ZERO} ${"a".repeat(40)} refs/heads/x\n`), F]));

    const bound = {
      lines: 100,
      get bytes() {
        // Moved before the addon reads the body's address: it finds it empty, without the flush git waits for.
        if (body.buffer instanceof ArrayBuffer) new Uint8Array(body.buffer.transfer()).fill(0);

        return 1000;
      },
    };

    assert.equal(thrown(() => addon.readPush(bound, body)), "request.unflushed, input");
  });
});
