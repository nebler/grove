// The requests a client can send that the TypeScript and the Rust read differently
// (crates/format/tests/requests_git.rs names them, with git's verdicts), each sent through gitHttp
// beside git's verdict: the same bytes handed to `git upload-pack --stateless-rpc` (under protocol
// v2 or v0) or `git receive-pack --stateless-rpc`, in a repository of the same commit. Under
// GROVE_FORMAT=both each is one of the differences docs/development.md lists in its table, but
// for "a want of more than 40 hex digits", which limits.test.ts sends (it is the ERR line's test).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { modeOf } from "../src/format/switch.js";
import { gitHttp } from "../src/git-http.js";
import type { Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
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

/** One request: which service, its lines, and what git, the TypeScript and the Rust make of it. */
interface Case {
  what: string;
  service: Service;
  lines: (string | Buffer)[];
  git: string;
  ts: string;
  rust: string;
}

const command = (name: string | Buffer, caps = "report-status") => Buffer.concat([Buffer.from(`${ZERO} $C `), Buffer.from(name), Buffer.from(`\0${caps}\n`)]);

const CASES: Case[] = [
  // A push. git and the Rust take a push from a shallow clone: whether the history connects is for the store's walk.
  { what: "a push from a shallow clone, its shallow line first", service: "push", lines: ["shallow $C\n", command("refs/heads/shallow"), "F"], git: "ok refs/heads/shallow", ts: "refused", rust: "ok refs/heads/shallow" },
  { what: "a push whose ids are in uppercase", service: "push", lines: [`${ZERO} $U refs/heads/upper\0report-status\n`, "F"], git: "ok refs/heads/upper", ts: "refused", rust: "ok refs/heads/upper" },
  // git reads any bytes after the second id as the name, and refuses a bad one for its ref alone.
  { what: "a push naming a ref with a space", service: "push", lines: [command("refs/heads/a b"), "F"], git: "ng refs/heads/a b funny refname", ts: "refused", rust: "ng refs/heads/a b invalid ref name" },
  { what: "a push naming another object format", service: "push", lines: [command("refs/heads/sha256", "report-status object-format=sha256"), "F"], git: "refused", ts: "ok refs/heads/sha256", rust: "refused" },
  { what: "a push whose commands end without a flush", service: "push", lines: [command("refs/heads/unflushed")], git: "refused", ts: "ok refs/heads/unflushed", rust: "refused" },
  // The store keys refs by string: the TypeScript decodes 0xff as U+FFFD and moves that ref; the Rust refuses the ref.
  { what: "a push naming a ref that is not UTF-8", service: "push", lines: [command(Buffer.from("refs/heads/\xff", "latin1")), "F"], git: "ok refs/heads/\xff", ts: "ok refs/heads/\xef\xbf\xbd", rust: "ng refs/heads/\xff ref name is not UTF-8" },
  { what: "a push making a ref of one part under refs/", service: "push", lines: [command("refs/x"), "F"], git: "ng refs/x funny refname", ts: "ok refs/x", rust: "ng refs/x invalid ref name" },
  // Protocol v2.
  { what: "a pkt-line of 65,530 bytes, over the 65,523 git reads", service: "v2", lines: ["command=ls-refs\n", "D", `ref-prefix ${"a".repeat(65_515)}\n`, "F"], git: "refused", ts: "listed nothing", rust: "refused" },
  { what: "a capability grove does not advertise", service: "v2", lines: ["command=ls-refs\n", "bogus\n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused" },
  // git takes deepen, which it advertises; it refuses an argument it does not know (bogus), as the Rust does.
  { what: "an argument grove does not take: deepen", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "deepen 1\n", "done\n", "F"], git: "a pack", ts: "a pack", rust: "refused" },
  { what: "two commands", service: "v2", lines: ["command=fetch\n", "command=ls-refs\n", "F"], git: "refused", ts: "NAK", rust: "refused" },
  { what: "a flush alone", service: "v2", lines: ["F"], git: "nothing", ts: "refused", rust: "nothing" },
  { what: "another object format", service: "v2", lines: ["command=ls-refs\n", "object-format=sha256\n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused" },
  { what: "a second delim", service: "v2", lines: ["command=ls-refs\n", "D", "peel\n", "D", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused" },
  { what: "a request that ends without its flush", service: "v2", lines: ["command=ls-refs\n", "D", "peel\n"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused" },
  // git takes one newline off a line and nothing else; the TypeScript trims it.
  { what: "an argument with a space at its end", service: "v2", lines: ["command=ls-refs\n", "D", "peel \n", "F"], git: "refused", ts: "listed HEAD refs/heads/main", rust: "refused" },
  // git holds a line as a C string: done\0y is done.
  { what: "a line with a NUL in it", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "done\0y\n", "F"], git: "a pack", ts: "NAK", rust: "a pack" },
  { what: "a want in uppercase", service: "v2", lines: ["command=fetch\n", "D", "want $U\n", "done\n", "F"], git: "a pack", ts: "refused", rust: "a pack" },
  // Both refuse it: the Rust as it reads it, the TypeScript as it plans the pack ("not an object id").
  { what: "a want that is not an id", service: "v2", lines: ["command=fetch\n", "D", "want x\n", "done\n", "F"], git: "refused", ts: "refused", rust: "refused" },
  // Protocol v0.
  { what: "v0: haves that end without a flush or done", service: "v0", lines: ["want $C\n", "F", `have ${"1".repeat(40)}\n`], git: "refused", ts: "NAK", rust: "refused" },
  { what: "v0: a negotiation line that is no have", service: "v0", lines: ["want $C\n", "F", "bogus\n", "F"], git: "refused", ts: "NAK", rust: "refused" },
  // git takes a shallow line, which it advertises; it refuses one it does not know (bogus), as the Rust does.
  { what: "v0: a shallow line among the wants", service: "v0", lines: ["want $C\n", "shallow $C\n", "F", "done\n"], git: "a raw pack", ts: "a raw pack", rust: "refused" },
  { what: "v0: side-band asked for on a later want", service: "v0", lines: ["want $C\n", "want $C side-band-64k\n", "F", "done\n"], git: "a pack in side-band", ts: "a raw pack", rust: "a pack in side-band" },
  { what: "v0: no want", service: "v0", lines: ["F", "done\n"], git: "nothing", ts: "a raw pack", rust: "NAK" },
];

describe("requests the TypeScript and the Rust read differently, through gitHttp beside git's verdict", () => {
  const git = new Git();
  // The pushes' refs in a repository of their own, so that a fetch's ls-refs lists main alone.
  let fetching: Repository;
  let pushing: Repository;
  let commit = "";

  before(async () => {
    commit = git.commit("one");
    // Refs kept in a table: a Mac's filesystem refuses a file name that is not UTF-8, which git's
    // own check takes (requests_git.rs).
    git.run("refs", "migrate", "--ref-format=reftable");
    fetching = await newRepo();
    pushing = await newRepo();
    await push(git, fetching, ["main"]);
    await push(git, pushing, ["main"]);
  });

  after(() => git.remove());

  for (const c of CASES) {
    it(`${c.what}: git's answer is "${c.git}"; the TypeScript's "${c.ts}", the Rust's "${c.rust}"`, async () => {
      const request = body(c.lines, commit);
      const pushes = c.service === "push" && c.lines.includes("F");
      // A push that names a commit both hold sends an empty pack.
      const sent = pushes ? Buffer.concat([request, git.bytes(Buffer.alloc(0), "pack-objects", "--stdout", "-q")]) : request;

      assert.deepEqual({ git: gitVerdict(git.dir, c.service, sent), grove: await groveVerdict(c.service === "push" ? pushing : fetching, c.service, sent) }, { git: c.git, grove: RUST ? c.rust : c.ts });
    });
  }

  it("names 24 requests", () => assert.equal(CASES.length, 24));
});
