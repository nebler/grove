// Requests sent through gitHttp beside git's verdict (`git upload-pack --stateless-rpc` under
// protocol v2 or v0, or `git receive-pack --stateless-rpc`), in a repository of the same commit:
// 51 named edge cases and a 312-request sample from the request grammar (request-grammar.ts).
// The addon reading tests cover all single changes and 4,000 pairs. The fixture records a digest
// and outcome counts per base and section. A mismatch prints that section's keyed readings.
// To regenerate from the repository root with the addon built and Node 24, run:
// UPDATE_REQUEST_READINGS=1 pnpm exec tsx --test --test-name-pattern='the addon reads every change' packages/store/test/request-differences.test.ts
// Read the fixture diff and the changed sections' readings before accepting an update.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { InputError, LimitError } from "../src/errors.js";
import { type FetchV1, type FetchV2, type PushCommand, readFetchV1, readFetchV2, readPush } from "../src/format/requests.js";
import { fetchMeter, pushMeter } from "../src/meter.js";
import { gitHttp } from "../src/git-http.js";
import type { Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { BASES, type Changed, changes, pairs, rowOf, withoutShallowLine } from "./request-grammar.js";
import { newRepo, push } from "./repos.js";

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

/** A request and its verdicts. Git also checks the variants in `also`. The `odd` repo has a U+FFFD branch. */
interface Case {
  what: string;
  service: Service;
  lines: Sent[];
  git: string;
  grove: string;
  also?: [Sent[], string][];
  odd?: boolean;
}

const command = (name: string | Buffer, caps = "report-status") => Buffer.concat([Buffer.from(`${ZERO} $C `), Buffer.from(name), Buffer.from(`\0${caps}\n`)]);

const latin1 = (s: string) => Buffer.from(s, "latin1");

const CASES: Case[] = [
  // A shallow line is allowed on a push. The store checks whether the history connects.
  { what: "a push from a shallow clone, its shallow line first", service: "push", lines: ["shallow $C\n", command("refs/heads/shallow"), "F"], git: "ok refs/heads/shallow", grove: "ok refs/heads/shallow" },
  { what: "a push whose ids are in uppercase", service: "push", lines: [`${ZERO} $U refs/heads/upper\0report-status\n`, "F"], git: "ok refs/heads/upper", grove: "ok refs/heads/upper" },
  // Git checks the bytes after the second id as a name and can refuse that ref alone.
  { what: "a push naming a ref with a space", service: "push", lines: [command("refs/heads/a b"), "F"], git: "ng refs/heads/a b funny refname", grove: "ng refs/heads/a b invalid ref name" },
  // Git permits bytes from 0x80 up in ref names, including UTF-8 encoded spaces.
  { what: "a push naming a ref with a Unicode space", service: "push", lines: [command("refs/heads/a\u00a0b"), "F"], git: "ok refs/heads/a\u00c2\u00a0b", grove: "ok refs/heads/a\u00c2\u00a0b", also: [[[command("refs/heads/a\u2028b"), "F"], "ok refs/heads/a\u00e2\u0080\u00a8b"]] },
  { what: "a push naming another object format", service: "push", lines: [command("refs/heads/sha256", "report-status object-format=sha256"), "F"], git: "refused", grove: "refused", also: [[[command("refs/heads/o", "object-format"), "F"], "refused"], [[command("refs/heads/o", "object-format=SHA1"), "F"], "refused"], [[command("refs/heads/o1"), command("refs/heads/o2", "object-format=sha256"), "F"], "refused"]] },
  { what: "a push whose commands end without a flush", service: "push", lines: [command("refs/heads/unflushed")], git: "refused", grove: "refused" },
  // The store keys refs by UTF-8 string, so grove refuses non-UTF-8 ref names per ref.
  { what: "a push naming a ref that is not UTF-8", service: "push", lines: [command(Buffer.from("refs/heads/\xff", "latin1")), "F"], git: "ok refs/heads/\xff", grove: "ng refs/heads/\xff ref name is not UTF-8" },
  { what: "a push making a ref of one part under refs/", service: "push", lines: [command("refs/x"), "F"], git: "ng refs/x funny refname", grove: "ng refs/x invalid ref name" },
  // Git ends push commands at any packet that is not a data line.
  { what: "a push whose commands end at a delim", service: "push", lines: [command("refs/heads/delim"), "D"], git: "ok refs/heads/delim", grove: "ok refs/heads/delim", also: [[[command("refs/heads/response-end"), "R"], "ok refs/heads/response-end"]] },
  // Protocol v2.
  { what: "a pkt-line of 65,530 bytes, over the 65,523 git reads", service: "v2", lines: ["command=ls-refs\n", "D", `ref-prefix ${"a".repeat(65_515)}\n`, "F"], git: "refused", grove: "refused" },
  { what: "a capability grove does not advertise", service: "v2", lines: ["command=ls-refs\n", "bogus\n", "F"], git: "refused", grove: "refused" },
  // Git refuses an unknown argument even though it allows arguments such as deepen where advertised.
  { what: "an argument ls-refs does not take", service: "v2", lines: ["command=ls-refs\n", "D", "bogus\n", "F"], git: "refused", grove: "refused", also: [[["command=ls-refs\n", "D", "want $C\n", "F"], "refused"], [["command=ls-refs\n", "D", "\n", "F"], "refused"]] },
  { what: "an argument grove does not take: deepen", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "deepen 1\n", "done\n", "F"], git: "a pack", grove: "refused" },
  { what: "two commands", service: "v2", lines: ["command=fetch\n", "command=ls-refs\n", "F"], git: "refused", grove: "refused" },
  // Git also answers nothing when the initial packet is absent or cut short.
  { what: "a flush alone", service: "v2", lines: ["F"], git: "nothing", grove: "nothing", also: [[[], "nothing"], [[new Raw("0014command=ls")], "nothing"]] },
  // Git hits a BUG when it sees a response-end packet in the request head.
  { what: "a response end in the head", service: "v2", lines: ["command=ls-refs\n", "R", "F"], git: "refused", grove: "refused", also: [[["R", "command=ls-refs\n", "F"], "refused"]] },
  // Git uses the last object format named. A later sha256 still fails.
  { what: "another object format", service: "v2", lines: ["command=ls-refs\n", "object-format=sha256\n", "F"], git: "refused", grove: "refused", also: [[["command=ls-refs\n", "object-format=sha1\n", "object-format=sha256\n", "F"], "refused"]] },
  { what: "a second delim", service: "v2", lines: ["command=ls-refs\n", "D", "peel\n", "D", "F"], git: "refused", grove: "refused" },
  { what: "a request that ends without its flush", service: "v2", lines: ["command=ls-refs\n", "D", "peel\n"], git: "refused", grove: "refused" },
  // Git removes one trailing newline, leaving all other bytes in the argument.
  { what: "an argument with a space at its end", service: "v2", lines: ["command=ls-refs\n", "D", "peel \n", "F"], git: "refused", grove: "refused", also: [[["command=ls-refs\n", "D", " peel\n", "F"], "refused"], [["command=ls-refs\n", "D", "peel\n\n", "F"], "refused"]] },
  { what: "a fetch argument with a space at its start or end", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "done \n", "F"], git: "refused", grove: "refused", also: [[["command=fetch\n", "D", " want $C\n", "done\n", "F"], "refused"], [["command=fetch\n", "D", "want $C\n", "thin-pack\t\n", "done\n", "F"], "refused"]] },
  { what: "a command with a space at its start or end", service: "v2", lines: ["command=ls-refs \n", "F"], git: "refused", grove: "refused", also: [[[" command=ls-refs\n", "F"], "refused"]] },
  // The space is part of the prefix, so it matches none of the refs.
  { what: "a ref-prefix with a space at its end", service: "v2", lines: ["command=ls-refs\n", "D", "ref-prefix refs/heads/ \n", "F"], git: "listed nothing", grove: "listed nothing" },
  // An empty prefix matches every ref even when another prefix is present.
  { what: "an empty ref-prefix beside another", service: "v2", lines: ["command=ls-refs\n", "D", "ref-prefix refs/heads/\n", "ref-prefix \n", "F"], git: "listed HEAD refs/heads/main", grove: "listed HEAD refs/heads/main" },
  // Git compares prefix bytes, so 0xff cannot match the UTF-8 replacement character.
  { what: "a ref-prefix that is not UTF-8, beside a ref named U+FFFD", service: "v2", lines: ["command=ls-refs\n", "D", latin1("ref-prefix refs/heads/\xff\n"), "F"], git: "listed nothing", grove: "listed nothing", odd: true },
  // Git reads the line as a C string, so done followed by a NUL still ends negotiation.
  { what: "a line with a NUL in it", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "done\0y\n", "F"], git: "a pack", grove: "a pack" },
  { what: "an ls-refs argument with a NUL in it", service: "v2", lines: ["command=ls-refs\n", "D", "ref-prefix refs/heads/\0x\n", "F"], git: "listed refs/heads/main", grove: "listed refs/heads/main" },
  { what: "a command with a NUL in it", service: "v2", lines: ["command=ls-refs\0y\n", "F"], git: "listed HEAD refs/heads/main", grove: "listed HEAD refs/heads/main" },
  { what: "a want in uppercase", service: "v2", lines: ["command=fetch\n", "D", "want $U\n", "done\n", "F"], git: "a pack", grove: "a pack" },
  { what: "a want that is not an id", service: "v2", lines: ["command=fetch\n", "D", "want x\n", "done\n", "F"], git: "refused", grove: "refused" },
  { what: "a have in uppercase", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "have $U\n", "F"], git: "a pack", grove: "a pack", also: [[["command=fetch\n", "D", "want $C\n", "have $U\n", "done\n", "F"], "a pack"]] },
  { what: "a have with bytes after its id", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "have $C0\n", "F"], git: "a pack", grove: "a pack", also: [[["command=fetch\n", "D", "want $C\n", "have $C\0x\n", "F"], "a pack"]] },
  { what: "a have that is not an id", service: "v2", lines: ["command=fetch\n", "D", "want $C\n", "have x\n", "done\n", "F"], git: "refused", grove: "refused" },
  // Protocol v0.
  { what: "v0: haves that end without a flush or done", service: "v0", lines: ["want $C\n", "F", `have ${"1".repeat(40)}\n`], git: "refused", grove: "refused" },
  { what: "v0: a negotiation line that is no have", service: "v0", lines: ["want $C\n", "F", "bogus\n", "F"], git: "refused", grove: "refused" },
  // Git advertises shallow fetches and accepts their shallow line.
  { what: "v0: a shallow line among the wants", service: "v0", lines: ["want $C\n", "shallow $C\n", "F", "done\n"], git: "a raw pack", grove: "refused" },
  { what: "v0: side-band asked for on a later want", service: "v0", lines: ["want $C\n", "want $C side-band-64k\n", "F", "done\n"], git: "a pack in side-band", grove: "a pack in side-band" },
  { what: "v0: no want", service: "v0", lines: ["F", "done\n"], git: "nothing", grove: "nothing" },
  // The initial negotiation peek permits EOF or a packet cut short.
  { what: "v0: wants and their flush, then nothing", service: "v0", lines: ["want $C\n", "F"], git: "nothing", grove: "nothing", also: [[["want $C\n", "F", new Raw("0009do")], "nothing"]] },
  // Git stops reading at done, even if non-pkt-line bytes follow.
  { what: "v0: lines after done", service: "v0", lines: ["want $C\n", "F", "done\n", new Raw("0003")], git: "a raw pack", grove: "a raw pack", also: [[["want $C\n", "F", "done\n", new Raw("zzzz")], "a raw pack"]] },
  { what: "v0: a want in uppercase", service: "v0", lines: ["want $U\n", "F", "done\n"], git: "a raw pack", grove: "a raw pack" },
  // After the 40 digits, Git takes the remaining bytes as capabilities.
  { what: "v0: a want with bytes after its id", service: "v0", lines: ["want $C0\n", "F", "done\n"], git: "a raw pack", grove: "a raw pack", also: [[["want $Cside-band-64k\n", "F", "done\n"], "a pack in side-band"], [["want $C\tside-band-64k\n", "F", "done\n"], "a pack in side-band"]] },
  { what: "v0: a want that is not an id", service: "v0", lines: ["want x\n", "F", "done\n"], git: "refused", grove: "refused" },
  { what: "v0: wants that end without their flush", service: "v0", lines: ["want $C\n"], git: "refused", grove: "refused" },
  // A vertical tab is part of the capability name for Git.
  { what: "v0: a want line JavaScript trims and git does not", service: "v0", lines: ["want $C ofs-delta side-band-64k\v\n", "F", "done\n"], git: "a raw pack", grove: "a raw pack", also: [[[" want $C\n", "F", "done\n"], "refused"]] },
  { what: "v0: a want line with a NUL in it", service: "v0", lines: ["want $C side-band-64k\0x\n", "F", "done\n"], git: "a pack in side-band", grove: "a pack in side-band", also: [[["want $C\0 side-band-64k\n", "F", "done\n"], "a raw pack"]] },
  // Git ends a capability name at a space, a tab, a NUL or an equals sign.
  { what: "v0: a capability with a value, or after a tab", service: "v0", lines: ["want $C side-band-64k=1\n", "F", "done\n"], git: "a pack in side-band", grove: "a pack in side-band", also: [[["want $C ofs-delta\tside-band-64k\n", "F", "done\n"], "a pack in side-band"]] },
  { what: "v0: done with a space at its start or end", service: "v0", lines: ["want $C\n", "F", "done \n"], git: "refused", grove: "refused", also: [[["want $C\n", "F", " done\n"], "refused"]] },
  { what: "v0: done with a NUL in it", service: "v0", lines: ["want $C\n", "F", "done\0y\n"], git: "a raw pack", grove: "a raw pack" },
  { what: "v0: a have that is not an id", service: "v0", lines: ["want $C\n", "F", "have x\n", "done\n"], git: "refused", grove: "refused" },
  // Git treats a delim or a response-end as a flush here.
  { what: "v0: a delim, which git reads as a flush", service: "v0", lines: ["want $C\n", "D", "done\n"], git: "a raw pack", grove: "a raw pack", also: [[["want $C\n", "R", "done\n"], "a raw pack"], [["want $C\n", "F", `have ${"1".repeat(40)}\n`, "D"], "NAK"]] },
];

