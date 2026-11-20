// The requests a client can send that the TypeScript and the Rust read differently
// (crates/format/tests/requests_git.rs names them, with git's verdicts), each sent through gitHttp
// beside git's verdict: the same bytes handed to `git upload-pack --stateless-rpc` (under protocol
// v2 or v0) or `git receive-pack --stateless-rpc`, in a repository of the same commit. Under
// GROVE_FORMAT=both each is one of the differences docs/development.md lists in its table, but
// for "a want of more than 40 hex digits", which limits.test.ts sends (it is the ERR line's test).
// Then the evidence that the list covers what the grammar reaches: every change request-grammar.ts
// makes to a request git sends, and pairs of them, read by both, each read differently named by a
// row from the change and differing only in what that row lets differ, and each named one read
// differently.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { readFetchV1, readFetchV2, readPush } from "../src/format/request.js";
import { type Requests, modeOf, rustRequests } from "../src/format/switch.js";
import { gitHttp } from "../src/git-http.js";
import { fetchMeter, pushMeter } from "../src/meter.js";
import type { Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { BASES, type Changed, ROWS, type Request, SHALLOW, changes, rowOf, withoutShallowLine } from "./request-grammar.js";
import { newRepo, push } from "./repos.js";

const RUST = modeOf(process.env.GROVE_FORMAT) !== "ts";

const ZERO = "0".repeat(40);

type Service = "v2" | "v0" | "push";

/** A request's bytes as they are, not a pkt-line. */
class Raw {
  constructor(readonly raw: string) {}
}

type Sent = string | Buffer | Raw;

/** `lines` as pkt-lines: `F` a flush, `D` a delim, `R` a response end (0002), `$C` in a line the commit's id, `$U` it in uppercase. A string is UTF-8, a Buffer its bytes, a Raw its bytes as they are. */
function body(lines: Sent[], commit: string): Buffer {
  const pkt = (b: Buffer) => Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), b]);

  return Buffer.concat(lines.map((l) => {
    if (l instanceof Raw) return Buffer.from(l.raw, "latin1");

    if (l === "F") return Buffer.from("0000");

    if (l === "D") return Buffer.from("0001");

    if (l === "R") return Buffer.from("0002");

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
 * acknowledgments), git's NAK, or the refs an ls-refs lists. A refusal is the caller's to name.
 * Under v0 git ACKs each have it holds, and grove, which does not negotiate under v0, NAKs every
 * one: either is NAK here, the negotiation's answer.
 */
function fetched(answer: Buffer): string {
  if (answer.length === 0) return "nothing";

  let p = 0;

  for (; p + 4 <= answer.length;) {
    const len = Number.parseInt(answer.subarray(p, p + 4).toString("latin1"), 16);

    if (!/^(ACK [0-9a-f]{40}( [a-z]+)?|NAK)\n$/.test(answer.subarray(p + 4, p + len).toString("latin1"))) break;

    p += len;
  }

  if (p > 0) return p === answer.length ? "NAK" : answer.subarray(p, p + 4).toString("latin1") === "PACK" ? "a raw pack" : "a pack in side-band";

  const lines = linesOf(answer);

  if (lines.includes("packfile")) return "a pack";

  if (lines.includes("NAK")) return "NAK";

  return `listed ${lines.filter((l) => l !== "flush").map((l) => l.split(" ")[1]).join(" ") || "nothing"}`;
}

/** What a push's report comes to: each ref's ok or ng, its name in latin1. */
const reported = (answer: Buffer) => linesOf(answer).filter((l) => l.startsWith("ok ") || l.startsWith("ng ")).join("; ");

/** git's verdict: what its server answered, or "refused" if it died (exit status 128), or hit a BUG, which aborts it, as git refuses a request. */
export function gitVerdict(dir: string, service: Service, request: Buffer): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

  if (service === "v2") env.GIT_PROTOCOL = "version=2";

  const args = service === "push" ? ["receive-pack", "--stateless-rpc", "."] : ["upload-pack", "--stateless-rpc", "."];
  const out = spawnSync("git", args, { cwd: dir, env, input: request, maxBuffer: 64 << 20 });
  const bug = out.status === null && out.stderr.toString().startsWith("BUG: ");

  assert.ok(out.status === 0 || out.status === 128 || bug, `git exited ${String(out.status)} (${String(out.signal)}): ${out.stderr.toString()}`);

  if (out.status !== 0) return "refused";

  return service === "push" ? reported(out.stdout) : fetched(out.stdout);
}

/** grove's verdict: what gitHttp answered, or "refused" for a status other than 200 or git's ERR line. */
export async function groveVerdict(repo: Repository, service: Service, request: Buffer): Promise<string> {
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
  lines: Sent[];
  git: string;
  ts: string;
  rust: string;
  also?: [Sent[], string][];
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
  // git's read_head_info ends the commands at any packet that is not a line; the TypeScript reads the delim as a line, and refuses it.
  { what: "a push whose commands end at a delim", service: "push", lines: [command("refs/heads/delim"), "D"], git: "ok refs/heads/delim", ts: "refused", rust: "ok refs/heads/delim", also: [[[command("refs/heads/response-end"), "R"], "ok refs/heads/response-end"]] },
  // Protocol v2.
  { what: "a pkt-line of 65,530 bytes, over the 65,523 git reads", service: "v2", lines: ["command=ls-refs\n", "D", `ref-prefix ${"a".repeat(65_515)}\n`, "F"], git: "refused", ts: "listed nothing", rust: "refused" },
  { what: "a capability grove does not advertise", service: "v2", lines: ["command=ls-refs\n", "bogus\n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused" },
  // git takes deepen, which it advertises; it refuses an argument it does not know (bogus), as the Rust does.
  { what: "an argument ls-refs does not take", service: "v2", lines: ["command=ls-refs\n", "D", "bogus\n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused", also: [[["command=ls-refs\n", "D", "want $C\n", "F"], "refused"], [["command=ls-refs\n", "D", "\n", "F"], "refused"]] },
  { what: "an argument grove does not take: deepen", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "deepen 1\n", "done\n", "F"], git: "a pack", ts: "a pack", rust: "refused" },
  { what: "two commands", service: "v2", lines: ["command=fetch\n", "command=ls-refs\n", "F"], git: "refused", ts: "NAK", rust: "refused" },
  // git peeks for a request allowing the input to end: no request, or a first packet cut short, it answers as a flush alone.
  { what: "a flush alone", service: "v2", lines: ["F"], git: "nothing", ts: "refused", rust: "nothing", also: [[[], "nothing"], [[new Raw("0014command=ls")], "nothing"]] },
  // In the head git's server hits a BUG ("unexpected response end packet"); the TypeScript reads 0002 as a delim.
  { what: "a response end in the head", service: "v2", lines: ["command=ls-refs\n", "R", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused", also: [[["R", "command=ls-refs\n", "F"], "refused"]] },
  // git keeps the last object format named: sha256 then sha1 it reads, as the TypeScript and the Rust do (not a difference).
  { what: "another object format", service: "v2", lines: ["command=ls-refs\n", "object-format=sha256\n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused", also: [[["command=ls-refs\n", "object-format=sha1\n", "object-format=sha256\n", "F"], "refused"]] },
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
  { what: "v0: no want", service: "v0", lines: ["F", "done\n"], git: "nothing", ts: "a raw pack", rust: "nothing" },
  // git peeks for a negotiation allowing the input to end: none, or a first packet cut short, and it answers nothing.
  { what: "v0: wants and their flush, then nothing", service: "v0", lines: ["want $C\n", "F"], git: "nothing", ts: "NAK", rust: "nothing", also: [[["want $C\n", "F", new Raw("0009do")], "nothing"]] },
  // git reads nothing after done; the TypeScript reads on to a flush, and refuses what is no pkt-line.
  { what: "v0: lines after done", service: "v0", lines: ["want $C\n", "F", "done\n", new Raw("0003")], git: "a raw pack", ts: "refused", rust: "a raw pack", also: [[["want $C\n", "F", "done\n", new Raw("zzzz")], "a raw pack"]] },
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
  // git reads a delim, or 0002, as it reads a flush: here the wants' end, and the Rust as git. The TypeScript reads no flush, and no done.
  { what: "v0: a delim, which git reads as a flush", service: "v0", lines: ["want $C\n", "D", "done\n"], git: "a raw pack", ts: "NAK", rust: "a raw pack", also: [[["want $C\n", "R", "done\n"], "a raw pack"], [["want $C\n", "F", `have ${"1".repeat(40)}\n`, "D"], "NAK"]] },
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
      const sent = (lines: Sent[]) => {
        const request = body(lines, commit);
        const ended = lines.some((l) => l === "F" || l === "D" || l === "R");

        // A push that names a commit both hold sends an empty pack, after its commands' end.
        return c.service === "push" && ended ? Buffer.concat([request, git.bytes(Buffer.alloc(0), "pack-objects", "--stdout", "-q")]) : request;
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

  it("names 51 requests", () => assert.equal(CASES.length, 51));
});

const addonBuilt = existsSync(new URL("../../../crates/format-napi/grove-format.node", import.meta.url));
const addon = addonBuilt ? await import("grove-format-napi") : undefined;
const needsAddon = addonBuilt ? false : "the addon is not built: run scripts/build-addon.sh";

/** The rows of the table that a reading of a request can reach: all of CASES', and limits.test.ts's, but for a ref of one part under refs/, which validRefName decides. */
const NAMED = [...CASES.map((c) => c.what), "a want of 60,000 hex digits, a commit's id first"].filter((r) => r !== "a push making a ref of one part under refs/").toSorted();

/** The ref names an ls-refs' prefixes are asked about. */
const NAMES = ["HEAD", "refs/heads/main", "refs/heads/x", "refs/tags/v1", "refs/heads/\ufffd", "refs/notes/n"];

/** What one implementation made of a request: read, refused for the input or for a limit; the fields it read, each as text; and what it charged its meter. */
/** What a reading read, field by field, as text. */
type Fields = Record<string, string>;

interface Reading {
  outcome: "read" | "refused" | "limit";
  fields: Fields;
  items: number;
  bytes: number;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** `body`, a request of `kind`, read by `readers` within the meter the store gives it. */
function reading(readers: Requests, kind: Changed["kind"], body: Buffer): Reading {
  const meter = kind === "push" ? pushMeter() : fetchMeter();
  const [items, bytes] = [meter.left("items"), meter.left("bytes")];
  const charged = (r: Omit<Reading, "items" | "bytes">): Reading => ({ ...r, items: items - meter.left("items"), bytes: bytes - meter.left("bytes") });

  try {
    if (kind === "push") {
      const p = readers.readPush(body, meter, 1 << 20);

      return charged({ outcome: "read", fields: { commands: p.commands.map((x) => `${x.old} ${x.new} ${hex(x.name)} ${JSON.stringify(x.text)}`).join("; "), end: String(p.end) } });
    }

    if (kind === "v0") {
      const f = readers.readFetchV1(body, meter);

      return charged({ outcome: "read", fields: { wants: f.wants.join(" "), negotiation: f.negotiation, "ofs-delta": String(f.ofsDelta), framing: JSON.stringify(f.framing) } });
    }

    const f = readers.readFetchV2(body, meter);

    if (f.command === "fetch") return charged({ outcome: "read", fields: { command: f.command, wants: f.wants.join(" "), haves: f.haves.join(" "), done: String(f.done), "ofs-delta": String(f.ofsDelta), "thin-pack": String(f.thinPack), "include-tag": String(f.includeTag) } });

    if (f.command === "ls-refs") return charged({ outcome: "read", fields: { command: f.command, peel: String(f.peel), symrefs: String(f.symrefs), unborn: String(f.unborn), prefixes: f.prefixes.wanted(NAMES).join(",") } });

    return charged({ outcome: "read", fields: { command: f.command } });
  } catch (e) {
    return charged({ outcome: e instanceof LimitError ? "limit" : "refused", fields: {} });
  }
}

/** The TypeScript's readings, and the Rust's, as `rust` reads requests. */
const typescript: Requests = { readPush, readFetchV1, readFetchV2 };
const rust = (): Requests => (addon ? rustRequests(addon) : typescript);

/** What differs between two readings: their outcomes (`<the TypeScript's>/<the Rust's>`), else each field both read differently; and `charges`. */
function differing(ts: Reading, rs: Reading): string[] {
  const out: string[] = [];

  if (ts.outcome !== rs.outcome) out.push(`${ts.outcome}/${rs.outcome}`);
  else for (const k of new Set([...Object.keys(ts.fields), ...Object.keys(rs.fields)])) if (ts.fields[k] !== rs.fields[k]) out.push(k);

  if (ts.items !== rs.items || ts.bytes !== rs.bytes) out.push("charges");

  return out;
}

/** What of `aspects` none of `rows` lets differ. */
function unallowed(aspects: string[], rows: string[]): string[] {
  const allowed = (a: string) => rows.some((r) => {
    const row = ROWS.get(r);

    return row !== undefined && (a === "charges" ? row.charges === true : [...(row.outcomes ?? []), ...(row.fields ?? [])].includes(a));
  });

  return aspects.filter((a) => !allowed(a));
}

/** The shallow line's pkt-line: the Rust counts it, one item and its bytes, and reads past it. */
const SHALLOW_BYTES = SHALLOW.length + 4;

/**
 * What is wrong with the Rust's reading of a push whose first line is the shallow push's, against
 * its reading of the same push without it: anything but the same outcome and fields, the pack 53
 * bytes later, and one line and 53 bytes more charged; and the TypeScript reading it at all.
 */
function shallowWrong(kind: Changed["kind"], body: Buffer, without: Buffer): string[] {
  const ts = reading(typescript, kind, body);
  const [own, alone] = [reading(rust(), kind, body), reading(rust(), kind, without)];
  const expected = { ...alone, fields: alone.outcome === "read" ? { ...alone.fields, end: String(Number(alone.fields.end) + SHALLOW_BYTES) } : {}, items: alone.items + 1, bytes: alone.bytes + SHALLOW_BYTES };
  const wrong = differing(expected, own).map((a) => `the Rust: ${a}`);

  return ts.outcome === "read" ? [...wrong, "the TypeScript read it"] : wrong;
}

/** Each change the grammar makes to each base, and what differs when both read it. */
const singles = () =>
  BASES.flatMap((base) =>
    [...changes(base)].map((c) => {
      const [ts, rs] = [reading(typescript, c.kind, c.body), reading(rust(), c.kind, c.body)];

      return { c, ts, rs, differs: differing(ts, rs) };
    }),
  );

/** The fields of `differs` in which the Rust's reading is not the TypeScript's in lowercase. */
const notCaseAlone = (differs: string[], ts: Reading, rs: Reading) => differs.filter((k) => ts.fields[k]?.toLowerCase() !== rs.fields[k]);

const keyOf = (c: Changed) => `${c.kind}, ${c.base}: ${c.section}, ${c.line} ${JSON.stringify(c.text)}, ${c.change}`;

/** A change by the kind of line it changes and what it is, not by its base, that line's bytes or its index: a second change is named so, on lines the first changed, moved or put there. */
const kindOf = (c: Changed) => `${c.kind}: ${c.section}, ${c.line}, ${c.change.replace(/^line \d+/, "line N")}`;

/**
 * The pairs drawn whose difference neither change's row covers, each with why: the two changes
 * together make a request neither makes alone.
 */
const PAIRS_UNNAMED = new Map([
  // A want put where the first was, before it: the TypeScript reads the capabilities of the first line alone, as "v0: side-band asked for on a later want" says; a want put in a line's place alone is no such change.
  [`v0, a fetch: wants, first want "want 1234567890abcdef1234567890abcdef12345678 side-band ofs-delta\\n", "agent\\n" before it; then want "agent\\n", "want 1234567890abcdef1234567890abcdef12345678\\n" in its place`, "v0: side-band asked for on a later want"],
  // A have before done, then done dropped: haves that end without a flush or done, which neither change makes alone.
  [`v0, a clone: negotiation, done "done\\n", "have abcdef1234567890abcdef1234567890abcdef12\\n" before it; then end "", the last line dropped`, "v0: haves that end without a flush or done"],
]);

describe("every change the grammar makes to a request git sends, read by the TypeScript and the Rust", { skip: needsAddon }, () => {
  const read = singles();
  // The kinds of change some change of which, made alone to its base, is read differently.
  const differsAlone = new Set(read.filter((r) => r.differs.length > 0).map((r) => kindOf(r.c)));

  it("names each row a reading reaches, and says what it lets differ", () => assert.deepEqual([...ROWS.keys()].toSorted(), NAMED));

  it("is read differently exactly where a row names the change, and then only in what the row lets differ: 7,166 changes, 325 judged without the shallow line, 4,758 of the rest read differently, in the 51 rows", () => {
    const seen = new Set<string>();
    let [different, shallow] = [0, 0];
    const wrong: string[] = [];

    for (const { c, ts, rs, differs } of read) {
      const key = keyOf(c);
      const without = withoutShallowLine(c);

      if (without !== undefined) {
        shallow += 1;

        for (const w of shallowWrong(c.kind, c.body, without)) wrong.push(`${key}: ${w}`);

        continue;
      }

      const row = rowOf(c);

      if (differs.length > 0) different += 1;

      if (row !== undefined) seen.add(row);

      if (differs.length > 0 && row === undefined) wrong.push(`${key}: differs in ${differs.join(", ")}, and no row names it`);
      else if (differs.length === 0 && row !== undefined) wrong.push(`${key}: named "${row}", and not read differently`);
      else if (row !== undefined) for (const a of unallowed(differs, [row])) wrong.push(`${key}: differs in ${a}, which "${row}" does not let differ`);

      // A row that lets a field differ lets it differ in any value, but for these, whose one difference is the case of an id.
      if (row !== undefined && ROWS.get(row)?.caseAlone === true) for (const k of notCaseAlone(differs, ts, rs)) wrong.push(`${key}: ${k} differs in more than its case`);
    }

    assert.deepEqual({ changes: read.length, shallow, different, wrong, rows: [...seen].toSorted() }, { changes: 7166, shallow: 325, different: 4758, wrong: [], rows: NAMED });
  });

  it("with a second change, is read differently only in what the rows of the changes that differ alone let differ: 4,000 pairs drawn, the same each run, 202 judged without the shallow line, 2,420 of the rest read differently, 2 of them named for the pair", () => {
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
    const wrong: string[] = [];
    const seenUnnamed: string[] = [];
    let [pairs, different, shallow, excused] = [0, 0, 0, 0];

    for (let n = 0; n < 4000; n++) {
      const i = Math.floor(random() * bases.length);
      const base = bases[i];
      const first = pick(firsts[i] ?? []);

      if (base === undefined || first?.lines === undefined) continue;

      const changed: Request = { ...base, lines: first.lines };
      const second = pick([...changes(changed)]);

      if (second === undefined) continue;

      pairs += 1;

      const what = `${keyOf(first)}; then ${second.line} ${JSON.stringify(second.text)}, ${second.change}`;
      const without = withoutShallowLine(second);

      if (without !== undefined) {
        shallow += 1;

        for (const w of shallowWrong(second.kind, second.body, without)) wrong.push(`${what}: ${w}`);

        continue;
      }

      const differs = differing(reading(typescript, second.kind, second.body), reading(rust(), second.kind, second.body));

      if (differs.length === 0) continue;

      different += 1;

      // The rows of the two changes, each where a change of its kind, made alone to the base, is read differently.
      const rows = [first, second].flatMap((c) => {
        const row = rowOf(c);

        return row !== undefined && differsAlone.has(kindOf(c)) ? [row] : [];
      });

      const left = unallowed(differs, rows);

      const unnamed = PAIRS_UNNAMED.get(what);

      if (unnamed !== undefined) {
        seenUnnamed.push(what);

        for (const a of unallowed(differs, [unnamed])) wrong.push(`${what}: differs in ${a}, which "${unnamed}" does not let differ`);
      } else if (rows.length === 0) wrong.push(`${what}: differs in ${differs.join(", ")}, and neither change is named and read differently alone`);
      else if (left.length > 0) wrong.push(`${what}: differs in ${left.join(", ")}, which ${rows.map((r) => `"${r}"`).join(" and ")} do not let differ`);
      else excused += 1;
    }

    assert.deepEqual({ pairs, shallow, different, excused, wrong, unnamed: seenUnnamed.toSorted() }, { pairs: 4000, shallow: 202, different: 2420, excused: 2418, wrong: [], unnamed: [...PAIRS_UNNAMED.keys()].toSorted() });
  });
});

/** The grammar's ids, and the ids of a real repository put in their place: the change's line made with them, in their case. */
function realIds(body: Buffer, ids: [string, string][]): Buffer {
  const forms = (id: string) => [id, id.toUpperCase(), id.slice(0, 20).toUpperCase() + id.slice(20), `g${id.slice(1)}`, id.slice(0, 39)];
  const swaps = ids.flatMap(([fake, real]) => forms(fake).map((f, i): [string, string] => [f, forms(real)[i] ?? real]));
  const pattern = new RegExp(swaps.map(([f]) => f).toSorted((a, b) => b.length - a.length).join("|"), "g");
  const by = new Map(swaps);

  return Buffer.from(body.toString("latin1").replace(pattern, (f) => by.get(f) ?? f), "latin1");
}

/** A push's report as git and grove both give it: each ref's ok, or ng without the reason, whose words differ. */
const refsOnly = (verdict: string) => verdict.replace(/(^|; )ng (\S+)[^;]*/g, "$1ng $2");

/** Where the Rust refuses what git takes, as the table says (grove does not advertise it, or cannot key it): a fetch's deepen, wait-for-done, a server option, a v0 shallow line, a ref name that is not UTF-8. */
const GROVE_REFUSES = new Set(["an argument grove does not take: deepen", "v0: a shallow line among the wants", "a capability grove does not advertise", "a push naming a ref that is not UTF-8"]);

/**
 * Where grove's store answers a push otherwise than git, in every mode, for what it does not
 * advertise: an atomic push, which git advertises and acts on (one ref refused, every ref
 * refused), and grove ignores; and a push whose first command asks for no report-status, which
 * git answers with no report, and grove reports. A client git's advertisement drives sends
 * neither to grove.
 */
function groveIgnores(c: Changed): string | undefined {
  const caps = /^capabilities (".*")$/.exec(c.change)?.[1];
  const asked: string | undefined = caps === undefined ? undefined : JSON.parse(caps);

  if (asked === "atomic") return "an atomic push";

  return c.line === "command" && asked !== undefined && !asked.split(/[ \0]/).includes("report-status") ? "no report-status asked" : undefined;
}

/** Whether a verdict is a refusal: of the request, or of a ref it names. */
const refuses = (verdict: string) => verdict === "refused" || verdict.includes("ng ");

describe("a sample of the grammar's requests, a real repository's ids in them, judged by git and answered by the store under rust", { skip: needsAddon || (modeOf(process.env.GROVE_FORMAT) === "rust" ? false : "run under GROVE_FORMAT=rust: under both, its requests would be differences") }, () => {
  const git = new Git();
  let fetching: Repository;
  let [first, tip] = ["", ""];

  before(async () => {
    first = git.commit("one");
    tip = git.commit("two");
    // Refs kept in a table: a Mac's filesystem refuses a file name that is not UTF-8 (requests_git.rs).
    git.run("refs", "migrate", "--ref-format=reftable");
    fetching = await newRepo();
    await push(git, fetching, ["main"]);
  });

  after(() => git.remove());

  it("answers as git does, but where grove refuses what it does not advertise or cannot key, or ignores what it does not advertise: every 23rd of the 7,166 changes, 312 requests, 10 of them so", async () => {
    const sample = BASES.flatMap((base) => [...changes(base)]).filter((_, i) => i % 23 === 0);
    const pack = git.bytes(Buffer.alloc(0), "pack-objects", "--stdout", "-q");
    const wrong: string[] = [];
    const seen: string[] = [];

    for (const c of sample) {
      const ids = realIds(c.body, [["1234567890abcdef1234567890abcdef12345678", tip], ["abcdef1234567890abcdef1234567890abcdef12", first]]);
      const service = c.kind;
      let theirs: string;
      let ours: string;

      if (service === "push") {
        // Each push to a repository of its own, git's and grove's, as the last left it: the same commits, main alone.
        const own = new Git();
        const repo = await newRepo();

        try {
          own.run("fetch", "-q", "--update-head-ok", git.dir, "main:main");
          own.run("refs", "migrate", "--ref-format=reftable");
          await push(own, repo, ["main"]);

          const sent = Buffer.concat([ids, pack]);

          [theirs, ours] = [refsOnly(gitVerdict(own.dir, service, sent)), refsOnly(await groveVerdict(repo, service, sent))];
        } finally {
          own.remove();
        }
      } else [theirs, ours] = [gitVerdict(git.dir, service, ids), await groveVerdict(fetching, service, ids)];

      if (theirs === ours) continue;

      const row = rowOf(c) ?? "";

      const ignored = groveIgnores(c);
      const why = GROVE_REFUSES.has(row) && refuses(ours) && !refuses(theirs) ? row : ignored;

      if (why === undefined) wrong.push(`${keyOf(c)}: git ${theirs}, grove ${ours}`);
      else seen.push(`${why}: ${c.base}, ${c.line}, ${c.change}`);
    }

    assert.deepEqual(
      { requests: sample.length, wrong, seen },
      {
        requests: 312,
        wrong: [],
        seen: [
          "a push naming a ref that is not UTF-8: a create, command, named with 0xff",
          'an atomic push: a create and a delete, next command, capabilities "atomic"',
          'no report-status asked: a shallow push, command, capabilities "push-options"',
          'a capability grove does not advertise: an ls-refs, command, "server-option=x\\n" before it',
          'an argument grove does not take: deepen: a fetch that is done, argument, "wait-for-done\\n" before it',
          'an argument grove does not take: deepen: a fetch that is done, have, "shallow 1234567890abcdef1234567890abcdef12345678\\n" before it',
          'a capability grove does not advertise: a fetch negotiating, delim, "server-option=x\\n" before it',
          'an argument grove does not take: deepen: a fetch negotiating, have, "deepen-since 1\\n" before it',
          'v0: a shallow line among the wants: a clone, first want, "deepen 1\\n" in its place',
          'v0: a shallow line among the wants: a clone, flush, "shallow 1234567890abcdef1234567890abcdef12345678junk\\n" before it',
        ],
      },
    );
  });
});
