import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const FAKE_CLI = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
case "$*" in
  "container inspect grove-qs"|"container inspect grove-perf-git"|"image inspect "*) exit 0 ;;
  "rm -f "*|"rmi -f "*) [ -z "$FAKE_RM_FAILS" ]; exit ;;
  *" exists") for a; do ns=$last; last=$a; done; if grep -qx "$ns" "$FAKE_STATE.ns" 2>/dev/null; then echo true; else echo false; fi; exit 0 ;;
  *"many.ts create "*|*"many.ts fork "*)
    set -- $(printf '%s' "$*" | sed 's/.*many\\.ts [a-z]* //')
    echo "$1" >> "$FAKE_STATE.ns"
    i=$3
    while [ "$i" -lt $(($3 + $4)) ]; do echo "$2$i" >> "$FAKE_STATE"; echo "$2$i secret-token-$i 5 -"; i=$((i + 1)); done
    for n in $FAKE_LOST; do echo "$n" >> "$FAKE_STATE"; done
    exit 0 ;;
  *"many.ts list "*) [ -z "$FAKE_DOWN" ] || exit 1; cat "$FAKE_STATE" 2>/dev/null; exit 0 ;;
  *"many.ts delete "*)
    [ -z "$FAKE_DOWN" ] || exit 1
    failed=0
    while read -r n; do
      echo "deleting $n" >> "$FAKE_LOG"
      if [ "$n" = "$FAKE_REFUSE" ]; then echo "$n - refused"; failed=1; continue; fi
      grep -vx "$n" "$FAKE_STATE" > "$FAKE_STATE.left"; mv "$FAKE_STATE.left" "$FAKE_STATE"; echo "$n deleted 1 -"
    done
    exit $failed ;;
  *MemAvailable*) echo 99999; exit 0 ;;
  *memory.max*) echo max; exit 0 ;;
  *"df -Pk"*) echo 99999; exit 0 ;;
