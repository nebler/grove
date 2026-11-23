import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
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
let broken = false;

async function call(method: string, path: string): Promise<Response> {
  try {
    return await fetch(`${API}${path}`, { method, signal: AbortSignal.timeout(CALL_MS) });
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));

    throw new Error(`${method} ${path}: ${err.message} ${String(err.cause ?? "")}\nthe server's last output:\n${serverLog}`, { cause: err });
  }
}

async function post(path: string): Promise<Answer> {
  const res = await call("POST", path);

  return { status: res.status, body: await res.json() };
}

async function state(): Promise<State> {
  const res = await call("GET", "/state");

  assert.equal(res.status, 200);

  return res.json();
}

function step(name: string, body: () => Promise<void>) {
  it(name, async (t) => {
    if (broken) {
      t.skip("an earlier step failed");

      return;
    }

    try {
      await body();
    } catch (e) {
      broken = true;
      throw e;
    }
  });
}

async function settled(): Promise<State> {
  for (let i = 0; i < 600 && server.exitCode === null; i++) {
    const s = await state().catch(() => null);

    if (s !== null && [s.session, ...s.forks].every((l) => !l.working)) return s;

    await sleep(100);
  }

  throw new Error(`the agents did not settle in a minute; the server's last output:\n${serverLog}`);
}

const run = promisify(execFile);

const git = async (...args: string[]) => (await run("git", args, { encoding: "utf8", timeout: GIT_MS })).stdout;

async function clone(url: string): Promise<string> {
  const to = join(dir, `clone-${++clones}`);

  await git("clone", "--quiet", url, to);

  return to;
}

const messages = (l: Line) => l.commits.map((c) => c.message);

const sentAt = (s: State) => `version=${s.version}&namespace=${s.namespace}&session=${s.session.name}`;

const fork = (s: State) => post(`/fork?${sentAt(s)}&at=${s.session.commits[0]?.oid}`);

const rewind = (s: State, oid: string | undefined) => post(`/continue?${sentAt(s)}&oid=${oid}`);

const keep = (s: State, name: string | undefined) => post(`/keep?${sentAt(s)}&name=${name}`);

const view = (s: State) => ({ session: s.session.name, forks: s.forks.map((f) => f.name) });

