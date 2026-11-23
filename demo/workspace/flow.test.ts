import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import type { Registry } from "grove-rivet";
import { createClient } from "rivetkit/client";

const PORT = 8791;
const API = `http://127.0.0.1:${PORT}/api`;
const CALL_MS = 30_000;
const GIT_MS = 30_000;

interface Commit {
  oid: string;
  message: string;
}

interface Line {
  name: string;
  cloneUrl: string;
  working: boolean;
  error: string | null;
  fork: { at: string; mode: string } | null;
  commits: Commit[];
}

interface State {
  namespace: string;
  version: number;
  session: Line;
  forks: Line[];
  branches: { name: string; oid: string }[];
  repositories: { name: string; role: string; cloneUrl: string }[];
}

interface Answer {
  status: number;
  body: { message?: string; error?: string };
}

const BUILD = [
  "Export the API and show it in the README",
  "Rank the most frequent words",
  "Ignore case and punctuation",
  "Count each word",
  "Split a text into words",
  "Start wordfreq: a README and a package",
];

const client = createClient<Registry>("http://127.0.0.1:6420");
const dir = mkdtempSync(join(tmpdir(), "workspace-demo-"));
let server: ChildProcess;
let serverLog = "";
let clones = 0;

async function post(path: string): Promise<Answer> {
  const res = await fetch(`${API}${path}`, { method: "POST", signal: AbortSignal.timeout(CALL_MS) });

  return { status: res.status, body: await res.json() };
}

async function state(): Promise<State> {
  const res = await fetch(`${API}/state`, { signal: AbortSignal.timeout(CALL_MS) });

  assert.equal(res.status, 200);

  return res.json();
}