esac
exit 1
`;

describe("benchmark scripts own what they remove and report what failed", () => {
  let dir = "";
  let server: Server;
  let port = 0;
  let runs = 0;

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
    const n = ++runs;
    const log = join(dir, `log-${n}`);
    const state = join(dir, `server-${n}`);

    writeFileSync(log, "");
    writeFileSync(state, "");

    const child = spawn("bash", [join(ROOT, "scripts", script), ...args], {
      cwd: ROOT, timeout: 120_000,
      env: { ...process.env, CONTAINER_CLI: join(dir, "cli"), FAKE_LOG: log, FAKE_STATE: state, GROVE_PORT: String(port), OUT_DIR: join(dir, `out-${n}`), ...env },
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (b: Buffer) => { stdout += b.toString(); });
    child.stderr.on("data", (b: Buffer) => { stderr += b.toString(); });

    const watching = stopWhen && setInterval(() => {
      if (stopWhen.test(readFileSync(log, "utf8"))) setTimeout(() => child.kill("SIGTERM"), 1000);
    }, 200);

    const status = await new Promise<number | null>((done) => child.on("close", done));

    if (watching) clearInterval(watching);

    const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter((l) => l !== "");

    return { status, stdout, stderr, calls: lines(log), left: lines(state) };
  };

  const removals = (calls: string[]) => calls.filter((c) => /^(rm|rmi|container rm|image rm)\b/.test(c));
  const churn = (env: Record<string, string> = {}) => run("sessions.sh", ["churn"], { SESSIONS: "1", COMMITS: "1", IDLE: "60", SESS_OUT: join(dir, `sess-${runs + 1}`), ...env }, /many\.ts create/);

  it("perf.sh stops before touching a plain git container it did not create", async () => {
    const { status, stderr, calls } = await run("perf.sh", ["measure"], { PERF_REPO: join(dir, "src"), PERF_OUT: join(dir, "perf-out") });

    assert.equal(status, 2);
    assert.match(stderr, /a container named grove-perf-git exists already; perf\.sh removes only what it creates: remove it, or set GIT_CONTAINER/);
    assert.deepEqual(removals(calls), []);
    assert.deepEqual(calls.filter((c) => /^(run|build|create)\b/.test(c)), []);
  });

  it("bench.sh, failing in any part, removes no container it did not create and writes a summary saying what failed", async () => {
    const out = join(dir, "bench-out");

    const { status, calls } = await run("bench.sh", ["sessions"], {
      EXPRESS_REPO: join(dir, "src"), BENCH_OUT: out, SESSIONS: "1", COMMITS: "1", IDLE: "0",
    });

    assert.equal(status, 1);
    assert.deepEqual(removals(calls), []);
    assert.match(readFileSync(join(out, "summary.md"), "utf8"), /The run failed; its figures are partial:\n\n- sessions failed \(exit 1\)/);
  });

  it("sessions.sh stopped by TERM after it made a repository deletes that repository, leaves the server empty, and passes no token to the container's command line", async () => {
    const { status, calls, left } = await churn();

    assert.equal(status, 143);
    assert.deepEqual(calls.filter((c) => c.startsWith("deleting")), ["deleting r0"]);
    assert.deepEqual(left, []);
    assert.deepEqual(calls.filter((c) => c.includes("secret-token")), []);
  });

  it("a repository made whose reply was lost is found by listing the run's own namespace and deleted", async () => {
    const { status, calls, left } = await churn({ FAKE_LOST: "r5" });

    assert.equal(status, 143);
    assert.deepEqual(calls.filter((c) => c.startsWith("deleting")), ["deleting r0", "deleting r5"]);
    assert.deepEqual(left, []);
  });

  it("a delete the server refuses, or a delete call that fails, keeps the repository recorded, names it at the end and fails the run", async () => {
    for (const env of [{ FAKE_REFUSE: "r0" }, { FAKE_DOWN: "1" }]) {
      const { status, stderr, left } = await churn(env);

      assert.equal(status, 143);
      assert.match(stderr, /could not delete 1 repositories this run made: churn-[0-9]+\/r0\n/);
      assert.deepEqual(left, ["r0"]);
    }
  });

  it("sessions.sh run to its end reports an empty memory sample as a missing figure and exits 1", async () => {
    const out = join(dir, "sess-full");
    const { status, left } = await run("sessions.sh", ["churn"], { SESSIONS: "1", COMMITS: "1", IDLE: "0", SESS_OUT: out });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "status.txt"), "utf8"), /^missing: container anon peak \(100 ms samples\)$/m);
    assert.deepEqual(left, []);
  });

  it("create-rate.sh counts each round against its own size: every create made, no failure", async () => {
    const { status, stdout } = await run("create-rate.sh", [], { ROUNDS: "3:1", NAMESPACES: "1", PER_NAMESPACE: "1", PER_AT_ONCE: "1" });

    assert.match(stdout, /^failed in all: 0$/m);
    assert.equal(status, 0);
  });

  it("a container whose removal fails fails the run and is named", () => {
    const done = spawnSync("bash", ["-c", '. scripts/bench-lib.sh; CLI=$CONTAINER_CLI; start_work; own_container c1; exit 0'], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, CONTAINER_CLI: join(dir, "cli"), FAKE_LOG: join(dir, "rm-log"), FAKE_RM_FAILS: "1" },
    });

    assert.equal(done.status, 1);
    assert.match(done.stderr, /could not remove container c1/);
  });

  it("bench.sh refuses a source it was given that is not there, before it writes anything", async () => {
    const out = join(dir, "never");
    const { status, stderr } = await run("bench.sh", ["sessions"], { EXPRESS_REPO: join(dir, "absent.git"), BENCH_OUT: out });

    assert.equal(status, 2);
    assert.match(stderr, /EXPRESS_REPO .*absent\.git is not a repository with branch master/);
    assert.equal(existsSync(join(dir, "absent.git")), false);
    assert.equal(existsSync(out), false);
  });

  it("bench.sh writes its summary when a source it fetches cannot be fetched", async () => {
    const out = join(dir, "fetch-out");
    const { status } = await run("bench.sh", ["sessions"], { EXPRESS_URL: join(dir, "absent.git"), BENCH_SOURCES: join(dir, "sources"), BENCH_OUT: out });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "summary.md"), "utf8"), /- express: could not fetch/);
  });

  it("counts with a leading zero, or more workers than many.ts takes, are refused", () => {
    const bench = spawnSync("bash", [join(ROOT, "scripts", "bench.sh"), "--plan"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, CONTAINER_CLI: join(dir, "cli"), FAKE_LOG: join(dir, "zero-log"), RUNS: "08" } });
    const many = spawnSync(process.execPath, ["--import", "tsx", "scripts/many.ts", "create", "ns", "r", "0", "1", "99999999999999999999"], { cwd: join(ROOT, "packages", "rivet"), encoding: "utf8" });

    assert.equal(bench.status, 2);
    assert.match(bench.stderr, /RUNS must be a whole number, got '08'/);
    assert.equal(many.status, 2);
  });

  it("dev.sh sh and bench-server.sh refuse a target the caller did not name, and touch nothing", async () => {
    const fakes = join(dir, "remote-fakes");

    mkdirSync(fakes, { recursive: true });

    for (const tool of ["ssh", "rsync"]) {
      writeFileSync(join(fakes, tool), `#!/bin/sh\nprintf '%s\\n' "${tool} $*" >> "$FAKE_LOG"\n`);
      chmodSync(join(fakes, tool), 0o755);
    }

    const path = `${fakes}:${process.env.PATH ?? ""}`;
    const named = { PATH: path, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_PORT: "8793" };
    const unnamed = await run("dev.sh", ["sh", "true"], { PATH: path, GROVE_HOST: "u@h" });
    const partly = await run("bench-server.sh", [], { ...named, GROVE_DIR: "" });
    const main = await run("bench-server.sh", [], { ...named, GROVE_CONTAINER: "grove", GROVE_DIR: "/root/grove" });
    const full = await run("bench-server.sh", ["--plan"], named);

    assert.equal(unnamed.status, 2);
    assert.match(unnamed.stderr, /dev\.sh sh syncs with --delete into GROVE_DIR: name it/);
    assert.deepEqual(unnamed.calls, []);
    assert.equal(partly.status, 2);
    assert.deepEqual(partly.calls, []);
    assert.equal(main.status, 2);
    assert.match(main.stderr, /the main instance/);
    assert.deepEqual(main.calls, []);
    assert.equal(full.status, 0);
    assert.deepEqual(full.calls.map((c) => c.split(" ")[0]), ["rsync", "ssh", "ssh"]);
    assert.match(full.calls[2] ?? "", /cd \/root\/grove-perf && GROVE_CONTAINER=grove-perf GROVE_DIR=\/root\/grove-perf GROVE_PORT=8793 .*scripts\/bench\.sh --plan/);
  });

  describe("bench-artifacts.sh", () => {
    const fakes = () => join(dir, "art-fakes");

    before(() => {
      const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

      mkdirSync(fakes(), { recursive: true });
      writeFileSync(join(fakes(), "curl"), `#!/bin/sh
printf '%s\\n' "curl $*" >> "$FAKE_LOG"
case "$*" in *http_code*) ;; *) echo "0.016 0.044 0.073"; exit 0 ;; esac
body=
while [ $# -gt 0 ]; do [ "$1" = -o ] && body=$2; shift; done
case "$(cat "$FAKE_LOG" | tail -1)" in
  *"-X DELETE"*)
    case "$FAKE_DELETE" in
      refuse) echo '{"success":false,"errors":[{"message":"delete refused"}]}' > "$body"; printf 200 ;;
      broken) echo 'gateway' > "$body"; printf 502 ;;
      *) echo '{"success":true,"result":{}}' > "$body"; printf 200 ;;
    esac ;;
  *"/tokens"*) echo '{"success":true,"result":{"plaintext":"repo-secret"}}' > "$body"; printf 200 ;;
  *) echo '{"success":true,"result":{"remote":"https://art.invalid/r.git"}}' > "$body"; printf 200 ;;
esac
`);
      writeFileSync(join(fakes(), "git"), `#!/bin/sh
case "$*" in
  *art.invalid*|*" origin"*|*"origin HEAD"*)
    printf '%s\\n' "git $*" >> "$FAKE_LOG"
    case "$1" in clone) for last; do :; done; ${real} init -q "$last" ;; esac
    exit 0 ;;
esac
exec ${real} "$@"
`);
      chmodSync(join(fakes(), "curl"), 0o755);
      chmodSync(join(fakes(), "git"), 0o755);
      writeFileSync(join(dir, "cf-token"), "cf-secret\n");
    });

    const env = (out: string, more: Record<string, string> = {}) => ({
      PATH: `${fakes()}:${process.env.PATH ?? ""}`, CF_ACCOUNT: "0", CF_TOKEN_FILE: join(dir, "cf-token"), PERF_REPO: join(dir, "src"), PERF_OUT: join(dir, out), ...more,
    });

    it("makes exactly the operations it plans, 87 by default, deletes included, and puts no token on a command line", async () => {
      const { status, calls } = await run("bench-artifacts.sh", [], env("art-out"));
      const notes = readFileSync(join(dir, "art-out", "notes.txt"), "utf8");

      assert.equal(status, 0);
      assert.equal(calls.length, 87);
      assert.match(notes, /87 operations planned/);
      assert.match(notes, /operations counted, the deletes reserved for every repository made included: 87/);
      assert.deepEqual(calls.filter((c) => c.includes("secret")), []);
      assert.equal((await run("bench-artifacts.sh", [], env("art-out-2", { MAX_OPS: "86" }))).calls.length, 0);
    });

    it("a delete the API refuses or answers with an HTTP error fails the run, and each repository left is listed with the command to delete it", async () => {
      for (const mode of ["refuse", "broken"]) {
        const { status, stderr } = await run("bench-artifacts.sh", [], env(`art-${mode}`, { FAKE_DELETE: mode }));
        const listed = stderr.match(/^ {2}curl -X DELETE .*\/repos\/[a-z]+-[0-9]+-[0-9]+$/gm) ?? [];

        assert.equal(status, 1, mode);
        assert.match(stderr, /could not delete 10 repositories on Cloudflare Artifacts; they cost money until deleted:/, mode);
        assert.equal(listed.length, 10, mode);
        assert.match(readFileSync(join(dir, `art-${mode}`, "status.txt"), "utf8"), /^failed: delete of express-[0-9]+-[0-9]+/m, mode);
      }
    });
  });
});