describe("requests through gitHttp beside git's verdict", () => {
  // Each with its refs kept in a table: a Mac's filesystem refuses a file name that is not UTF-8.
  const git = new Git("reftable");
  // Pushes start with the same commit but make refs that a fetch must not list.
  const pushed = new Git("reftable");
  // Only the non-UTF-8 prefix case needs a branch named U+FFFD.
  const odd = new Git("reftable");
  let fetching: Repository;
  let pushing: Repository;
  let oddRepo: Repository;
  let commit = "";

  before(async () => {
    commit = git.commit("one");
    assert.equal(pushed.commit("one"), commit);
    fetching = await newRepo();
    pushing = await newRepo();
    await push(git, fetching, ["main"]);
    await push(git, pushing, ["main"]);
    odd.commit("one");
    odd.run("branch", "\ufffd");
    oddRepo = await newRepo();
    await push(odd, oddRepo, ["main", "\ufffd=main"]);
  });

  after(() => {
    for (const g of [git, pushed, odd]) g.remove();
  });

  for (const c of CASES) {
    it(`${c.what}: git's answer is "${c.git}", grove's "${c.grove}"`, async () => {
      const sent = (lines: Sent[]) => {
        const request = body(lines, commit);
        const ended = lines.some((l) => l === "F" || l === "D" || l === "R");

        // A push to a commit both sides already hold sends an empty pack after its commands.
        return c.service === "push" && ended ? Buffer.concat([request, git.bytes(Buffer.alloc(0), "pack-objects", "--stdout", "-q")]) : request;
      };

      const repo = c.odd ? oddRepo : c.service === "push" ? pushing : fetching;
      const dir = (c.odd ? odd : c.service === "push" ? pushed : git).dir;
      const also = (c.also ?? []).map(([lines]) => gitVerdict(dir, c.service, sent(lines)));

      assert.deepEqual(
        { git: gitVerdict(dir, c.service, sent(c.lines)), also, grove: await groveVerdict(repo, c.service, sent(c.lines)) },
        { git: c.git, also: (c.also ?? []).map(([, verdict]) => verdict), grove: c.grove },
      );
    });
  }

  it("covers 51 named requests in the Git comparison corpus", () => assert.equal(CASES.length, 51));
});

