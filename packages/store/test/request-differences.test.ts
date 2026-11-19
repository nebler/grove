// The requests a client can send that the TypeScript and the Rust read differently
// (crates/format/tests/requests_git.rs names them, with git's verdicts), each sent through gitHttp
// beside git's verdict: the same bytes handed to `git upload-pack --stateless-rpc` (under protocol
// v2 or v0) or `git receive-pack --stateless-rpc`, in a repository of the same commit. Under
// GROVE_FORMAT=both each is one of the differences docs/development.md lists in its table, but
// for "a want of more than 40 hex digits", which limits.test.ts sends (it is the ERR line's test).
// Then the evidence that the list is whole: every change request-grammar.ts makes to a request
// git sends, read by both as `both` reads them, and every one read differently named by a row.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Differences, bothRequests, modeOf } from "../src/format/switch.js";
import { gitHttp } from "../src/git-http.js";
import { fetchMeter, pushMeter } from "../src/meter.js";
import type { Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { BASES, type Changed, type Request, changes, rowOf } from "./request-grammar.js";
import { newRepo, push } from "./repos.js";

const RUST = modeOf(process.env.GROVE_FORMAT) !== "ts";

const ZERO = "0".repeat(40);

type Service = "v2" | "v0" | "push";

/** `lines` as pkt-lines: `F` a flush, `D` a delim, `$C` in a line the commit's id, `$U` it in uppercase. A string is UTF-8, a Buffer its bytes. */
function body(lines: (string | Buffer)[], commit: string): Buffer {
  const pkt = (b: Buffer) => Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), b]);

  return Buffer.concat(lines.map((l) => {
    if (l === "F") return Buffer.from("0000");

    if (l === "D") return Buffer.from("0001");

    const bytes = Buffer.isBuffer(l) ? l : Buffer.from(l);

    return pkt(Buffer.from(bytes.toString("latin1").replaceAll("$C", commit).replaceAll("$U", commit.toUpperCase()), "latin1"));
  }));
}

/** The pkt-lines of `answer`, as text, up to its end; a side-band packet as `band <n>`. */
function linesOf(answer: Buffer): string[] {
  const out: string[] = [];

  for (let p = 0; p + 4 <= answer.length;) {
    const len = Number.parseInt(answer.subarray(p, p + 4).toString("latin1"), 16);

    if (!(len >= 4)) {
      out.push(len === 0 ? "flush" : "delim");
      p += 4;
      continue;
    }

    const data = answer.subarray(p + 4, p + len);

    out.push(data[0] === 1 || data[0] === 2 ? `band ${data[0]}` : data.toString("latin1").replace(/\n$/, ""));
    p += len;
  }

  return out;
}

/**
 * What a fetch's answer comes to: nothing, a pack (in side-band packets or raw, v0's after its
 * NAK), git's NAK, or the refs an ls-refs lists. A refusal is the caller's to name.
 */
function fetched(answer: Buffer): string {
  if (answer.length === 0) return "nothing";

  const nak = Buffer.from("0008NAK\n");

  if (answer.subarray(0, 8).equals(nak) && answer.length > 8) return answer.subarray(8, 12).toString("latin1") === "PACK" ? "a raw pack" : "a pack in side-band";

  const lines = linesOf(answer);

  if (lines.includes("packfile")) return "a pack";

  if (lines.includes("NAK")) return "NAK";

  return `listed ${lines.filter((l) => l !== "flush").map((l) => l.split(" ")[1]).join(" ") || "nothing"}`;
}

/** What a push's report comes to: each ref's ok or ng, its name in latin1. */
const reported = (answer: Buffer) => linesOf(answer).filter((l) => l.startsWith("ok ") || l.startsWith("ng ")).join("; ");

/** git's verdict: what its server answered, or "refused" if it died (exit status 128), as git refuses a request. */
function gitVerdict(dir: string, service: Service, request: Buffer): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

  if (service === "v2") env.GIT_PROTOCOL = "version=2";

  const args = service === "push" ? ["receive-pack", "--stateless-rpc", "."] : ["upload-pack", "--stateless-rpc", "."];
  const out = spawnSync("git", args, { cwd: dir, env, input: request, maxBuffer: 64 << 20 });

  assert.ok(out.status === 0 || out.status === 128, `git exited ${String(out.status)}: ${out.stderr.toString()}`);

  if (out.status !== 0) return "refused";

  return service === "push" ? reported(out.stdout) : fetched(out.stdout);
}