async function settled(): Promise<State> {
  for (let i = 0; i < 600 && server.exitCode === null; i++) {
    const s = await state().catch(() => null);

    if (s !== null && [s.session, ...s.forks].every((l) => !l.working)) return s;

    await sleep(100);
  }

  throw new Error(`the agents did not settle in a minute; the server's last output:\n${serverLog}`);
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", timeout: GIT_MS, stdio: ["ignore", "pipe", "pipe"] });

function clone(url: string): string {
  const to = join(dir, `clone-${++clones}`);

  git("clone", "--quiet", url, to);

  return to;
}

const messages = (l: Line) => l.commits.map((c) => c.message);

async function consistent(): Promise<State> {
  const s = await settled();
  const listed = await client.namespace.get([s.namespace]).list({ limit: 100 });

  assert.deepEqual(listed.repos.map((r) => r.name).sort(), s.repositories.map((r) => r.name).sort());
  assert.deepEqual(s.repositories.filter((r) => r.role === "fork").map((r) => r.name), s.forks.map((f) => f.name));

  for (const line of [s.session, ...s.forks]) {
    assert.equal(line.error, null, `${line.name}: ${line.error}`);
    assert.deepEqual(git("-C", clone(line.cloneUrl), "log", "--format=%H %s").trim().split("\n"), line.commits.map((c) => `${c.oid} ${c.message}`));
  }

  for (const f of s.forks) assert.ok(f.commits.some((c) => c.oid === f.fork?.at), `${f.name} does not hold its fork point`);

  for (const r of s.repositories) git("-C", clone(r.cloneUrl), "fsck", "--strict", "--no-progress");

  return s;
}

describe("the workspace demo", () => {
  before(() => {
    server = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
      cwd: import.meta.dirname,
      env: { ...process.env, DEMO_PORT: String(PORT), STEP_MS: "1100" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    for (const out of [server.stdout, server.stderr]) out?.on("data", (d: Buffer) => (serverLog = (serverLog + d.toString()).slice(-4000)));
  });

  after(async () => {
    const s = await state().catch(() => null);

    for (const r of s?.repositories ?? []) await client.namespace.get([s?.namespace ?? ""]).delete(r.name);

    await client.dispose();
    server.kill("SIGTERM");

    if (server.exitCode === null) await once(server, "exit");

    rmSync(dir, { recursive: true, force: true });
  });

  it("the scripted agent commits its six steps on main", async () => {
    const s = await consistent();

    assert.deepEqual(messages(s.session), BUILD);
  });

  it("an older commit shows its files and its diff to the commit before", async () => {
    const s = await state();
    const res = await fetch(`${API}/commit?repo=workspace&oid=${s.session.commits[3]?.oid}`, { signal: AbortSignal.timeout(CALL_MS) });
    const view: { files: { path: string }[]; changes: { path: string; status: string; before: string }[] } = await res.json();

    assert.deepEqual(view.files.map((f) => f.path), ["README.md", "package.json", "src/count.js", "src/words.js"]);
    assert.deepEqual(view.changes.map((c) => [c.path, c.status, c.before]), [["src/count.js", "added", ""]]);
  });

  it("a fork and a rewind sent at once: one runs, the other is refused as stale", async () => {
    const s = await state();
    const tip = s.session.commits[0]?.oid;
    const old = s.session.commits[3]?.oid;
    const answers = await Promise.all([post(`/fork?version=${s.version}`), post(`/continue?version=${s.version}&repo=workspace&oid=${old}`)]);

    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
    assert.match(answers.find((a) => a.status === 409)?.body.error ?? "", /has changed since/);

    const after = await consistent();

    if (after.forks.length > 0) assert.deepEqual(after.forks.map((f) => f.fork?.at), [tip, tip, tip]);
    else assert.deepEqual(after.branches.map((b) => b.name), ["before-rewind-1", "main"]);
  });

  it("the same fork sent twice is one fork, and keeping one while its agents run stops the others", async () => {
    let s = await state();

    if (s.forks.length > 0) assert.equal((await post(`/keep?version=${s.version}&name=${s.forks[0]?.name}`)).status, 200);

    s = await consistent();

    const twice = await Promise.all([post(`/fork?version=${s.version}`), post(`/fork?version=${s.version}`)]);

    assert.deepEqual(twice.map((a) => a.status), [200, 200]);
    assert.deepEqual(twice[0]?.body, twice[1]?.body);

    const forked = await state();

    assert.equal(forked.forks.length, 3);
    assert.equal((await post(`/keep?version=${forked.version}&name=${forked.forks[1]?.name}`)).status, 200);

    const kept = await consistent();

    assert.equal(kept.session.name, forked.forks[1]?.name);
    assert.deepEqual(kept.forks, []);
    assert.deepEqual(messages(kept.session).slice(0, 3), ["Document the command", "Read standard input when no file is given", "Add a wordfreq command"]);
  });

  it("a rewind sent against an earlier session is refused and changes nothing", async () => {
    const s = await state();
    const earlier = s.repositories.find((r) => r.role === "earlier session")?.name;
    const stale = await post(`/continue?version=${s.version - 1}&repo=${earlier}&oid=${s.session.commits[4]?.oid}`);

    assert.equal(stale.status, 409);
    assert.match(stale.body.error ?? "", /has changed since/);
    assert.deepEqual(await consistent(), s);
  });

  it("the same rewind sent twice saves one branch and rewinds once", async () => {
    const s = await state();
    const tip = s.session.commits[0]?.oid;
    const to = s.session.commits[4]?.oid;
    const twice = await Promise.all([1, 2].map(() => post(`/continue?version=${s.version}&repo=${s.session.name}&oid=${to}`)));

    assert.deepEqual(twice.map((a) => a.status), [200, 200]);
    assert.deepEqual(twice[0]?.body, twice[1]?.body);

    const after = await consistent();
    const saved = after.branches.filter((b) => !s.branches.some((o) => o.name === b.name));

    assert.deepEqual(saved.map((b) => b.oid), [tip]);
    assert.ok(after.session.commits.some((c) => c.oid === to));
    assert.notEqual(after.session.commits[0]?.oid, tip);
  });

  it("a git clone keeps the kept fork's work, rewound past, on the branch the rewind saved", async () => {
    const s = await state();
    const saved = `origin/${s.branches.filter((b) => b.name.startsWith("before-rewind-")).at(-1)?.name}`;
    const at = clone(s.session.cloneUrl);

    assert.ok(git("-C", at, "ls-tree", "-r", "--name-only", saved).trim().split("\n").includes("bin/wordfreq.js"));
    assert.match(git("-C", at, "show", `${saved}:README.md`), /node bin\/wordfreq\.js book\.txt/);
  });
});
