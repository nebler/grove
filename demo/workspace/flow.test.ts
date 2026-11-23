import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, it } from "node:test";

const PORT = 8791;
const API = `http://127.0.0.1:${PORT}/api`;

interface Commit {
  oid: string;
  message: string;
}

interface Line {
  name: string;
  cloneUrl: string;
  step: number;
  steps: number;
  working: boolean;
  error: string | null;
  fork: { at: string; forkMs: number; mode: string } | null;
  commits: Commit[];
}

interface State {
  session: Line;
  forks: Line[];
  branches: { name: string; oid: string }[];
  repositories: { name: string; role: string }[];
}

const BUILD = [
  "Export the API and show it in the README",
  "Rank the most frequent words",
  "Ignore case and punctuation",
  "Count each word",
  "Split a text into words",
  "Start wordfreq: a README and a package",
];

async function call<T>(method: string, path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { method });
  const body = await res.json();

  assert.equal(res.status, 200, JSON.stringify(body));

  return body;
}

const state = () => call<State>("GET", "/state");

let server: ChildProcess;

async function settled(): Promise<State> {
  for (let i = 0; i < 600 && server.exitCode === null; i++) {
    const s = await state().catch(() => null);
    const lines = s === null ? [] : [s.session, ...s.forks];

    if (s !== null && lines.every((l) => !l.working)) return s;

    await sleep(100);
  }

  throw new Error(server.exitCode === null ? "the agents did not finish in a minute" : `the demo server exited with ${server.exitCode}`);
}

const messages = (l: Line) => l.commits.map((c) => c.message);

describe("the workspace demo", () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-demo-"));
  let rewoundFrom = "";
  let forkPoint = "";

  before(() => {
    server = spawn(process.execPath, ["--import", "tsx", "server.ts"], { cwd: import.meta.dirname, env: { ...process.env, DEMO_PORT: String(PORT), STEP_MS: "1100" }, stdio: "ignore" });
  });

  after(() => {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it("the scripted agent commits its six steps on main", async () => {
    const s = await settled();

    assert.deepEqual(messages(s.session), BUILD);
    assert.equal(s.session.error, null);
  });

  it("continuing from an older commit saves the old line as a branch and redoes the steps after it", async () => {
    const s = await state();

    rewoundFrom = s.session.commits[0]?.oid ?? "";

    const third = s.session.commits[3];
    const view = await call<{ files: { path: string }[]; changes: { path: string; status: string; before: string }[] }>("GET", `/commit?repo=workspace&oid=${third?.oid}`);

    assert.deepEqual(view.files.map((f) => f.path), ["README.md", "package.json", "src/count.js", "src/words.js"]);
    assert.deepEqual(view.changes.map((c) => [c.path, c.status, c.before]), [["src/count.js", "added", ""]]);
    assert.deepEqual(await call("POST", `/continue?oid=${third?.oid}`), { saved: "before-rewind-1" });

    const after = await settled();

    assert.deepEqual(messages(after.session), BUILD);
    assert.deepEqual(after.session.commits.slice(3), s.session.commits.slice(3));
    assert.notEqual(after.session.commits[0]?.oid, rewoundFrom);
    assert.deepEqual(after.branches, [{ name: "before-rewind-1", oid: rewoundFrom }, { name: "main", oid: after.session.commits[0]?.oid }]);
  });

  it("forking makes three actor forks that go on from the same commit with their own plans", async () => {
    forkPoint = (await state()).session.commits[0]?.oid ?? "";

    await call("POST", "/fork");

    const s = await settled();

    assert.deepEqual(s.forks.map((f) => [f.name, f.fork?.at, f.fork?.mode, f.error]), [
      ["try1-tests", forkPoint, "fork", null],
      ["try1-cli", forkPoint, "fork", null],
      ["try1-speed", forkPoint, "fork", null],
    ]);
    assert.deepEqual(s.forks.map((f) => messages(f).slice(0, 3)), [
      ["Run the tests with node --test", "Test counting and ranking", "Test splitting words"],
      ["Document the command", "Read standard input when no file is given", "Add a wordfreq command"],
      ["Add a benchmark", "Keep only the n largest while ranking", "Count with a Map"],
    ]);

    for (const f of s.forks) assert.deepEqual(f.commits.slice(3), s.session.commits);
  });

  it("keeping a fork makes it the session and keeps every other repository", async () => {
    const s = await call<State>("POST", "/keep?name=try1-cli");

    assert.equal(s.session.name, "try1-cli");
    assert.deepEqual(s.forks, []);
    assert.deepEqual(s.repositories.map((r) => [r.name, r.role]), [
      ["workspace", "earlier session"],
      ["try1-tests", "fork not kept"],
      ["try1-cli", "session"],
      ["try1-speed", "fork not kept"],
    ]);
  });

  it("a git clone of the session has the timeline's commits, its files and the rewound branch", async () => {
    const s = await state();
    const clone = join(dir, "clone");
    const git = (...args: string[]) => execFileSync("git", ["-C", clone, ...args], { encoding: "utf8" });

    execFileSync("git", ["clone", "--quiet", s.session.cloneUrl, clone]);

    assert.deepEqual(git("log", "--format=%H %s").trim().split("\n"), s.session.commits.map((c) => `${c.oid} ${c.message}`));
    assert.equal(git("rev-parse", "origin/before-rewind-1").trim(), rewoundFrom);
    assert.deepEqual(git("ls-files").trim().split("\n"), ["README.md", "bin/wordfreq.js", "package.json", "src/count.js", "src/index.js", "src/top.js", "src/words.js"]);
    assert.match(readFileSync(join(clone, "README.md"), "utf8"), /wordfreq book\.txt/);
    assert.equal(s.session.commits[3]?.oid, forkPoint);
  });
});