/** grove's verdict: what gitHttp answered, or "refused" for a status other than 200 or git's ERR line. */
async function groveVerdict(repo: Repository, service: Service, request: Buffer): Promise<string> {
  const url = `http://x/r.git/${service === "push" ? "git-receive-pack" : "git-upload-pack"}`;
  const headers: Record<string, string> = service === "v2" ? { "git-protocol": "version=2" } : {};
  const { response } = await gitHttp(repo, new Request(url, { method: "POST", body: new Uint8Array(request), headers }), { read: true, write: true });
  const answer = Buffer.from(await response.arrayBuffer());

  if (response.status !== 200 || linesOf(answer).some((l) => l.startsWith("ERR "))) return "refused";

  return service === "push" ? reported(answer) : fetched(answer);
}

/**
 * One request: which service, its lines, and what git, the TypeScript and the Rust make of it.
 * `also` are other requests of the same row and git's answer to each, which git is asked too
 * (grove is sent the first alone: under both, each row is one difference). `odd` sends it to a repository that also
 * holds a branch named U+FFFD.
 */
interface Case {
  what: string;
  service: Service;
  lines: (string | Buffer)[];
  git: string;
  ts: string;
  rust: string;
  also?: [(string | Buffer)[], string][];
  odd?: boolean;
}

const command = (name: string | Buffer, caps = "report-status") => Buffer.concat([Buffer.from(`${ZERO} $C `), Buffer.from(name), Buffer.from(`\0${caps}\n`)]);

const latin1 = (s: string) => Buffer.from(s, "latin1");