const keyOf = (c: Changed) => `${c.kind}, ${c.base}: ${c.section}, ${c.line} ${JSON.stringify(c.text)}, ${c.change}`;

// These names let the ls-refs fixture distinguish byte prefixes and overlapping prefixes.
const NAMES = ["HEAD", "refs/heads/main", "refs/heads/x", "refs/tags/v1", "refs/heads/\ufffd", "refs/notes/n"];

type PushFields = { commands: (Omit<PushCommand, "name"> & { name: string })[]; capabilities: string; end: number };

type FetchFields = Exclude<FetchV2, { command: "ls-refs" }> | Omit<Extract<FetchV2, { command: "ls-refs" }>, "prefixes"> & { wanted: boolean[] };

type ReadingFields = PushFields | FetchV1 | FetchFields;

interface Reading {
  outcome: "read" | "refused" | "limit";
  fields: ReadingFields | null;
  items: number;
  bytes: number;
}

function reading(kind: Service, body: Buffer): Reading {
  const meter = kind === "push" ? pushMeter() : fetchMeter();
  const [items, bytes] = [meter.left("items"), meter.left("bytes")];
  const charged = (outcome: Reading["outcome"], fields: ReadingFields | null): Reading => ({ outcome, fields, items: items - meter.left("items"), bytes: bytes - meter.left("bytes") });

  try {
    if (kind === "push") {
      const p = readPush(body, meter, 1 << 20);
      const commands = p.commands.map(({ name, ...command }) => ({ ...command, name: Buffer.from(name).toString("hex") }));

      return charged("read", { commands, capabilities: Buffer.from(p.capabilities).toString("hex"), end: p.end });
    }

    if (kind === "v0") return charged("read", readFetchV1(body, meter));

    const f = readFetchV2(body, meter);

    if (f.command !== "ls-refs") return charged("read", f);

    const { prefixes, ...fields } = f;

    return charged("read", { ...fields, wanted: prefixes.wanted(NAMES) });
  } catch (e) {
    if (!(e instanceof InputError || e instanceof LimitError)) throw e;

    return charged(e instanceof LimitError ? "limit" : "refused", null);
  }
}

