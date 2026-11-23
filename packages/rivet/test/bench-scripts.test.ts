import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const FAKE_CLI = `#!/bin/sh
echo "$*" >> "$FAKE_LOG"
case "$*" in
  "container inspect grove-qs"|"container inspect grove-perf-git"|"image inspect "*) exit 0 ;;
  *" exists") echo false; exit 0 ;;
  *"many.ts create "*) echo "r0 secret-token-0 5 -"; exit 0 ;;
  *"many.ts delete "*) while read -r n; do echo "deleting $n" >> "$FAKE_LOG"; echo "$n deleted 1 -"; done; exit 0 ;;
  *MemAvailable*) echo 99999; exit 0 ;;
  *memory.max*) echo max; exit 0 ;;
  *"memory.current"*) echo 0; exit 0 ;;
  *"df -Pk"*) echo 99999; exit 0 ;;
esac
exit 1
`;

describe("benchmark scripts own what they remove", () => {
  let dir = "";
  let server: Server;
  let port = 0;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "grove-bench-test-"));
    writeFileSync(join(dir, "cli"), FAKE_CLI);
    chmodSync(join(dir, "cli"), 0o755);

    const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

    git("init", "-q", "-b", "master", "src");
    writeFileSync(join(dir, "src", "a.txt"), "a\n");
    git("-C", "src", "add", "a.txt");
    git("-C", "src", "commit", "-qm", "a");
    server = createServer((_, res) => res.end("ok"));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

    // SAFETY: a server listening on a TCP host and port has an AddressInfo address.
    port = (server.address() as AddressInfo).port;
  });

  after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const run = async (script: string, args: string[], env: Record<string, string>, stopWhen?: RegExp) => {
    const log = join(dir, `${script}.log`);

    writeFileSync(log, "");

    const child = spawn("bash", [join(ROOT, "scripts", script), ...args], {
      cwd: ROOT, timeout: 120_000,
      env: { ...process.env, CONTAINER_CLI: join(dir, "cli"), FAKE_LOG: log, GROVE_PORT: String(port), ...env },
    });

    let stderr = "";

    child.stderr.on("data", (b: Buffer) => { stderr += b.toString(); });
    child.stdout.resume();

    const watching = stopWhen && setInterval(() => {
      if (stopWhen.test(readFileSync(log, "utf8"))) setTimeout(() => child.kill("SIGTERM"), 1000);
    }, 200);

    const status = await new Promise<number | null>((done) => child.on("close", done));

    if (watching) clearInterval(watching);

    return { status, stderr, calls: readFileSync(log, "utf8").split("\n").filter((l) => l !== "") };
  };

  const removals = (calls: string[]) => calls.filter((c) => /^(rm|rmi|container rm|image rm)\b/.test(c));

  it("perf.sh stops before touching a plain git container it did not create", async () => {
    const { status, stderr, calls } = await run("perf.sh", ["measure"], { PERF_REPO: join(dir, "src"), PERF_OUT: join(dir, "perf-out") });

    assert.equal(status, 2);
    assert.match(stderr, /a container named grove-perf-git exists already; perf\.sh removes only what it creates: remove it, or set GIT_CONTAINER/);
    assert.deepEqual(removals(calls), []);
    assert.deepEqual(calls.filter((c) => /^(run|build|create)\b/.test(c)), []);
  });

  it("bench.sh, failing in any part, removes no container it did not create", async () => {
    const { status, calls } = await run("bench.sh", ["sessions"], {
      EXPRESS_REPO: join(dir, "src"), EXPRESS_URL: join(dir, "src"), BENCH_OUT: join(dir, "bench-out"), BENCH_SOURCES: join(dir, "sources"),
      SESSIONS: "1", COMMITS: "1", IDLE: "0",
    });

    assert.equal(status, 1);
    assert.deepEqual(removals(calls), []);
  });

  it("sessions.sh stopped by TERM after it made a repository deletes that repository and only it, and passes no token to the container's command line", async () => {
    const { status, calls } = await run("sessions.sh", ["churn"], { SESSIONS: "1", COMMITS: "1", IDLE: "60", SESS_OUT: join(dir, "sessions-out") }, /many\.ts create/);

    assert.equal(status, 143);
    assert.deepEqual(calls.filter((c) => c.startsWith("deleting")), ["deleting r0"]);
    assert.deepEqual(calls.filter((c) => c.includes("secret-token")), []);
  });

  it("bench-artifacts.sh makes exactly the operations it plans, 87 by default, deletes included, and puts no token on a command line", async () => {
    const fakes = join(dir, "fakes");
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "curl"), `#!/bin/sh
printf '%s\\n' "curl $*" >> "$FAKE_LOG"
case "$*" in
  *"-w "*) echo "0.016 0.044 0.073" ;;
  *"/tokens"*) echo '{"result":{"plaintext":"repo-secret"}}' ;;
  *"-X POST"*) echo '{"result":{"remote":"https://art.invalid/r.git"}}' ;;
  *) echo '{}' ;;
esac
`);
    writeFileSync(join(fakes, "git"), `#!/bin/sh
case "$*" in
  *art.invalid*|*" origin"*|*"origin HEAD"*)
    printf '%s\\n' "git $*" >> "$FAKE_LOG"
    case "$1" in clone) for last; do :; done; ${real} init -q "$last" ;; esac
    exit 0 ;;
esac
exec ${real} "$@"
`);
    chmodSync(join(fakes, "curl"), 0o755);
    chmodSync(join(fakes, "git"), 0o755);
    writeFileSync(join(dir, "cf-token"), "cf-secret\n");

    const env = { PATH: `${fakes}:${process.env.PATH ?? ""}`, CF_ACCOUNT: "0", CF_TOKEN_FILE: join(dir, "cf-token"), PERF_REPO: join(dir, "src"), PERF_OUT: join(dir, "art-out") };
    const { status, calls } = await run("bench-artifacts.sh", [], env);
    const notes = readFileSync(join(dir, "art-out", "notes.txt"), "utf8");

    assert.equal(status, 0);
    assert.equal(calls.length, 87);
    assert.match(notes, /87 operations planned/);
    assert.match(notes, /operations counted, the deletes reserved for every repository made included: 87/);
    assert.deepEqual(calls.filter((c) => c.includes("secret")), []);
    assert.equal((await run("bench-artifacts.sh", [], { ...env, MAX_OPS: "86", PERF_OUT: join(dir, "art-out-2") })).calls.length, 0);
  });
});