const CASES: Case[] = [
  // A push. git and the Rust take a push from a shallow clone: whether the history connects is for the store's walk.
  { what: "a push from a shallow clone, its shallow line first", service: "push", lines: ["shallow $C\n", command("refs/heads/shallow"), "F"], git: "ok refs/heads/shallow", ts: "refused", rust: "ok refs/heads/shallow" },
  { what: "a push whose ids are in uppercase", service: "push", lines: [`${ZERO} $U refs/heads/upper\0report-status\n`, "F"], git: "ok refs/heads/upper", ts: "refused", rust: "ok refs/heads/upper" },
  // git reads any bytes after the second id as the name, and refuses a bad one for its ref alone.
  { what: "a push naming a ref with a space", service: "push", lines: [command("refs/heads/a b"), "F"], git: "ng refs/heads/a b funny refname", ts: "refused", rust: "ng refs/heads/a b invalid ref name" },
  // JavaScript's \s counts Unicode's spaces; git's check takes any byte from 0x80 up.
  { what: "a push naming a ref with a Unicode space", service: "push", lines: [command("refs/heads/a\u00a0b"), "F"], git: "ok refs/heads/a\u00c2\u00a0b", ts: "refused", rust: "ok refs/heads/a\u00c2\u00a0b", also: [[[command("refs/heads/a\u2028b"), "F"], "ok refs/heads/a\u00e2\u0080\u00a8b"]] },
  { what: "a push naming another object format", service: "push", lines: [command("refs/heads/sha256", "report-status object-format=sha256"), "F"], git: "refused", ts: "ok refs/heads/sha256", rust: "refused", also: [[[command("refs/heads/o", "object-format"), "F"], "refused"], [[command("refs/heads/o", "object-format=SHA1"), "F"], "refused"], [[command("refs/heads/o1"), command("refs/heads/o2", "object-format=sha256"), "F"], "refused"]] },
  { what: "a push whose commands end without a flush", service: "push", lines: [command("refs/heads/unflushed")], git: "refused", ts: "ok refs/heads/unflushed", rust: "refused" },
  // The store keys refs by string: the TypeScript decodes 0xff as U+FFFD and moves that ref; the Rust refuses the ref.
  { what: "a push naming a ref that is not UTF-8", service: "push", lines: [command(Buffer.from("refs/heads/\xff", "latin1")), "F"], git: "ok refs/heads/\xff", ts: "ok refs/heads/\xef\xbf\xbd", rust: "ng refs/heads/\xff ref name is not UTF-8" },
  { what: "a push making a ref of one part under refs/", service: "push", lines: [command("refs/x"), "F"], git: "ng refs/x funny refname", ts: "ok refs/x", rust: "ng refs/x invalid ref name" },
  // Protocol v2.
  { what: "a pkt-line of 65,530 bytes, over the 65,523 git reads", service: "v2", lines: ["command=ls-refs\n", "D", `ref-prefix ${"a".repeat(65_515)}\n`, "F"], git: "refused", ts: "listed nothing", rust: "refused" },
  { what: "a capability grove does not advertise", service: "v2", lines: ["command=ls-refs\n", "bogus\n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused" },
  // git takes deepen, which it advertises; it refuses an argument it does not know (bogus), as the Rust does.
  { what: "an argument ls-refs does not take", service: "v2", lines: ["command=ls-refs\n", "D", "bogus\n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused", also: [[["command=ls-refs\n", "D", "want $C\n", "F"], "refused"], [["command=ls-refs\n", "D", "\n", "F"], "refused"]] },
  { what: "an argument grove does not take: deepen", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "deepen 1\n", "done\n", "F"], git: "a pack", ts: "a pack", rust: "refused" },
  { what: "two commands", service: "v2", lines: ["command=fetch\n", "command=ls-refs\n", "F"], git: "refused", ts: "NAK", rust: "refused" },
  { what: "a flush alone", service: "v2", lines: ["F"], git: "nothing", ts: "refused", rust: "nothing" },
  { what: "another object format", service: "v2", lines: ["command=ls-refs\n", "object-format=sha256\n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused" },
  { what: "a second delim", service: "v2", lines: ["command=ls-refs\n", "D", "peel\n", "D", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused" },
  { what: "a request that ends without its flush", service: "v2", lines: ["command=ls-refs\n", "D", "peel\n"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused" },
  // git takes one newline off a line and nothing else; the TypeScript trims it.
  { what: "an argument with a space at its end", service: "v2", lines: ["command=ls-refs\n", "D", "peel \n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused", also: [[["command=ls-refs\n", "D", " peel\n", "F"], "refused"], [["command=ls-refs\n", "D", "peel\n\n", "F"], "refused"]] },
  { what: "a fetch argument with a space at its start or end", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "done \n", "F"], git: "refused", ts: "a pack", rust: "refused", also: [[["command=fetch\n", "D", " want $C\n", "done\n", "F"], "refused"], [["command=fetch\n", "D", "want $C\n", "thin-pack\t\n", "done\n", "F"], "refused"]] },
  { what: "a command with a space at its start or end", service: "v2", lines: ["command=ls-refs \n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused", also: [[[" command=ls-refs\n", "F"], "refused"]] },
  // A ref-prefix keeps what follows "ref-prefix ", a space too, and lists the refs that start with it: none.
  { what: "a ref-prefix with a space at its end", service: "v2", lines: ["command=ls-refs\n", "D", "ref-prefix refs/heads/ \n", "F"], git: "listed nothing", ts: "listed refs/heads/main", rust: "listed nothing" },
  // An empty prefix starts every name; the TypeScript trims it to "ref-prefix", and reads no prefix.
  { what: "an empty ref-prefix beside another", service: "v2", lines: ["command=ls-refs\n", "D", "ref-prefix refs/heads/\n", "ref-prefix \n", "F"], git: "listed HEAD refs/heads/main", ts: "listed refs/heads/main", rust: "listed HEAD refs/heads/main" },
  // git and the Rust compare a prefix's bytes; the TypeScript decodes 0xff as U+FFFD, and finds the branch named so.
  { what: "a ref-prefix that is not UTF-8, beside a ref named U+FFFD", service: "v2", lines: ["command=ls-refs\n", "D", latin1("ref-prefix refs/heads/\xff\n"), "F"], git: "listed nothing", ts: "listed refs/heads/\u00ef\u00bf\u00bd", rust: "listed nothing", odd: true },
  // git holds a line as a C string: done\0y is done.
  { what: "a line with a NUL in it", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "done\0y\n", "F"], git: "a pack", ts: "NAK", rust: "a pack" },
  { what: "an ls-refs argument with a NUL in it", service: "v2", lines: ["command=ls-refs\n", "D", "ref-prefix refs/heads/\0x\n", "F"], git: "listed refs/heads/main", ts: "listed nothing", rust: "listed refs/heads/main" },
  { what: "a command with a NUL in it", service: "v2", lines: ["command=ls-refs\0y\n", "F"], git: "listed HEAD refs/heads/main", ts: "refused", rust: "listed HEAD refs/heads/main" },
  { what: "a want in uppercase", service: "v2", lines: ["command=fetch\n", "D", "want $U\n", "done\n", "F"], git: "a pack", ts: "refused", rust: "a pack" },
  // Both refuse it: the Rust as it reads it, the TypeScript as it plans the pack ("not an object id").
  { what: "a want that is not an id", service: "v2", lines: ["command=fetch\n", "D", "want x\n", "done\n", "F"], git: "refused", ts: "refused", rust: "refused" },
  // The TypeScript refuses a have that is not 40 lowercase hex digits as it looks for it (repo.have).
  { what: "a have in uppercase", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "have $U\n", "F"], git: "a pack", ts: "refused", rust: "a pack", also: [[["command=fetch\n", "D", "want $C\n", "have $U\n", "done\n", "F"], "a pack"]] },
  { what: "a have with bytes after its id", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "have $C0\n", "F"], git: "a pack", ts: "refused", rust: "a pack", also: [[["command=fetch\n", "D", "want $C\n", "have $C\0x\n", "F"], "a pack"]] },
  { what: "a have that is not an id", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "have x\n", "done\n", "F"], git: "refused", ts: "refused", rust: "refused" },
  // Protocol v0.
  { what: "v0: haves that end without a flush or done", service: "v0", lines: ["want $C\n", "F", `have ${"1".repeat(40)}\n`], git: "refused", ts: "NAK", rust: "refused" },
  { what: "v0: a negotiation line that is no have", service: "v0", lines: ["want $C\n", "F", "bogus\n", "F"], git: "refused", ts: "NAK", rust: "refused" },
  // git takes a shallow line, which it advertises; it refuses one it does not know (bogus), as the Rust does.
  { what: "v0: a shallow line among the wants", service: "v0", lines: ["want $C\n", "shallow $C\n", "F", "done\n"], git: "a raw pack", ts: "a raw pack", rust: "refused" },
  { what: "v0: side-band asked for on a later want", service: "v0", lines: ["want $C\n", "want $C side-band-64k\n", "F", "done\n"], git: "a pack in side-band", ts: "a raw pack", rust: "a pack in side-band" },
  { what: "v0: no want", service: "v0", lines: ["F", "done\n"], git: "nothing", ts: "a raw pack", rust: "NAK" },
  { what: "v0: a want in uppercase", service: "v0", lines: ["want $U\n", "F", "done\n"], git: "a raw pack", ts: "refused", rust: "a raw pack" },
  // git reads the 40 digits of an id and takes what follows as the capabilities, a space before them or not.
  { what: "v0: a want with bytes after its id", service: "v0", lines: ["want $C0\n", "F", "done\n"], git: "a raw pack", ts: "refused", rust: "a raw pack", also: [[["want $Cside-band-64k\n", "F", "done\n"], "a pack in side-band"], [["want $C\tside-band-64k\n", "F", "done\n"], "a pack in side-band"]] },
  { what: "v0: a want that is not an id", service: "v0", lines: ["want x\n", "F", "done\n"], git: "refused", ts: "refused", rust: "refused" },
  { what: "v0: wants that end without their flush", service: "v0", lines: ["want $C\n"], git: "refused", ts: "NAK", rust: "refused" },
  // git ends a capability at its four spaces; the TypeScript trims JavaScript's (a vertical tab, U+00A0) off the line first.
  { what: "v0: a want line JavaScript trims and git does not", service: "v0", lines: ["want $C ofs-delta side-band-64k\v\n", "F", "done\n"], git: "a raw pack", ts: "a pack in side-band", rust: "a raw pack", also: [[[" want $C\n", "F", "done\n"], "refused"]] },
  { what: "v0: a want line with a NUL in it", service: "v0", lines: ["want $C side-band-64k\0x\n", "F", "done\n"], git: "a pack in side-band", ts: "a raw pack", rust: "a pack in side-band", also: [[["want $C\0 side-band-64k\n", "F", "done\n"], "a raw pack"]] },
  // git's parse_feature_value: a capability's name ends at a space, a tab, its end or an =.
  { what: "v0: a capability with a value, or after a tab", service: "v0", lines: ["want $C side-band-64k=1\n", "F", "done\n"], git: "a pack in side-band", ts: "a raw pack", rust: "a pack in side-band", also: [[["want $C ofs-delta\tside-band-64k\n", "F", "done\n"], "a pack in side-band"]] },
  { what: "v0: done with a space at its start or end", service: "v0", lines: ["want $C\n", "F", "done \n"], git: "refused", ts: "a raw pack", rust: "refused", also: [[["want $C\n", "F", " done\n"], "refused"]] },
  { what: "v0: done with a NUL in it", service: "v0", lines: ["want $C\n", "F", "done\0y\n"], git: "a raw pack", ts: "NAK", rust: "a raw pack" },
  { what: "v0: a have that is not an id", service: "v0", lines: ["want $C\n", "F", "have x\n", "done\n"], git: "refused", ts: "a raw pack", rust: "refused" },
  // git reads a delim as it reads a flush: here the wants' end. The Rust refuses it, the TypeScript reads no flush, and no done.
  { what: "v0: a delim, which git reads as a flush", service: "v0", lines: ["want $C\n", "D", "done\n"], git: "a raw pack", ts: "NAK", rust: "refused" },
];

describe("requests the TypeScript and the Rust read differently, through gitHttp beside git's verdict", () => {
  const git = new Git();
  // The same commit, for the pushes git is sent: they make refs, which would be listed to the fetches.
  const pushed = new Git();
  // A repository with a branch named U+FFFD too, for the one case that needs it.
  const odd = new Git();
  // The pushes' refs in a repository of their own, so that a fetch's ls-refs lists main alone.
  let fetching: Repository;
  let pushing: Repository;
  let oddRepo: Repository;
  let commit = "";

  before(async () => {
    commit = git.commit("one");
    // Refs kept in a table: a Mac's filesystem refuses a file name that is not UTF-8, which git's
    // own check takes (requests_git.rs).
    git.run("refs", "migrate", "--ref-format=reftable");
    assert.equal(pushed.commit("one"), commit);
    pushed.run("refs", "migrate", "--ref-format=reftable");
    fetching = await newRepo();
    pushing = await newRepo();
    await push(git, fetching, ["main"]);
    await push(git, pushing, ["main"]);
    odd.commit("one");
    odd.run("refs", "migrate", "--ref-format=reftable");
    odd.run("branch", "\ufffd");
    oddRepo = await newRepo();
    await push(odd, oddRepo, ["main", "\ufffd=main"]);
  });

  after(() => {
    for (const g of [git, pushed, odd]) g.remove();
  });

  for (const c of CASES) {
    it(`${c.what}: git's answer is "${c.git}"; the TypeScript's "${c.ts}", the Rust's "${c.rust}"`, async () => {
      const sent = (lines: (string | Buffer)[]) => {
        const request = body(lines, commit);

        // A push that names a commit both hold sends an empty pack.
        return c.service === "push" && lines.includes("F") ? Buffer.concat([request, git.bytes(Buffer.alloc(0), "pack-objects", "--stdout", "-q")]) : request;
      };

      const repo = c.odd ? oddRepo : c.service === "push" ? pushing : fetching;
      const dir = (c.odd ? odd : c.service === "push" ? pushed : git).dir;
      const also = (c.also ?? []).map(([lines]) => gitVerdict(dir, c.service, sent(lines)));

      assert.deepEqual(
        { git: gitVerdict(dir, c.service, sent(c.lines)), also, grove: await groveVerdict(repo, c.service, sent(c.lines)) },
        { git: c.git, also: (c.also ?? []).map(([, verdict]) => verdict), grove: RUST ? c.rust : c.ts },
      );
    });
  }

  it("names 47 requests", () => assert.equal(CASES.length, 47));
});

const addonBuilt = existsSync(new URL("../../../crates/format-napi/grove-format.node", import.meta.url));
const addon = addonBuilt ? await import("grove-format-napi") : undefined;
const needsAddon = addonBuilt ? false : "the addon is not built: run scripts/build-addon.sh";

/** The rows of the table that a reading of a request can reach: all of CASES', and limits.test.ts's, but for a ref of one part under refs/, which validRefName decides. */
const ROWS = [...CASES.map((c) => c.what), "a want of 60,000 hex digits, a commit's id first"].filter((r) => r !== "a push making a ref of one part under refs/").toSorted();

/** The ref names an ls-refs' prefixes are asked about. */
const NAMES = ["HEAD", "refs/heads/main", "refs/heads/x", "refs/tags/v1", "refs/heads/\ufffd", "refs/notes/n"];

describe("every change the grammar makes to a request git sends, read by the TypeScript and the Rust", { skip: needsAddon }, () => {
  /** Whether the two read `c` differently, in what they read or what they charged, as both reads it with the store's meters. */
  const differs = (c: Changed) => {
    if (!addon) return false;

    const differences = new Differences(() => {});
    const read = bothRequests(addon, differences);

    try {
      if (c.kind === "push") read.readPush(c.body, pushMeter(), 1 << 20);
      else if (c.kind === "v0") read.readFetchV1(c.body, fetchMeter());
      else {
        const v2 = read.readFetchV2(c.body, fetchMeter());

        if (v2.command === "ls-refs") v2.prefixes.wanted(NAMES);
      }
    } catch {
      // A refusal is an answer: whether the other refused too is what `differences` counts.
    }

    return differences.count > 0;
  };

  it("is read alike, or differently in a way a row of the table names: 7,153 requests, 4,791 read differently, in the 47 rows", () => {
    const seen = new Map<string, number>();
    let [requests, different] = [0, 0];
    const unnamed: string[] = [];

    for (const base of BASES) {
      for (const c of changes(base)) {
        requests += 1;

        if (!differs(c)) continue;

        different += 1;

        const row = rowOf(c);

        if (row === undefined) unnamed.push(`${c.kind}, ${c.base}: ${c.line}, ${c.change}`);
        else seen.set(row, (seen.get(row) ?? 0) + 1);
      }
    }

    assert.deepEqual({ requests, different, unnamed, rows: [...seen.keys()].toSorted() }, { requests: 7153, different: 4791, unnamed: [], rows: ROWS });
  });

  it("with a second change, is read differently only where one of the two changes is named by a row: 4,000 pairs drawn, the same each run, 2,411 of them read differently", () => {
    // mulberry32, seeded: the same pairs each run.
    let state = 0x9e3779b9;

    const random = () => {
      state = (state + 0x6d2b79f5) | 0;

      let t = Math.imul(state ^ (state >>> 15), 1 | state);

      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };

    const pick = <T>(all: T[]): T | undefined => all[Math.floor(random() * all.length)];
    // Not the flush alone: what one change makes of it, the other bases are.
    const bases = BASES.filter((b) => b.base !== "the end");
    const firsts = bases.map((base) => [...changes(base)].filter((c) => c.lines !== undefined));
    const unnamed: string[] = [];
    let different = 0;

    for (let n = 0; n < 4000; n++) {
      const i = Math.floor(random() * bases.length);
      const base = bases[i];
      const first = pick(firsts[i] ?? []);

      if (base === undefined || first?.lines === undefined) continue;

      const changed: Request = { ...base, lines: first.lines };
      const second = pick([...changes(changed)]);

      if (second === undefined || !differs(second)) continue;

      different += 1;

      if (rowOf(first) === undefined && rowOf(second) === undefined) unnamed.push(`${base.kind}, ${base.base}: ${first.line}, ${first.change}; then ${second.line}, ${second.change}`);
    }

    assert.deepEqual({ unnamed, different }, { unnamed: [], different: 2411 });
  });
});