async function consistent(): Promise<State> {
  const s = await settled();
  const listed = await client.namespace.get([s.namespace]).list({ limit: 100 });

  assert.deepEqual(listed.repos.map((r) => r.name).sort(), s.repositories.map((r) => r.name).sort());
  assert.deepEqual(s.repositories.filter((r) => r.role === "fork").map((r) => r.name), s.forks.map((f) => f.name));

  for (const line of [s.session, ...s.forks]) {
    assert.equal(line.error, null, `${line.name}: ${line.error}`);
    assert.deepEqual((await git("-C", await clone(line.cloneUrl), "log", "--format=%H %s")).trim().split("\n"), line.commits.map((c) => `${c.oid} ${c.message}`));
  }

  for (const f of s.forks) assert.ok(f.commits.some((c) => c.oid === f.fork?.at), `${f.name} does not hold its fork point`);

  for (const r of s.repositories) await git("-C", await clone(r.cloneUrl), "fsck", "--strict", "--no-progress");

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
    await assert.rejects(fetch("http://127.0.0.1:6420/health", { signal: AbortSignal.timeout(2000) }), "the engine stops with the demo server");
  });

  step("the scripted agent commits its six steps on main", async () => {
    const s = await consistent();

    assert.deepEqual(messages(s.session), BUILD);
  });

  step("an older commit shows its files and its diff to the commit before", async () => {
    const s = await state();
    const res = await call("GET", `/commit?repo=workspace&oid=${s.session.commits[3]?.oid}`);
    const view: { files: { path: string }[]; changes: { path: string; status: string; before: string }[] } = await res.json();

    assert.deepEqual(view.files.map((f) => f.path), ["README.md", "package.json", "src/count.js", "src/words.js"]);
    assert.deepEqual(view.changes.map((c) => [c.path, c.status, c.before]), [["src/count.js", "added", ""]]);
  });

  step("a fork and a rewind sent at once: one runs, the other is refused as stale", async () => {
    const s = await state();
    const tip = s.session.commits[0]?.oid;
    const old = s.session.commits[3]?.oid;
    const answers = await Promise.all([fork(s), rewind(s, old)]);

    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
    assert.match(answers.find((a) => a.status === 409)?.body.error ?? "", /has changed since/);

    const after = await consistent();

    if (after.forks.length > 0) assert.deepEqual(after.forks.map((f) => f.fork?.at), [tip, tip, tip]);
    else assert.deepEqual(after.branches.map((b) => b.name), ["before-rewind-1", "main"]);
  });

  step("the same fork sent twice is one fork, and keeping one while its agents run stops the others", async () => {
    let s = await state();

    if (s.forks.length > 0) assert.equal((await keep(s, s.forks[0]?.name)).status, 200);

    s = await consistent();

    const twice = await Promise.all([fork(s), fork(s)]);

    assert.deepEqual(twice.map((a) => a.status), [200, 200]);
    assert.deepEqual(twice[0]?.body, twice[1]?.body);

    const forked = await state();

    assert.equal(forked.forks.length, 3);
    assert.equal((await keep(forked, forked.forks[1]?.name)).status, 200);

    const kept = await consistent();

    assert.equal(kept.session.name, forked.forks[1]?.name);
    assert.deepEqual(kept.forks, []);
    assert.deepEqual(messages(kept.session).slice(0, 3), ["Document the command", "Read standard input when no file is given", "Add a wordfreq command"]);
  });

  step("state read while a keep runs pairs each version with the view it was taken at", async () => {
    const s = await state();

    assert.equal((await fork(s)).status, 200);

    const forked = await state();
    const kept = forked.forks[1]?.name ?? "";
    const reads = Promise.all([state(), state(), state()]);
    const [answer, during] = await Promise.all([keep(forked, kept), reads]);

    assert.equal(answer.status, 200);

    for (const r of during) {
      assert.deepEqual(view(r), r.version === forked.version ? view(forked) : { session: kept, forks: [] }, `read at version ${r.version}`);
    }

    await consistent();
  });

  step("a fork named at an older commit forks there, and the session keeps its newer commits", async () => {
    const s = await state();
    const at = s.session.commits[2]?.oid;

    assert.equal((await post(`/fork?${sentAt(s)}&at=${at}`)).status, 200);

    const forked = await consistent();

    assert.deepEqual(forked.forks.map((f) => [f.fork?.at, f.commits.slice(3)]), forked.forks.map(() => [at, s.session.commits.slice(2)]));
    assert.deepEqual(forked.session.commits, s.session.commits);
    assert.equal((await keep(forked, forked.forks[1]?.name)).status, 200);
    await consistent();
  });

  step("an action naming another repository, another run of the server or an inexact version is refused and changes nothing", async () => {
    const s = await state();
    const tip = s.session.commits[0]?.oid;
    const earlier = s.repositories.find((r) => r.role === "earlier session")?.name;

    const answers = await Promise.all([
      post(`/fork?version=${s.version}&namespace=${s.namespace}&session=${earlier}&at=${tip}`),
      post(`/fork?version=${s.version}&namespace=ws-another-run&session=${s.session.name}&at=${tip}`),
      post(`/fork?version=1${"0".repeat(57)}&namespace=${s.namespace}&session=${s.session.name}&at=${tip}`),
    ]);

    assert.deepEqual(answers.map((a) => a.status), [409, 409, 400]);
    assert.match(answers[0]?.body.error ?? "", /is not the session/);
    assert.match(answers[1]?.body.error ?? "", /another run/);
    assert.deepEqual(await consistent(), s);
  });

  step("an action refused for what it asks leaves the session's version where it was", async () => {
    const s = await state();
    const answers = await Promise.all([rewind(s, "0".repeat(40)), keep(s, "nobody")]);

    assert.deepEqual(answers.map((a) => a.status), [409, 409]);
    assert.deepEqual(await consistent(), s);
  });

  step("a rewind sent against an earlier session is refused and changes nothing", async () => {
    const s = await state();
    const earlier = s.repositories.find((r) => r.role === "earlier session")?.name;
    const stale = await post(`/continue?version=${s.version - 1}&namespace=${s.namespace}&session=${earlier}&oid=${s.session.commits[4]?.oid}`);

    assert.equal(stale.status, 409);
    assert.match(stale.body.error ?? "", /has changed since/);
    assert.deepEqual(await consistent(), s);
  });

  step("the same rewind sent twice saves one branch and rewinds once", async () => {
    const s = await state();
    const tip = s.session.commits[0]?.oid;
    const to = s.session.commits[4]?.oid;
    const twice = await Promise.all([1, 2].map(() => rewind(s, to)));

    assert.deepEqual(twice.map((a) => a.status), [200, 200]);
    assert.deepEqual(twice[0]?.body, twice[1]?.body);

    const after = await consistent();
    const saved = after.branches.filter((b) => !s.branches.some((o) => o.name === b.name));

    assert.deepEqual(saved.map((b) => b.oid), [tip]);
    assert.ok(after.session.commits.some((c) => c.oid === to));
    assert.notEqual(after.session.commits[0]?.oid, tip);
  });

  step("a git clone keeps the kept fork's work, rewound past, on the branch the rewind saved", async () => {
    const s = await state();
    const saved = `origin/${s.branches.filter((b) => b.name.startsWith("before-rewind-")).at(-1)?.name}`;
    const at = await clone(s.session.cloneUrl);

    assert.ok((await git("-C", at, "ls-tree", "-r", "--name-only", saved)).trim().split("\n").includes("bin/wordfreq.js"));
    assert.match(await git("-C", at, "show", `${saved}:README.md`), /node bin\/wordfreq\.js book\.txt/);
  });
});