type Mutation = { key: string; change: Changed };

function* singles(): Generator<Mutation> {
  for (const base of BASES) {
    for (const change of changes(base)) yield { key: keyOf(change), change };
  }
}

function* doubles(): Generator<Mutation> {
  for (const [first, second] of pairs()) yield { key: `${keyOf(first)}; then ${keyOf(second)}`, change: second };
}

type OutcomeCounts = Record<Reading["outcome"], number>;

type SectionSummary = { digest: string; outcomes: OutcomeCounts };

type ReadingFixture = Record<string, Record<string, SectionSummary>>;

describe("the addon reads every change to the request grammar", () => {
  const groups = [
    { what: "single changes", make: singles, total: 7166, shallow: 325 },
    { what: "pairs of changes", make: doubles, total: 4000, shallow: 202 },
  ];

  const fixture = new URL("./fixtures/request-readings.json", import.meta.url);
  const update = process.env.UPDATE_REQUEST_READINGS === "1";
  const expected: ReadingFixture = update && !existsSync(fixture) ? {} : JSON.parse(readFileSync(fixture, "utf8"));
  const updated: ReadingFixture = {};

  after(() => {
    if (!update) return;

    assert.equal(Object.keys(updated).length, groups.length, "all groups must pass their grammar checks before updating the fixture");
    writeFileSync(fixture, JSON.stringify(updated, null, 2) + "\n");
  });

  for (const { what, make, total, shallow } of groups) {
    it(`${what} preserve the recorded readings and charges, including the shallow line's separate charge`, () => {
      const sections = new Map<string, { outcomes: OutcomeCounts; readings: string[] }>();
      let [checked, shallowChecked] = [0, 0];

      for (const { key, change } of make()) {
        const own = reading(change.kind, change.body);
        const section = `${change.base} / ${change.section}`;
        const entry = sections.get(section) ?? { outcomes: { read: 0, refused: 0, limit: 0 }, readings: [] };

        entry.outcomes[own.outcome] += 1;
        entry.readings.push(JSON.stringify([key, own]));
        sections.set(section, entry);
        checked += 1;

        const without = withoutShallowLine(change);

        if (without === undefined) continue;

        // The shallow line is skipped after the reader counts its one packet and 53 bytes.
        const alone = reading("push", without);
        const fields = alone.fields !== null && "end" in alone.fields ? { ...alone.fields, end: alone.fields.end + 53 } : alone.fields;

        assert.deepEqual(own, { ...alone, fields, items: alone.items + 1, bytes: alone.bytes + 53 }, key);
        shallowChecked += 1;
      }

      assert.deepEqual({ checked, shallowChecked }, { checked: total, shallowChecked: shallow });

      const summary: Record<string, SectionSummary> = {};
      const known = expected[what] ?? {};

      for (const section of new Set([...sections.keys(), ...Object.keys(known)].toSorted())) {
        const entry = sections.get(section);
        const readings = entry?.readings.join("\n") ?? "";
        const actual = entry && { digest: createHash("sha256").update(readings).digest("hex"), outcomes: entry.outcomes };
        const previous = known[section];

        if (actual) summary[section] = actual;

        if (isDeepStrictEqual(actual, previous)) continue;

        const diagnostic = `${what}, ${section}\n${readings}`;

        if (update) {
          if (expected[what] !== undefined) console.log(diagnostic);
        } else assert.deepEqual(actual, previous, diagnostic);
      }

      if (update) updated[what] = summary;
    });
  }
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

/** Where grove refuses what git takes (grove does not advertise it, or cannot key it): a fetch's deepen, wait-for-done, a server option, a v0 shallow line, a ref name that is not UTF-8. */
const GROVE_REFUSES = new Set(["an argument grove does not take: deepen", "v0: a shallow line among the wants", "a capability grove does not advertise", "a push naming a ref that is not UTF-8"]);

/**
 * Where grove's store answers a push otherwise than git for what it does not advertise: an atomic
 * push, which git advertises and acts on and grove ignores; and a push whose first command asks
 * for no report-status, which git answers with no report and grove reports.
 * A client following grove's advertisement sends neither request.
 */
function groveIgnores(c: Changed): string | undefined {
  const caps = /^capabilities (".*")$/.exec(c.change)?.[1];
  const asked: string | undefined = caps === undefined ? undefined : JSON.parse(caps);

  if (asked === "atomic") return "an atomic push";

  return c.line === "command" && asked !== undefined && !asked.split(/[ \0]/).includes("report-status") ? "no report-status asked" : undefined;
}

/** Whether a verdict is a refusal: of the request, or of a ref it names. */
const refuses = (verdict: string) => verdict === "refused" || verdict.includes("ng ");

describe("a sample of the grammar's requests, a real repository's ids in them, judged by git and answered by the store", () => {
  // Refs kept in a table: a Mac's filesystem refuses a file name that is not UTF-8.
  const git = new Git("reftable");
  let fetching: Repository;
  let [first, tip] = ["", ""];

  before(async () => {
    first = git.commit("one");
    tip = git.commit("two");
    fetching = await newRepo();
    await push(git, fetching, ["main"]);
  });

  after(() => git.remove());

  it("matches git for every 23rd request except the 11 recorded differences", async () => {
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
        const own = new Git("reftable");
        const repo = await newRepo();

        try {
          own.run("fetch", "-q", "--update-head-ok", git.dir, "main:main");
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
      // Git's report echoes the newline. Grove replaces it so each ref has one line.
      const escaped = theirs === "ng refs/heads/a; ng refs/heads/y" && ours === "ng refs/heads/a?b; ng refs/heads/y";
      const why = escaped ? "a newline replaced in the reported ref name" : GROVE_REFUSES.has(row) && refuses(ours) && !refuses(theirs) ? row : ignored;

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
          'a newline replaced in the reported ref name: a create and a delete, command, named "refs/heads/a\\nb"',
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
