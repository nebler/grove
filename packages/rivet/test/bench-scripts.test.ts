import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const FAKE_CLI = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
if [ -n "$FAKE_STATE" ] && [ ! -e "$FAKE_STATE.seeded" ]; then
  : > "$FAKE_STATE.seeded"; [ -z "$FAKE_SEED_CTRS" ] || printf '%s\\n' "$FAKE_SEED_CTRS" >> "$FAKE_STATE.ctrs"; [ -z "$FAKE_SEED_VOLS" ] || printf '%s\\n' "$FAKE_SEED_VOLS" >> "$FAKE_STATE.vols"
fi
arg() { prev=; for a; do [ "$prev" != "$want" ] || { echo "$a"; return; }; prev=$a; done; }
gone() { grep -v "^$2 " "$FAKE_STATE.$1" > "$FAKE_STATE.$1.left" 2>/dev/null; mv "$FAKE_STATE.$1.left" "$FAKE_STATE.$1"; }
case "$*" in
  "container inspect grove-perf-git") [ -z "$FAKE_NO_GIT" ]; exit ;;
  "container exists "*) [ -n "$FAKE_NAME_TAKEN" ]; exit ;;
  "volume inspect "*) [ -n "$FAKE_VOLUME_EXISTS" ]; exit ;;
  "volume create "*)
    [ "$FAKE_SLOW" != volume-create ] || sleep 4; [ -z "$FAKE_VOLUME_CREATE_FAILS" ] || exit 125
    for name; do :; done; echo "$name $(want=--label arg "$@")" >> "$FAKE_STATE.vols"
    [ "$FAKE_SLOW" != after-volume-create ] || sleep 4; [ -z "$FAKE_VOLUME_CREATE_FAILS_AFTER" ] || exit 125; exit 0 ;;
  "volume rm "*) [ -z "$FAKE_VOLUME_RM_FAILS" ] || exit 1; gone vols "$3"; exit 0 ;;
  "volume ls -q --filter label="*) awk -v l="\${5#label=}" '$2 == l { print $1 }' "$FAKE_STATE.vols" 2>/dev/null; exit 0 ;;
  "ps -a -q --filter label="*) awk -v l="\${5#label=}" '$2 == l { print $1 }' "$FAKE_STATE.ctrs" 2>/dev/null; exit 0 ;;
  "create "*)
    [ "$FAKE_SLOW" != create ] || sleep 4
    [ -z "$FAKE_CREATE_FAILS" ] || exit 125
    n=$(($(cat "$FAKE_STATE.ids" 2>/dev/null | wc -l) + 1)); id=$(printf 'c0ffee%06d' "$n"); echo "$id" >> "$FAKE_STATE.ids"
    echo "$id $(want=--label arg "$@")" >> "$FAKE_STATE.ctrs"
    [ "$FAKE_SLOW" != after-create ] || sleep 4; [ -z "$FAKE_CREATE_NO_CIDFILE" ] || exit 125
    cid=$(want=--cidfile arg "$@"); [ -z "$cid" ] || printf '%s' "$id" > "$cid"
    echo "$id"; exit 0 ;;
  "start "*) [ "$FAKE_SLOW" != start ] || sleep 4; [ -z "$FAKE_START_FAILS" ] || exit 125; exit 0 ;;
  "stop "*) [ "$FAKE_SLOW" != stop ] || sleep 4; exit 0 ;;
  "rm c0ffee"*|"rm -f c0ffee"*|"rm -f d00d"*|"rm d00d"*) [ -z "$FAKE_RM_FAILS" ] || exit 1; for id; do :; done; gone ctrs "$id"; exit 0 ;;
  *" node -e "*) exit 0 ;;
  "container inspect "*|"image inspect "*) exit 0 ;;
  "logs "*) [ -z "$FAKE_LOGS_DOWN" ] || exit 1; echo "grove: git on http://0.0.0.0:8787/<namespace>/<repo>.git"; [ -z "$FAKE_LIMITS" ] || echo "grove: test limits in effect: GROVE_TEST_MAX_PUSH_BYTES=134217728 GROVE_TEST_MAX_OBJECTS=250000 GROVE_TEST_MAX_INFLATED_BYTES=8589934592"; exit 0 ;;
  "rm -f "*|"rmi -f "*) [ -z "$FAKE_RM_FAILS" ]; exit ;;
  *" exists") for a; do ns=$last; last=$a; done; if grep -qx "$ns" "$FAKE_STATE.ns" 2>/dev/null; then echo true; else echo false; fi; exit "\${FAKE_EXISTS_STATUS:-0}" ;;
  *"api.ts "*" create "*|*"api.ts "*" fork "*) echo '{ "token": "secret-api-token", "forkMs": 5 }'; exit "\${FAKE_API_STATUS:-0}" ;;
  *"many.ts create "*|*"many.ts fork "*)
    [ "$FAKE_SLOW" != part ] || sleep 4
    set -- $(printf '%s' "$*" | sed 's/.*many\\.ts [a-z]* //')
    echo "$1" >> "$FAKE_STATE.ns"
    i=$3
    while [ "$i" -lt $(($3 + $4)) ]; do echo "$1 $2$i" >> "$FAKE_STATE"; echo "$2$i secret-token-$i 5 -"; i=$((i + 1)); done
    for n in $FAKE_LOST; do echo "$1 $n" >> "$FAKE_STATE"; done
    exit "\${FAKE_CREATE_STATUS:-0}" ;;
  *"many.ts list "*) [ -z "$FAKE_DOWN" ] || exit 1; for a; do ns=$a; done; awk -v ns="$ns" '$1 == ns { print $2 }' "$FAKE_STATE"; exit 0 ;;
  *"many.ts delete "*)
    [ -z "$FAKE_DOWN" ] || exit 1
    for a; do ns=$prev; prev=$a; done
    failed=0
    while read -r n; do
      echo "deleting $n" >> "$FAKE_LOG"
      if [ "$n" = "$FAKE_REFUSE" ]; then echo "$n - refused"; failed=1; continue; fi
      grep -vx "$ns $n" "$FAKE_STATE" > "$FAKE_STATE.left"; mv "$FAKE_STATE.left" "$FAKE_STATE"; echo "$n deleted 1 -"
    done
    exit $failed ;;
  *" sampler /tmp/grove-bench-sampling-"*) [ -n "$FAKE_NO_SAMPLES" ] || echo "\${FAKE_ANON-100}"; [ -z "$FAKE_SAMPLER_FAILS" ] || exit 1; exit 0 ;;
  *"cat /proc/meminfo"*) [ -n "\${FAKE_MEM_AVAILABLE-99999}" ] || exit 1; echo "MemAvailable: $((\${FAKE_MEM_AVAILABLE-99999} * 1024)) kB"; exit 0 ;;
  *"cat /sys/fs/cgroup/memory.max"*) m=\${FAKE_MEM_MAX:-max}; [ "$m" = max ] && echo max || echo $((m * 1048576)); exit 0 ;;
  *"du -sb /root/.rivetkit"*) echo "\${FAKE_DATA_BYTES-1048576} /root/.rivetkit"; exit 0 ;;
  *VmRSS*) echo "\${FAKE_RSS-50}"; exit 0 ;;
  *"cat /sys/fs/cgroup/memory.stat"*) [ -z "\${FAKE_ANON-100}" ] || echo "anon $((\${FAKE_ANON-100} * 1048576))"; exit 0 ;;
  *"df -Pk /root/.rivetkit"*) d=\${FAKE_DISK-999999 999999}; [ -n "$d" ] || exit 1; echo "Filesystem 1024-blocks Used Available Capacity Mounted"; echo "data $((\${d% *} * 1024)) 0 $((\${d#* } * 1024)) 50% /root/.rivetkit"; exit 0 ;;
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
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "curl"), `#!/bin/sh\nfor url; do :; done\nexec "${process.execPath}" -e 'fetch(process.argv[1]).then(() => process.exit(0), () => process.exit(7))' "$url"\n`);
    writeFileSync(join(dir, "bin", "bash-without-its-clock"), `#!/bin/sh\nexec bash -c 'unset EPOCHREALTIME; . "$0"' "$@"\n`);
    chmodSync(join(dir, "bin", "curl"), 0o755);
    mkdirSync(join(dir, "logged-sleep"));
    writeFileSync(join(dir, "logged-sleep", "sleep"), `#!/bin/sh\necho "sleep $*" >> "$FAKE_LOG"\nexec ${spawnSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim()} "$@"\n`);
    chmodSync(join(dir, "logged-sleep", "sleep"), 0o755);
    chmodSync(join(dir, "bin", "bash-without-its-clock"), 0o755);

    if (spawnSync("sh", ["-c", "command -v pgrep"]).status !== 0) {
      writeFileSync(join(dir, "bin", "pgrep"), `#!/bin/sh\n[ "$1" = -P ] || exit 2\ncat /proc/[0-9]*/stat 2>/dev/null | awk -v p="$2" '{ pid = $1; sub(/.*\\) /, ""); if ($2 == p) { print pid; f = 1 } } END { exit !f }'\n`);
      chmodSync(join(dir, "bin", "pgrep"), 0o755);
    }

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

  const onPath = (...bins: string[]) => [...bins, join(dir, "bin"), process.env.PATH ?? ""].join(":");

  const run = async (script: string, args: string[], env: Record<string, string>, stopWhen?: RegExp, shell = "bash") => {
    const n = ++runs;
    const log = join(dir, `log-${n}`);
    const state = join(dir, `server-${n}`);

    writeFileSync(log, "");
    writeFileSync(state, "");

    const child = spawn(shell, [join(ROOT, "scripts", script), ...args], {
      cwd: ROOT, timeout: 120_000,
      env: { ...process.env, PATH: onPath(), CONTAINER_CLI: join(dir, "cli"), FAKE_LOG: log, FAKE_STATE: state, GROVE_PORT: String(port), OUT_DIR: join(dir, `out-${n}`), ...env },
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (b: Buffer) => { stdout += b.toString(); });
    child.stderr.on("data", (b: Buffer) => { stderr += b.toString(); });

    const watching = stopWhen && setInterval(() => {
      if (!stopWhen.test(readFileSync(log, "utf8"))) return;

      clearInterval(watching);
      setTimeout(() => child.kill("SIGTERM"), 1000);
    }, 200);

    const status = await new Promise<number | null>((done) => child.on("close", done));

    if (watching) clearInterval(watching);

    const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter((l) => l !== "");

    return { status, stdout, stderr, calls: lines(log), left: lines(state).map((l) => l.split(" ")[1] ?? l) };
  };

  const fakeDf = (totalMib: number, freeMib: number) => {
    const bin = join(dir, `df-${totalMib}-${freeMib}`);

    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "df"), `#!/bin/sh\nfree=${freeMib * 1024}\ncase "$*" in *tiny-tmp*) free=1024 ;; esac\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "fake ${totalMib * 1024} 0 $free 50% /"\n`);
    chmodSync(join(bin, "df"), 0o755);

    return onPath(bin);
  };

  const removals = (calls: string[]) => calls.filter((c) => /^(rm|rmi|container rm|image rm)\b/.test(c));

  const churn = (env: Record<string, string> = {}) => run("sessions.sh", ["churn"], {
    PATH: onPath(join(dir, "logged-sleep")), SESSIONS: "1", COMMITS: "1", IDLE: "60", SESS_OUT: join(dir, `sess-${runs + 1}`), ...env,
  }, /^sleep 60$/m);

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

  const starting = (name: string, env: Record<string, string> = {}, stopWhen?: RegExp, parts = ["sessions", "forks"]) => {
    const bin = join(dir, "podman-bin");
    const out = join(dir, `start-out-${name}`);

    mkdirSync(bin, { recursive: true });
    mkdirSync(join(dir, "grove-bench-checkout"), { recursive: true });
    writeFileSync(join(bin, "podman"), FAKE_CLI);
    chmodSync(join(bin, "podman"), 0o755);
    writeFileSync(join(dir, "start-meminfo"), "MemTotal: 8000000 kB\nMemAvailable: 5120000 kB\n");

    return run("bench.sh", parts, {
      PATH: onPath(bin), EXPRESS_REPO: join(dir, "src"), BENCH_OUT: out, SESSIONS: "1", COMMITS: "1", FORKS: "1", FORK_WRITES: "0", IDLE: "0",
      BENCH_START_INSTANCES: "1", GROVE_DIR: join(dir, "grove-bench-checkout"), GROVE_MEMORY: "3g", HOST_MEMINFO: join(dir, "start-meminfo"), ...env,
    }, stopWhen).then((r) => ({ ...r, out, summary: existsSync(join(out, "summary.md")) ? readFileSync(join(out, "summary.md"), "utf8") : "" }));
  };

  const lifecycle = (calls: string[]) => calls.flatMap((c) => (/^(container exists|volume inspect|volume create|create|start|stop|rm|volume rm|volume prune|system prune|rmi) /.test(c)
    ? [c.replace(/^create .* -v (grove-bench-[0-9]+-[a-z]+):\/root\/\.rivetkit .*/, "create on $1").replace(/grove-bench-[0-9]+-/g, "grove-bench-<id>-").replace(/grove-bench-run=[0-9]+/g, "grove-bench-run=<id>")] : []));

  const removed = (calls: string[]) => lifecycle(calls).filter((c) => /^(rm|volume rm|volume prune|system prune|rmi) /.test(c));

  it("bench.sh starting its own instances makes a new volume and a new container on it for each part, runs the part on the container's id, and removes both after it", async () => {
    const { calls, summary } = await starting("each-part");
    const part = (p: string, id: string) => [`volume inspect grove-bench-<id>-${p}`, `volume create --label grove-bench-run=<id> grove-bench-<id>-${p}`, `create on grove-bench-<id>-${p}`, `start ${id}`, `stop -t 30 ${id}`, `rm ${id}`, `volume rm grove-bench-<id>-${p}`];

    assert.deepEqual(lifecycle(calls), ["container exists grove-qs", ...part("sessions", "c0ffee000001"), ...part("forks", "c0ffee000002")]);
    assert.deepEqual(calls.filter((c) => /^(exec|logs) /.test(c) && / grove-qs( |$)/.test(c)), []);
    assert.deepEqual(calls.filter((c) => c.startsWith("create ")).map((c) => c.replace(/^create --cidfile \S+ (--label grove-bench-run=)[0-9]+ .*/, "$1<id>")), ["--label grove-bench-run=<id>", "--label grove-bench-run=<id>"]);
    assert.ok(calls.some((c) => c.startsWith("exec -w /w/packages/rivet c0ffee000002 npx tsx scripts/many.ts create forks-")), calls.join("\n"));
    assert.match(summary, /^Started on a fresh instance: container c0ffee000001 on volume grove-bench-[0-9]+-sessions, both created by this run for this part, answering [0-9]+ s after it was created\./m);
    assert.match(summary, /^Started on a fresh instance: container c0ffee000002 on volume grove-bench-[0-9]+-forks, both created by this run for this part, answering [0-9]+ s after it was created\./m);
  });

  it("a part that fails on an instance bench.sh started keeps that container's log in the results before the container is removed", async () => {
    const { calls, out } = await starting("keeps-log", { FAKE_CREATE_STATUS: "1" }, undefined, ["sessions"]);
    const order = calls.filter((c) => /^(logs|stop -t 30|rm) c0ffee000001$/.test(c)).slice(-3);

    assert.deepEqual({ order, log: readFileSync(join(out, "sessions-grove.log"), "utf8") }, {
      order: ["logs c0ffee000001", "stop -t 30 c0ffee000001", "rm c0ffee000001"],
      log: "grove: git on http://0.0.0.0:8787/<namespace>/<repo>.git\n",
    });
  });

  it("bench.sh starting its own instances refuses a container name that is taken or the main instance's, before it creates anything", async () => {
    const taken = await starting("taken", { FAKE_NAME_TAKEN: "1" });
    const main = await starting("main", { GROVE_CONTAINER: "grove" });

    assert.deepEqual([taken.status, lifecycle(taken.calls).filter((c) => !c.startsWith("container exists")), existsSync(taken.out)], [2, [], false]);
    assert.match(taken.stderr, /^a container named grove-qs exists; the run creates grove-qs anew for each part and touches no container it did not create: remove it, or name another$/m);
    assert.deepEqual([main.status, lifecycle(main.calls), existsSync(main.out)], [2, [], false]);
    assert.match(main.stderr, /^grove is the main instance; a benchmark runs on an instance of its own$/m);
  });

  it("a part whose volume exists, whose volume or container cannot be made, or whose container does not start is not run, the run fails, and only what the run made is removed", async () => {
    const cases: [string, Record<string, string>, RegExp, string[]][] = [
      ["volume-exists", { FAKE_VOLUME_EXISTS: "1" }, /a volume named grove-bench-[0-9]+-sessions exists; the run uses only volumes it creates/, []],
      ["volume-fails", { FAKE_VOLUME_CREATE_FAILS: "1" }, /could not create volume grove-bench-[0-9]+-sessions/, []],
      ["create-fails", { FAKE_CREATE_FAILS: "1" }, /grove did not start in a new container grove-qs on volume grove-bench-[0-9]+-sessions/, ["volume rm grove-bench-<id>-sessions"]],
      ["start-fails", { FAKE_START_FAILS: "1" }, /grove did not start in a new container grove-qs on volume grove-bench-[0-9]+-sessions/, ["rm -f c0ffee000001", "volume rm grove-bench-<id>-sessions"]],
      ["volume-made-then-fails", { FAKE_VOLUME_CREATE_FAILS_AFTER: "1" }, /could not create volume grove-bench-[0-9]+-sessions/, ["volume rm grove-bench-<id>-sessions"]],
      ["container-made-no-cidfile", { FAKE_CREATE_NO_CIDFILE: "1" }, /grove did not start in a new container grove-qs on volume grove-bench-[0-9]+-sessions/, ["rm -f c0ffee000001", "volume rm grove-bench-<id>-sessions"]],
    ];

    for (const [name, env, said, gone] of cases) {
      const { status, calls, summary } = await starting(name, env);

      assert.deepEqual([name, status, removed(calls), calls.filter((c) => c.includes("many.ts create"))], [name, 1, gone, []]);
      assert.match(summary, new RegExp(`^- sessions not run: ${said.source}.*; the run stops here$`, "m"), name);
      assert.doesNotMatch(summary, /Started on a fresh instance/, name);
    }
  });

  it("an interrupt at any step removes exactly the volume and container the run has made by then, and nothing else", async () => {
    const both = ["rm -f c0ffee000001", "volume rm grove-bench-<id>-sessions"];

    const steps: [string, Record<string, string>, RegExp, string[]][] = [
      ["volume-create", { FAKE_SLOW: "volume-create" }, /^volume create /m, ["volume rm grove-bench-<id>-sessions"]],
      ["volume-made-not-returned", { FAKE_SLOW: "after-volume-create" }, /^volume create /m, ["volume rm grove-bench-<id>-sessions"]],
      ["container-made-no-cidfile", { FAKE_SLOW: "after-create", FAKE_CREATE_NO_CIDFILE: "1" }, /^create /m, both],
      ["create", { FAKE_SLOW: "create" }, /^create /m, both],
      ["start", { FAKE_SLOW: "start" }, /^start /m, both],
      ["part", { FAKE_SLOW: "part" }, /many\.ts create/, both],
      ["stop", { FAKE_SLOW: "stop" }, /^stop /m, both],
    ];

    for (const [name, env, when, gone] of steps) {
      const { status, calls } = await starting(`interrupt-${name}`, env, when, ["sessions"]);

      assert.deepEqual([name, status, removed(calls)], [name, 143, gone]);
    }
  });

  it("a container or volume carrying another run's label, or none, is never touched, though the run fails or is interrupted", async () => {
    const seeds = { FAKE_SEED_CTRS: "d00d00000001 grove-bench-run=1999\nd00d00000002 -", FAKE_SEED_VOLS: "grove-bench-1999-sessions grove-bench-run=1999\nold-data -" };
    const failed = await starting("seeded-failed", { ...seeds, FAKE_START_FAILS: "1" }, undefined, ["sessions"]);
    const interrupted = await starting("seeded-interrupted", { ...seeds, FAKE_SLOW: "part" }, /many\.ts create/, ["sessions"]);

    assert.deepEqual([failed.status, removed(failed.calls)], [1, ["rm -f c0ffee000001", "volume rm grove-bench-<id>-sessions"]]);
    assert.deepEqual([interrupted.status, removed(interrupted.calls)], [143, ["rm -f c0ffee000001", "volume rm grove-bench-<id>-sessions"]]);
  });

  it("a volume the run cannot remove is named with its command, and fails the run", async () => {
    const { status, summary } = await starting("volume-stays", { FAKE_VOLUME_RM_FAILS: "1" }, undefined, ["sessions"]);

    assert.equal(status, 1);
    assert.match(summary, /^- cleanup: could not remove volume (grove-bench-[0-9]+-sessions) of part sessions: podman volume rm \1$/m);
    assert.match(summary, /^- cleanup: could not remove volume (grove-bench-[0-9]+-sessions), which this run made: podman volume rm \1$/m);
  });

  it("dev.sh start takes only a volume's name, and the main instance's names are refused, before it runs anything", () => {
    const start = (env: Record<string, string>) => spawnSync("bash", [join(ROOT, "scripts", "dev.sh"), "start"], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(join(dir, "podman-bin")), FAKE_LOG: join(dir, "dev-start-log"), GROVE_HOST: "local", GROVE_CONTAINER: "grove-bench", GROVE_DIR: "/srv/grove-bench", ...env },
    });

    writeFileSync(join(dir, "dev-start-log"), "");

    const outcomes = [{ GROVE_DATA_VOLUME: "/root/grove/data" }, { GROVE_DATA_VOLUME: "../data" }, { GROVE_DATA_VOLUME: "v1", GROVE_CONTAINER: "grove" }, { GROVE_DATA_VOLUME: "v1", GROVE_DIR: "/root//grove/" }, { GROVE_DATA_VOLUME: "v1", GROVE_DIR: "" }].map((env) => start(env).status);

    assert.deepEqual(outcomes, [2, 2, 2, 2, 2]);
    assert.equal(readFileSync(join(dir, "dev-start-log"), "utf8"), "");
  });

  it("dev.sh restart, logs and sh issue main's commands (7b34f40), but for the build and install containers' memory limit, the test limits passed on, the server started directly with its allocator and young heap bounded, and a removal that fails stopping the restart", () => {
    const bin = join(dir, "dev-sh-bin");
    const log = join(dir, "dev-sh-log");
    const main = join(dir, "dev-sh-main", "scripts", "dev.sh");

    mkdirSync(bin, { recursive: true });
    mkdirSync(join(dir, "dev-sh-main", "scripts"), { recursive: true });
    writeFileSync(main, readFileSync(join(ROOT, "packages", "rivet", "test", "fixtures", "dev.sh-7b34f40")));

    for (const tool of ["ssh", "rsync"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\nprintf '%s %s\\n' "${tool}" "$*" >> "$DEV_LOG"\n`);
      chmodSync(join(bin, tool), 0o755);
    }

    const issued = (script: string) => ["restart", "logs", "sh true"].flatMap((cmd) => ["", "GROVE_TEST_MAX_PUSH_BYTES=1 GROVE_LOW_MEMORY=1 SELFHOST=1 GROVE_ENV=-eX=1"].flatMap((set) => {
      writeFileSync(log, "");
      spawnSync("bash", [script, ...cmd.split(" ")], {
        cwd: ROOT, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/", DEV_LOG: log, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_PORT: "8793", GROVE_MEMORY: "3g", ...Object.fromEntries(set.split(" ").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)])) },
      });

      return [`== ${cmd} [${set}]`, ...readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.replace(/^(ssh u@h echo )\S*( > \/root\/grove-perf\/\.revision)$/, "$1<revision>$2"))];
    }));

    const onMain = issued(main);

    const edited = onMain.map((l) => l
      .replace(" podman run --rm -e RUSTUP_TOOLCHAIN=", " podman run --rm --memory 3g -e RUSTUP_TOOLCHAIN=")
      .replace(" podman run --rm -e COREPACK_ENABLE_DOWNLOAD_PROMPT=", " podman run --rm --memory 3g -e COREPACK_ENABLE_DOWNLOAD_PROMPT=")
      .replace("podman rm -f grove-perf >/dev/null 2>&1;", "podman rm -f --ignore grove-perf >/dev/null &&")
      .replace(/(npx tsx src\/server\.ts >\/dev\/null) &&(\s+)(for i in )/, '$1 ||$2{ echo "grove-perf was not restarted: the install, the removal of the old container or the start failed" >&2; exit 1; };$2$3')
      .replace("-e GROVE_TEST_HOOKS=1 -eX=1 ", "-e GROVE_TEST_HOOKS=1 -e GROVE_TEST_MAX_PUSH_BYTES=1 -eX=1 ")
      .replace("-e MALLOC_ARENA_MAX=2 ", "-e GROVE_REQUEST_MEMORY_MIB=1152 -e MALLOC_ARENA_MAX=2 -e MALLOC_MMAP_THRESHOLD_=65536 ")
      .replace("npx tsx src/server.ts", "node --require tsx/preflight --import tsx --max-semi-space-size=4 src/server.ts"));

    assert.equal(onMain.length, 26);
    assert.equal(onMain.filter((l, k) => l !== edited[k]).length, 4);
    assert.deepEqual(issued(join(ROOT, "scripts", "dev.sh")), edited);
  });

  it("dev.sh leaves room for the engine on both start paths and respects explicit request budgets", () => {
    const bin = join(dir, "dev-caps-bin");
    const log = join(dir, "dev-caps-log");
    const flags = /-e (?:GROVE_ENGINE_DEFAULTS|GROVE_LOW_MEMORY|RIVET__\w+|_RJEM_MALLOC_CONF)=\S+/g;

    mkdirSync(bin, { recursive: true });

    for (const tool of ["ssh", "rsync"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\nprintf '%s %s\\n' "${tool}" "$*" >> "$DEV_LOG"\n`);
      chmodSync(join(bin, tool), 0o755);
    }

    const started = (cmd: string, defaults: string, memory: string, request = "") => {
      writeFileSync(log, "");
      spawnSync("bash", [join(ROOT, "scripts", "dev.sh"), cmd], {
        cwd: ROOT, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/", DEV_LOG: log, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_DATA_VOLUME: "v1", GROVE_ENGINE_DEFAULTS: defaults, GROVE_LOW_MEMORY: memory, GROVE_REQUEST_MEMORY_MIB: request },
      });

      const commands = readFileSync(log, "utf8").split("\n").filter((l) => /podman (run -d|create) /.test(l));

      assert.deepEqual(commands.map((l) => l.slice(l.search(/podman (run -d|create) /)).match(/--memory \S+|-e GROVE_REQUEST_MEMORY_MIB=\S+/g)), [["--memory 2g", `-e GROVE_REQUEST_MEMORY_MIB=${request || "1152"}`]]);

      return commands.map((l) => l.match(flags) ?? []);
    };

    for (const cmd of ["start", "restart"]) {
      assert.deepEqual(started(cmd, "0", "0"), [[]]);
      assert.deepEqual(started(cmd, "0", "engine"), [["-e GROVE_LOW_MEMORY=engine"]]);
      assert.deepEqual(started(cmd, "1", "engine"), [["-e GROVE_ENGINE_DEFAULTS=1"]]);
      assert.deepEqual(started(cmd, "1", "0", "1200"), [["-e GROVE_ENGINE_DEFAULTS=1"]]);
    }
  });

  it("dev.sh start and restart can independently leave Node and SQLite at their defaults", () => {
    const bin = join(dir, "dev-node-bin");
    const log = join(dir, "dev-node-log");

    mkdirSync(bin, { recursive: true });

    for (const tool of ["ssh", "rsync"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\nprintf '%s %s\\n' "${tool}" "$*" >> "$DEV_LOG"\n`);
      chmodSync(join(bin, tool), 0o755);
    }

    const started = (cmd: string, defaults: Record<string, string>) => {
      writeFileSync(log, "");
      spawnSync("bash", [join(ROOT, "scripts", "dev.sh"), cmd], {
        cwd: ROOT, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/", DEV_LOG: log, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_DATA_VOLUME: "v1", ...defaults },
      });

      return readFileSync(log, "utf8").split("\n").filter((l) => /podman (run -d|create) /.test(l)).map((l) => ({
        mmap: l.includes(" -e MALLOC_MMAP_THRESHOLD_=65536 "),
        heap: l.includes(" --max-semi-space-size=4 "),
        direct: / node --require tsx\/preflight --import tsx (?:--max-semi-space-size=4)? *src\/server\.ts/.test(l),
        pages: l.includes(" -e RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES=1024 "),
        pager: l.match(/RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=\d+/g) ?? [],
      }));
    };

    for (const cmd of ["restart", "start"]) {
      assert.deepEqual(started(cmd, {}), [{ mmap: true, heap: true, direct: true, pages: true, pager: [] }]);
      assert.deepEqual(started(cmd, { GROVE_NODE_DEFAULTS: "1" }), [{ mmap: false, heap: false, direct: true, pages: true, pager: [] }]);
      assert.deepEqual(started(cmd, { GROVE_LOW_MEMORY: "pager" }), [{ mmap: true, heap: true, direct: true, pages: true, pager: ["RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=49152"] }]);
      assert.deepEqual(started(cmd, { GROVE_LOW_MEMORY: "1" }), [{ mmap: true, heap: true, direct: true, pages: true, pager: ["RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=32768"] }]);
      assert.deepEqual(started(cmd, { GROVE_LOW_MEMORY: "pager", GROVE_SQLITE_DEFAULTS: "1" }), [{ mmap: true, heap: true, direct: true, pages: false, pager: [] }]);
    }
  });

  it("bench-server.sh forwards both engine settings to the server", async () => {
    const fakes = join(dir, "engine-defaults-fakes");
    const host = join(dir, "engine-defaults-host");

    mkdirSync(join(host, "grove-perf"), { recursive: true });
    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "ssh"), `#!/bin/sh
printf '%s\\n' "ssh $*" >> "$FAKE_LOG"
shift
case "$*" in *"bash -s"*) exec sh -c "$*" ;; esac
`);
    writeFileSync(join(fakes, "rsync"), `#!/bin/sh\nprintf '%s\\n' "rsync $*" >> "$FAKE_LOG"\n`);
    writeFileSync(join(fakes, "podman"), "#!/bin/sh\necho \"Error: no such container\" >&2\nexit 1\n");

    for (const tool of ["ssh", "rsync", "podman"]) chmodSync(join(fakes, tool), 0o755);

    writeFileSync(join(host, "meminfo"), "MemTotal: 8000000 kB\nMemAvailable: 5120000 kB\n");

    const { calls } = await run("bench-server.sh", [], {
      PATH: `${fakes}:${fakeDf(76000, 7000)}`, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: join(host, "grove-perf"), GROVE_PORT: "8793",
      HOST_MEMINFO: join(host, "meminfo"), EXPRESS_REPO: join(dir, "src"), WORKERD_REPO: join(dir, "src"), WORKERD_BRANCH: "master", GROVE_ENGINE_DEFAULTS: "1", GROVE_LOW_MEMORY: "engine",
    });

    const benches = calls.filter((c) => c.includes(" scripts/bench.sh"));

    assert.equal(benches.length, 1, calls.join("\n"));
    assert.match(benches[0] ?? "", /^ssh u@h cd \S+ && GROVE_CONTAINER=grove-perf .* env .* GROVE_ENGINE_DEFAULTS=1 GROVE_LOW_MEMORY=engine .*scripts\/bench\.sh$/);
  });

  it("parts on an instance bench.sh does not own run on it as it stands, and each part's section says what ran before it", async () => {
    const out = join(dir, "shared-out");
    const { calls } = await run("bench.sh", ["sessions", "forks"], { EXPRESS_REPO: join(dir, "src"), BENCH_OUT: out, SESSIONS: "1", COMMITS: "1", FORKS: "1", FORK_WRITES: "0", IDLE: "0" });
    const summary = readFileSync(join(out, "summary.md"), "utf8");
    const memory = "At the start: container anon 100 MiB, grove process RSS 50 MiB, engine process RSS 50 MiB.";

    assert.deepEqual(calls.filter((c) => /^(stop|start) /.test(c)), []);
    assert.match(summary, new RegExp(`## sessions\\n\\nStarted on the instance as it stood before this run, holding 1024 KiB of grove's data\\. ${memory}\\n`));
    assert.match(summary, /^- room estimate: [0-9]+ MiB of disk for work trees, 6 MiB beside grove's data, grove's container allowed 1091 MiB, the machine [0-9]+ MiB more$/m);
    assert.match(summary, new RegExp(`## forks\\n\\nStarted on the instance as it stood, after this run's sessions, holding 1024 KiB of grove's data\\. ${memory}\\n`));
  });

  it("the plan counts grove's disk as the largest part's when each part starts fresh, and as their sum when they share an instance, with a minute for each restart", async () => {
    const shared = await run("bench.sh", ["--plan", "sessions", "forks"], { EXPRESS_REPO: join(dir, "src") });
    const fresh = await starting("plan", { SESSIONS: "400", COMMITS: "15", FORKS: "300", FORK_WRITES: "50", IDLE: "" }, undefined, ["--plan", "sessions", "forks"]);
    const said = (stdout: string) => [/(\d+) MiB beside grove's data/, /about (\d+) minutes/, /^(for each part|the parts run one after another)/m].map((r) => stdout.match(r)?.[1]);

    assert.deepEqual([shared.status, fresh.status], [0, 0]);
    assert.deepEqual(said(shared.stdout), ["189", "9", "the parts run one after another"]);
    assert.deepEqual(said(fresh.stdout), ["146", "11", "for each part"]);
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
    const { status, left } = await run("sessions.sh", ["churn"], { SESSIONS: "1", COMMITS: "1", IDLE: "0", SESS_OUT: out, FAKE_NO_SAMPLES: "1" });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "status.txt"), "utf8"), /^missing: container anon peak \(100 ms samples\)$/m);
    assert.deepEqual(left, []);
  });

  it("the documented server run passes its room check on an 8 GB server with 5 GB available and 7 GB of disk free, and is refused with too little", async () => {
    mkdirSync(join(dir, "tiny-tmp"), { recursive: true });

    const server = {
      GROVE_CONTAINER: "grove-perf", EXPRESS_REPO: join(dir, "src"), WORKERD_REPO: join(dir, "src"), WORKERD_BRANCH: "master", FAKE_NO_GIT: "1", FAKE_LIMITS: "1",
      FAKE_MEM_AVAILABLE: "5000", FAKE_MEM_MAX: "3072", FAKE_ANON: "400", FAKE_DISK: "76000 7000", PATH: fakeDf(76000, 7000),
    };

    const fits = await run("bench.sh", ["--plan"], server);

    assert.equal(fits.status, 0, fits.stderr);
    assert.match(fits.stdout, /checks passed; nothing was created/);

    for (const [short, why] of [
      [{ FAKE_MEM_AVAILABLE: "600" }, /MiB of memory needed on grove's machine, 600 available/],
      [{ FAKE_MEM_MAX: "900" }, /MiB of memory needed in grove's container at its peak, its limit is 900/],
      [{ FAKE_DISK: "76000 5", PATH: fakeDf(76000, 5) }, /MiB of disk needed on the one filesystem of the work trees and grove's data, 5 free/],
      [{ FAKE_DISK: "" }, /could not read the free disk beside grove's data/],
      [{ FAKE_MEM_AVAILABLE: "" }, /could not read the memory available on grove's machine/],
      [{ FAKE_LOGS_DOWN: "1" }, /could not read grove's log/],
      [{ TMPDIR: join(dir, "tiny-tmp") }, /MiB of disk needed for work trees in .*tiny-tmp, 1 free/],
    ] as const) {
      const refused = await run("bench.sh", ["--plan"], { ...server, ...short });

      assert.equal(refused.status, 1, `${String(why)}: ${refused.stdout}`);
      assert.match(refused.stderr, why);
    }
  });

  it("a source whose size cannot be measured is refused with the reason, never estimated", async () => {
    const broken = join(dir, "broken-src");

    spawnSync("git", ["clone", "-q", join(dir, "src"), broken]);

    const tree = spawnSync("git", ["-C", broken, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).stdout.trim();

    rmSync(join(broken, ".git", "objects", tree.slice(0, 2), tree.slice(2)));

    const { status, stderr } = await run("bench.sh", ["--plan", "forks"], { EXPRESS_REPO: broken });

    assert.equal(status, 1);
    assert.match(stderr, /could not measure the size of .*broken-src/);
  });

  it("sources bench.sh fetches are measured again once fetched, and a run they do not fit is stopped before its parts", async () => {
    const big = join(dir, "big-src");
    const git = (...args: string[]) => spawnSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

    git("init", "-q", "-b", "master", big);
    writeFileSync(join(big, "blob.bin"), randomBytes(20 << 20));
    git("-C", big, "add", "blob.bin");
    git("-C", big, "commit", "-qm", "big");

    const out = join(dir, "refetch-out");
    const { status, calls } = await run("bench.sh", ["forks"], { EXPRESS_URL: big, BENCH_SOURCES: join(dir, "refetch-sources"), BENCH_OUT: out, FAKE_DISK: "76000 200", PATH: fakeDf(76000, 200) });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "summary.md"), "utf8"), /- not enough room once the sources were fetched:/);
    assert.deepEqual(calls.filter((c) => c.includes("many.ts create")), []);
  });

  it("a cleanup that fails is in summary.md, not only on stderr", async () => {
    const out = join(dir, "cleanup-out");
    const { status } = await run("bench.sh", ["sessions"], { EXPRESS_REPO: join(dir, "src"), BENCH_OUT: out, SESSIONS: "1", COMMITS: "1", IDLE: "0", FAKE_REFUSE: "r0" });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "summary.md"), "utf8"), /- sessions failed \(exit 1\): .*deleting: 1 failed/);
  });

  it("parallel creates whose command fails fail create-rate.sh, though every name came back", async () => {
    const { status, stdout } = await run("create-rate.sh", [], { ROUNDS: "1:1", NAMESPACES: "2", PER_NAMESPACE: "1", PER_AT_ONCE: "1", FAKE_CREATE_STATUS: "1" });

    assert.equal(status, 1);
    assert.match(stdout, /^failed in all: [1-9]/m);
  });

  it("clones at once count the clone whose checkout fails as failed, though it holds the tip", () => {
    const hooks = join(dir, "failing-template");

    mkdirSync(join(hooks, "hooks"), { recursive: true });
    writeFileSync(join(hooks, "hooks", "post-checkout"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(hooks, "hooks", "post-checkout"), 0o755);

    const tip = spawnSync("git", ["-C", join(dir, "src"), "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

    const clones = (template: string) => spawnSync("bash", ["-c", `. scripts/bench-lib.sh; W=$(mktemp -d); clones_at_once "$W" "$1" "$2" 2; s=$?; rm -rf "$W"; exit $s`, "x", join(dir, "src"), tip], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(), GIT_TEMPLATE_DIR: template },
    });

    assert.equal(clones("").status, 0);
    assert.equal(clones(hooks).status, 1);
    assert.match(clones(hooks).stdout, /^failed 2$/m);
  });

  it("bench-server.sh --plan runs bench.sh's checks over one ssh from this checkout, and syncs, writes and restarts nothing", async () => {
    const fakes = join(dir, "plan-fakes");

    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "ssh"), `#!/bin/sh\nprintf '%s\\n' "ssh $*" >> "$FAKE_LOG"\ncat > "$FAKE_LOG.stdin"\n`);
    writeFileSync(join(fakes, "rsync"), `#!/bin/sh\nprintf '%s\\n' "rsync $*" >> "$FAKE_LOG"\n`);
    chmodSync(join(fakes, "ssh"), 0o755);
    chmodSync(join(fakes, "rsync"), 0o755);

    const { status, calls } = await run("bench-server.sh", ["--plan"], {
      PATH: onPath(fakes), GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_PORT: "8793",
    });

    const sent = readFileSync(`${join(dir, `log-${runs}`)}.stdin`, "utf8");

    assert.equal(status, 0);
    assert.equal(calls.length, 1);
    assert.match(calls[0] ?? "", /^ssh u@h env GROVE_CONTAINER=grove-perf GROVE_PORT=8793 BENCH_PRECHECK=plan GROVE_DIR=\/root\/grove-perf GROVE_MEMORY=3g BENCH_START_INSTANCES=1 bash -s -- --plan$/);
    assert.ok(sent.includes(readFileSync(join(ROOT, "scripts", "bench-lib.sh"), "utf8")));
    assert.ok(!sent.includes('. "$HERE/bench-lib.sh"'));
  });

  it("create-rate.sh counts each round against its own size: every create made, no failure", async () => {
    const { status, stdout } = await run("create-rate.sh", [], { ROUNDS: "3:1", NAMESPACES: "1", PER_NAMESPACE: "1", PER_AT_ONCE: "1" });

    assert.match(stdout, /^failed in all: 0$/m);
    assert.equal(status, 0);
  });

  it("a delete the server refuses fails a run that otherwise succeeded, and names the repository", async () => {
    const { status, stderr, left } = await run("create-rate.sh", [], { ROUNDS: "1:1", NAMESPACES: "1", PER_NAMESPACE: "1", PER_AT_ONCE: "1", FAKE_REFUSE: "r0" });

    assert.equal(status, 1);
    assert.match(stderr, /could not delete 2 repositories this run made: rate-[0-9]+-1-1\/r0 rate-[0-9]+-p1\/r0\n/);
    assert.deepEqual(left, ["r0", "r0"]);
  });

  it("a container whose removal fails fails the run and is named", () => {
    const done = spawnSync("bash", ["-c", '. scripts/bench-lib.sh; CLI=$CONTAINER_CLI; start_work; own_container c1; exit 0'], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(), CONTAINER_CLI: join(dir, "cli"), FAKE_LOG: join(dir, "rm-log"), FAKE_RM_FAILS: "1" },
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
    const bench = spawnSync("bash", [join(ROOT, "scripts", "bench.sh"), "--plan"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(), CONTAINER_CLI: join(dir, "cli"), FAKE_LOG: join(dir, "zero-log"), RUNS: "08" } });
    const many = spawnSync(process.execPath, ["--import", "tsx", "scripts/many.ts", "create", "ns", "r", "0", "1", "99999999999999999999"], { cwd: join(ROOT, "packages", "rivet"), encoding: "utf8" });

    assert.equal(bench.status, 2);
    assert.match(bench.stderr, /RUNS must be a whole number, got '08'/);
    assert.equal(many.status, 2);
  });

  it("a sampler that sends samples and then fails gives no peak: the figure is missing and the run fails", async () => {
    const out = join(dir, "sess-sampler");
    const { status } = await run("sessions.sh", ["churn"], { SESSIONS: "1", COMMITS: "1", IDLE: "0", SESS_OUT: out, FAKE_SAMPLER_FAILS: "1" });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "status.txt"), "utf8"), /^missing: container anon peak \(100 ms samples\)$/m);
  });

  it("a Grove API call that prints a valid answer but fails is a failure: the namespace check refuses, a create is recorded failed and its repository deleted", async () => {
    const refused = await run("sessions.sh", ["churn"], { SESSIONS: "1", COMMITS: "1", IDLE: "0", SESS_OUT: join(dir, "sess-api"), FAKE_EXISTS_STATUS: "1" });

    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /grove's API does not answer/);

    const out = join(dir, "perf-api");
    const made = await run("perf.sh", ["measure"], { SERVERS: "grove", BIG_RUNS: "1", RUNS: "1", CONC: "1", CONC_RUNS: "1", SLEEP_RUNS: "0", PERF_REPO: join(dir, "src"), PERF_OUT: out, FAKE_API_STATUS: "1" });

    assert.equal(made.status, 1);
    assert.match(readFileSync(join(out, "status.txt"), "utf8"), /^failed: grove create failed, run 1$/m);
    assert.ok(made.calls.includes("deleting express-1"));
  });

  it("ref checks fail when git fails, though it printed the expected value", () => {
    const fakes = join(dir, "lying-git");

    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "git"), "#!/bin/sh\nprintf 'abc\\trefs/heads/main\\n'\nexit 1\n");
    chmodSync(join(fakes, "git"), 0o755);

    const check = (fn: string) => spawnSync("bash", ["-c", `. scripts/bench-lib.sh; ${fn}`], { cwd: ROOT, env: { ...process.env, PATH: onPath(fakes) } }).status;

    assert.deepEqual(["tracks . abc", "holds . abc", "serves url abc"].map(check), [1, 1, 1]);
  });

  it("readings of 2^31 and more come out as whole digits, whichever awk the server has", () => {
    const cli = join(dir, "big-readings");

    writeFileSync(cli, `#!/bin/sh
case "$*" in
  *cpu.stat*) echo "usage_usec 3000000000123" ;;
  *memory.stat*) echo "anon 2251799813685248" ;;
  *"du -sb"*) echo "2251799813685248 /root/.rivetkit" ;;
  *meminfo*) echo "MemAvailable: 2251799813685 kB" ;;
esac
`);
    chmodSync(cli, 0o755);

    const read = spawnSync("bash", ["-c", `. scripts/bench-lib.sh; CLI=${cli}; C=c; cpu_ms c; anon_mib c; data_kib; mem_available; df_pair "$(printf 'Filesystem 1024-blocks Used Available\\nfake 4398046511104 0 3298534883328 50%% /\\n')"`], { cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath() } });

    assert.equal(read.stdout, "3000000000\n2147483648\n2199023255552\n2199023255\n4294967296 3221225472\n");
  });

  it("the benchmark scripts refuse to start on a host without pgrep, which they need to stop what they started", () => {
    const bare = join(dir, "no-pgrep");
    const date = spawnSync("sh", ["-c", "command -v date"], { encoding: "utf8" }).stdout.trim();

    mkdirSync(bare, { recursive: true });
    writeFileSync(join(bare, "date"), `#!/bin/sh\nexec ${date} "$@"\n`);
    chmodSync(join(bare, "date"), 0o755);

    const loaded = spawnSync("/bin/bash", ["-c", ". scripts/bench-lib.sh; echo loaded"], { cwd: ROOT, encoding: "utf8", env: { PATH: bare } });

    assert.deepEqual([loaded.status, loaded.stdout, loaded.stderr], [1, "", "the benchmark scripts need pgrep (procps) to stop the processes they start\n"]);
  });

  it("a clock that fails is a missing figure, never a time", async () => {
    const fakes = join(dir, "broken-perl");

    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "perl"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(fakes, "perl"), 0o755);

    const timed = spawnSync("bash", ["-c", "unset EPOCHREALTIME; . scripts/bench-lib.sh; t=$(now); echo \"now=$? [$t]\"; m=$(ms_since 5); echo \"since=$? [$m]\""], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(fakes) },
    });

    assert.equal(timed.stdout, "now=1 []\nsince=1 []\n");
  });

  it("bench-server.sh refuses the main instance spelled another way, by its directory or by its container's id, before it syncs or restarts anything", async () => {
    const fakes = join(dir, "main-fakes");

    mkdirSync(join(dir, "main-host", "grove-perf"), { recursive: true });
    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "ssh"), `#!/bin/sh\nprintf '%s\\n' "ssh $*" >> "$FAKE_LOG"\nshift\ncase "$*" in *"bash -s"*) exec sh -c "$*" ;; esac\n`);
    writeFileSync(join(fakes, "rsync"), `#!/bin/sh\nprintf '%s\\n' "rsync $*" >> "$FAKE_LOG"\n`);
    writeFileSync(join(fakes, "podman"), "#!/bin/sh\ncase \"$*\" in \"container exists 0123456789ab\") exit 0 ;; esac\nexit 1\n");

    for (const tool of ["ssh", "rsync", "podman"]) chmodSync(join(fakes, tool), 0o755);

    const target = { PATH: `${fakes}:${fakeDf(76000, 7000)}`, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: join(dir, "main-host", "grove-perf"), GROVE_PORT: "8793", EXPRESS_REPO: join(dir, "src"), WORKERD_REPO: join(dir, "src"), WORKERD_BRANCH: "master" };
    const slashed = await run("bench-server.sh", [], { ...target, GROVE_DIR: "/root//grove/" });
    const byId = await run("bench-server.sh", [], { ...target, GROVE_CONTAINER: "0123456789ab" });

    assert.deepEqual([slashed.status, slashed.calls], [2, []]);
    assert.match(slashed.stderr, /are the main instance; a benchmark runs on an instance of its own/);
    assert.deepEqual([byId.status, byId.calls.map((c) => c.split(" ")[0])], [2, ["ssh"]]);
    assert.match(byId.stderr, /^a container named 0123456789ab exists; the run creates 0123456789ab anew for each part and touches no container it did not create: remove it, or name another$/m);
  });

  it("bench-server.sh checks the server's room before it syncs or builds, refuses without it, and limits the build and install containers' memory", async () => {
    const fakes = join(dir, "server-fakes");
    const host = join(dir, "server-host");

    mkdirSync(join(host, "grove-perf"), { recursive: true });
    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "ssh"), `#!/bin/sh
printf '%s\\n' "ssh $*" >> "$FAKE_LOG"
shift
case "$*" in *"bash -s"*) exec sh -c "$*" ;; esac
`);
    writeFileSync(join(fakes, "rsync"), `#!/bin/sh\nprintf '%s\\n' "rsync $*" >> "$FAKE_LOG"\n`);
    writeFileSync(join(fakes, "podman"), "#!/bin/sh\necho \"Error: no such container\" >&2\nexit 1\n");

    for (const tool of ["ssh", "rsync", "podman"]) chmodSync(join(fakes, tool), 0o755);

    const server = (availableMib: number) => {
      writeFileSync(join(host, `meminfo-${availableMib}`), `MemTotal: 8000000 kB\nMemAvailable: ${availableMib * 1024} kB\n`);

      return {
        PATH: `${fakes}:${fakeDf(76000, 7000)}`, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: join(host, "grove-perf"),
        GROVE_PORT: "8793", HOST_MEMINFO: join(host, `meminfo-${availableMib}`), EXPRESS_REPO: join(dir, "src"), WORKERD_REPO: join(dir, "src"), WORKERD_BRANCH: "master",
      };
    };

    const short = await run("bench-server.sh", [], server(2000));

    assert.equal(short.status, 1);
    assert.match(short.stderr, /not enough room to prepare the server: 3072 MiB of memory needed for the build and install containers' limit, 2000 available/);
    assert.deepEqual(short.calls.map((c) => c.split(" ")[0]), ["ssh"]);

    const room = await run("bench-server.sh", [], server(5000));
    const builds = room.calls.filter((c) => c.includes("podman run --rm"));

    assert.equal(room.calls[0]?.startsWith("ssh u@h env "), true);
    assert.equal(room.calls[1]?.startsWith("rsync "), true);
    assert.equal(builds.length, 2);
    assert.ok(builds.every((c) => c.includes("--memory 3g")), builds.join("\n"));
  });

  it("bench-server.sh --plan before the first run, with no container, directory or image there, says what the run creates and whether it fits, and creates nothing", async () => {
    const fakes = join(dir, "first-plan-fakes");
    const target = join(dir, "first-plan-host", "grove-perf");

    mkdirSync(join(dir, "first-plan-host"), { recursive: true });
    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "ssh"), `#!/bin/sh\nprintf '%s\\n' "ssh $*" >> "$FAKE_LOG"\nshift\nexec sh -c "$*"\n`);
    writeFileSync(join(fakes, "rsync"), `#!/bin/sh\nprintf '%s\\n' "rsync $*" >> "$FAKE_LOG"\n`);
    writeFileSync(join(fakes, "podman"), `#!/bin/sh\nprintf '%s\\n' "podman $*" >> "$FAKE_LOG"\necho "Error: no such container" >&2\nexit 1\n`);

    for (const tool of ["ssh", "rsync", "podman"]) chmodSync(join(fakes, tool), 0o755);

    const plan = async (availableMib: number) => {
      writeFileSync(join(dir, `first-plan-meminfo-${availableMib}`), `MemTotal: 8000000 kB\nMemAvailable: ${availableMib * 1024} kB\n`);

      return run("bench-server.sh", ["--plan"], {
        PATH: `${fakes}:${fakeDf(76000, 7000)}`, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: target, GROVE_PORT: "8793",
        HOST_MEMINFO: join(dir, `first-plan-meminfo-${availableMib}`), EXPRESS_REPO: join(dir, "src"), WORKERD_REPO: join(dir, "src"), WORKERD_BRANCH: "master",
      });
    };

    const fits = await plan(5000);
    const short = await plan(2000);

    const restart = [
      "the build (scripts/dev.sh build) creates or replaces, and keeps:",
      `  directory ${target}, this checkout synced into it with --delete, and the cargo registry, target and node_modules inside it: not there, created`,
      "  image docker.io/library/rust:1.99.1-slim-bookworm: not there, pulled",
      "  image docker.io/library/node:22-bookworm-slim: not there, pulled",
      "  and runs two throwaway --rm containers, under 3072 MiB each, that build the addon and install the dependencies",
      "  then bench.sh starts grove, with the test limits and under 3072 MiB, in a container of its own on a volume of its own for each part",
    ].join("\n");

    assert.equal(fits.status, 0, fits.stderr);
    assert.ok(fits.stdout.startsWith(`${restart}\nparts: git sessions forks cloudflare\n`), fits.stdout);
    assert.ok(fits.stdout.includes("\nfor each part, a new volume grove-bench-<id>-<part> and a new container grove-perf on it, created for the part and removed after it: each part's figures are its own\n"), fits.stdout);
    assert.match(fits.stdout, /^ {2}a plain git server: container grove-perf-git, and image localhost\/grove-perf-git if it is not there already \(podman\)$/m);
    assert.match(fits.stdout, /^the server has room to build, install and run: 1534 MiB of disk for the build and install, 3072 MiB of memory for their containers$/m);
    assert.match(fits.stdout, /^checks passed; nothing was created; grove's answer, its limits and its data's disk are checked in each part, on the instance started for it$/m);
    assert.equal(short.status, 1);
    assert.ok(short.stdout.startsWith(restart), short.stdout);
    assert.match(short.stderr, /^not enough room to prepare the server: 3072 MiB of memory needed for the build and install containers' limit, 2000 available/m);

    for (const { calls } of [fits, short]) {
      assert.deepEqual(calls.filter((c) => !/^ssh u@h env GROVE_CONTAINER=grove-perf GROVE_PORT=8793 BENCH_PRECHECK=plan |^podman (image|container) exists /.test(c)), []);
    }

    assert.equal(existsSync(target), false);
  });

  const failingPodman = () => {
    const bin = join(dir, "failing-podman");

    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "podman"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "podman"), 0o755);

    return onPath(bin);
  };

  it("perf.sh's memory mode records every instrumentation failure of a step and discards samples it could not take", () => {
    const step = spawnSync("bash", ["-c", '. scripts/perf.sh; W=$(mktemp -d); OUT=$W; C=x; GPID=1; HP=99999999; EPID=99999999; mem_step noop true >/dev/null 2>&1; cat "$W/failed_steps"; echo "samples $(wc -c < "$W/eng" | tr -d " ")"; rm -r "$W"'], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: failingPodman() },
    });

    assert.equal(step.stdout, [
      "grove's memory report (peak)", "noop: memory samples", "grove's memory report (peak)", "grove's memory report (now)", "grove's memory report (gc)",
      "the RSS of process 99999999", "the RSS of process 99999999", "the container's anon memory", "samples 0", "",
    ].join("\n"));
  });

  it("perf.sh's profile mode records every instrumentation failure of an operation, though the operation itself succeeded", () => {
    const script = `. scripts/perf.sh; W=$(mktemp -d); OUT=$W; C=x; PERF=0; sh -c "trap '' USR2; sleep 8" & gp=$!; sleep 0.2; profile_one clone "$1" "$gp" >/dev/null 2>&1; kill "$gp"; cat "$W/failed_steps"; rm -r "$W"`;

    const step = spawnSync("bash", ["-c", script, "x", join(dir, "src")], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: failingPodman() },
    });

    assert.equal(step.stdout, [
      "clone: the engine's process", "clone: thread CPU before", "clone: thread CPU after", "clone: no CPU profile was written", "clone: grove's log line", "",
    ].join("\n"));
  });

  it("a perf recording that ends with a failure is a failed step though it wrote data, and one stopped by its interrupt is not", () => {
    const bin = join(dir, "partial-perf");

    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "perf"), `#!/usr/bin/perl
if ($ARGV[0] eq "report") { print "grove  libnode.so\\n"; exit 0; }
my ($out) = map { $ARGV[$_ + 1] } grep { $ARGV[$_] eq "-o" } 0 .. $#ARGV;
open(my $f, ">", $out) or exit 9; print $f "partial"; close($f);
$SIG{INT} = sub { exit $ENV{FAKE_PERF_STATUS} };
sleep 1 while 1;
`);
    chmodSync(join(bin, "perf"), 0o755);

    const script = `. scripts/perf.sh; W=$(mktemp -d); OUT=$W; C=x; sh -c "trap '' USR2; sleep 8" & gp=$!; sleep 0.2; profile_one clone "$1" "$gp" >/dev/null 2>&1; kill "$gp"; grep perf "$W/failed_steps"; rm -r "$W"`;

    const recorded = (status: string) => spawnSync("bash", ["-c", script, "x", join(dir, "src")], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${failingPodman()}`, FAKE_PERF_STATUS: status },
    }).stdout;

    assert.deepEqual([recorded("1"), recorded("130"), recorded("0")], ["clone: perf record (exit 1)\n", "", ""]);
  });

  it("dev.sh sh and bench-server.sh refuse a target the caller did not name, and touch nothing", async () => {
    const fakes = join(dir, "remote-fakes");

    mkdirSync(fakes, { recursive: true });

    for (const tool of ["ssh", "rsync"]) {
      writeFileSync(join(fakes, tool), `#!/bin/sh\nprintf '%s\\n' "${tool} $*" >> "$FAKE_LOG"\n`);
      chmodSync(join(fakes, tool), 0o755);
    }

    const path = onPath(fakes);
    const named = { PATH: path, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_PORT: "8793" };
    const unnamed = await run("dev.sh", ["sh", "true"], { PATH: path, GROVE_HOST: "u@h" });
    const partly = await run("bench-server.sh", [], { ...named, GROVE_DIR: "" });
    const main = await run("bench-server.sh", [], { ...named, GROVE_CONTAINER: "grove", GROVE_DIR: "/root/grove" });

    assert.equal(unnamed.status, 2);
    assert.match(unnamed.stderr, /dev\.sh sh syncs with --delete into GROVE_DIR: name it/);
    assert.deepEqual(unnamed.calls, []);
    assert.equal(partly.status, 2);
    assert.deepEqual(partly.calls, []);
    assert.equal(main.status, 2);
    assert.match(main.stderr, /the main instance/);
    assert.deepEqual(main.calls, []);
  });

  describe("bench-page.sh", () => {
    const fresh = (anon: number, grove: number, engine: number) =>
      `Started on a fresh instance: grove-perf (c0ffee0123456789) restarted with its data emptied by a container sharing its volumes, answering 20 s after it was stopped. At the start: container anon ${anon} MiB, grove process RSS ${grove} MiB, engine process RSS ${engine} MiB.`;

    const peak = "container anon peak (100 ms samples of the cgroup's anon memory)";

    const SUMMARY = [
      "# grove benchmarks", "",
      "- date: 2026-12-01T10:00:00Z",
      "- grove: abc1234 in container grove-perf (podman) on 127.0.0.1:8793",
      "- grove's machine: 4 cpus aarch64, 7720 MiB, container limit 3072 MiB",
      "- client: Linux aarch64, git version 2.53.0",
      "- command: scripts/bench.sh git sessions forks cloudflare",
      "- room estimate: 992 MiB of disk for work trees, 340 MiB beside grove's data, grove's container allowed 1091 MiB, the machine 401 MiB more",
      "- source: express: /src/express, master at 43fca52d, 6186 commits, 32576 objects reachable, packs 10.80 MiB",
      "- source: workerd: /src/workerd.git, main at ca34b08b7, 13891 commits, 132563 objects reachable, packs 94.28 MiB",
      "", "## Status", "", "Every part ran and every figure is present.",
      "", "## git", "", fresh(120, 150, 40), "", "| metric | runs | grove | plain git | grove / git |", "|---|---|---|---|---|",
      `| 10 clones at once: ${peak} | 2 | 600 MiB | 21 MiB | 28.6x |`, "| 10 clones at once: total | 2 | 3885 ms | 2957.5 ms | 1.3x |",
      "| clone, after 45 s idle | 2 | 940.5 ms |  |  |", "| clone, awake | 5 | 697 ms | 636 ms | 1.1x |", "| fetch, one new commit | 5 | 125 ms | 56 ms | 2.2x |",
      "| fork (server's forkMs) | 5 | 87 ms |  |  |", "| ls-remote | 5 | 67 ms | 35 ms | 1.9x |", "| push, one small commit | 5 | 124 ms | 63 ms | 2.0x |",
      "| push, whole repository | 3 | 2421 ms | 955 ms | 2.5x |", `| push, whole repository: ${peak} | 3 | 439 MiB | 9 MiB | 48.8x |`,
      "", "## sessions", "", fresh(110, 140, 38), "", "| churn | measured |", "|---|---|",
      "| a session's small push, p50 / p99 | 245 / 390 ms |", "| container anon peak (100 ms samples) | 1203 MiB |",
      "", "## forks", "", fresh(115, 145, 39), "", "| forks | measured |", "|---|---|",
      "| forks, 8 at once, the client's start included | 300 of 300 in 11653 ms = 25 a second |", "| a fork's call, 8 at once: p50 / slowest | 267 / 681 ms |",
      "", "## cloudflare", "", fresh(130, 160, 45), "", "| metric | runs | grove | plain git | grove / git |", "|---|---|---|---|---|",
      "| clone, after 45 s idle | 1 | 7389 ms |  |  |", "| clone, awake | 3 | 6555 ms | 6486 ms | 1.0x |", "| push, whole repository | 1 | 17585 ms | 8724 ms | 2.0x |",
      `| push, whole repository: ${peak} | 1 | 900 MiB | 56 MiB | 16.1x |`, "| 5 s after a push: grove process RSS | 1 | 520 MiB |  |  |", "| 5 s after a push: engine process RSS | 1 | 300 MiB |  |  |",
      "",
    ].join("\n");

    const fill = (name: string, summary: string) => {
      const results = join(dir, `page-${name}`);

      mkdirSync(results, { recursive: true });
      writeFileSync(join(results, "summary.md"), summary);
      writeFileSync(join(results, "benchmarks.md"), readFileSync(join(ROOT, "docs", "benchmarks.md")));
      writeFileSync(join(results, "README.md"), readFileSync(join(ROOT, "README.md")));

      const once = () => spawnSync("bash", [join(ROOT, "scripts", "bench-page.sh"), results], {
        cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(), PAGE_DOC: join(results, "benchmarks.md"), PAGE_README: join(results, "README.md") },
      });

      const filled = once();

      return { ...filled, doc: readFileSync(join(results, "benchmarks.md"), "utf8"), readme: readFileSync(join(results, "README.md"), "utf8"), again: once };
    };

    const between = (text: string, from: string, to: string) => text.slice(text.indexOf(from), text.indexOf(to));

    it("writes every cell of the page's table and the README's from summary.md, and names a measured peak above the room check's", () => {
      const { status, stderr, doc, readme } = fill("whole", SUMMARY);

      assert.equal(status, 0, stderr);
      assert.equal(between(doc, "| | grove |", "\n\n- Medians"), [
        "| | grove | plain git | Cloudflare Artifacts, published [cf] |",
        "|---|---|---|---|",
        "| workerd: push, whole repository | 17.6 s | 8.7 s | 27 s |",
        "| workerd: clone, awake | 6.6 s | 6.5 s | 8 s |",
        "| workerd: clone after 45 s idle | 7.4 s | no such state | |",
        "| workerd: container anon at the part's start | 130 MiB | | |",
        "| workerd: container anon peak during the push | 900 MiB | 56 MiB | 40 MB peak, of what is not published |",
        "| workerd: grove process RSS at the part's start / 5 s after the push | 160 MiB / 520 MiB | | |",
        "| workerd: engine process RSS at the part's start / 5 s after the push | 45 MiB / 300 MiB | | |",
        "| express: push, whole repository | 2421 ms | 955 ms | |",
        "| express: clone, awake / after 45 s idle | 697 ms / 940.5 ms | 636 ms | |",
        "| express: 10 clones at once | 3885 ms | 2957.5 ms | |",
        "| express: 10 clones at once, container anon peak | 600 MiB | 21 MiB | |",
        "| express: push of one small commit / fetch of it | 124 ms / 125 ms | 63 ms / 56 ms | |",
        "| express: ls-remote | 67 ms | 35 ms | |",
        "| express: fork, the server's own time | 87 ms | no equivalent | |",
        "| a session's small push, p50 / p99 | 245 / 390 ms | | |",
        "| forks a second, 8 at once / a fork's call, p50 | 25 / 267 ms | | |",
      ].join("\n"));
      assert.equal(between(readme, "| Operation |", "\n\nworkerd's figures"), [
        "| Operation | grove | Plain git |",
        "|---|---|---|",
        "| express: whole-repository push | 2.42 s | 0.95 s |",
        "| express: clone, awake / after 45 s idle | 0.70 s / 0.94 s | 0.64 s |",
        "| express: 10 clones at once | 3.88 s | 2.96 s |",
        "| workerd: push | 17.6 s | 8.7 s |",
        "| workerd: clone, awake / after 45 s idle | 6.6 s / 7.4 s | 6.5 s |",
        "| workerd: container anon peak during the push | 900 MiB | 56 MiB |",
        "| A session's small push, p50 | 245 ms | |",
        "| Forks a second, 8 at once | 25 | |",
      ].join("\n"));
      assert.match(readme, /grove at `abc1234`\. Each part started on a fresh instance\.\n/);
      assert.match(doc, /grove's memory is far above Cloudflare's published figure: its container anon peak during workerd's push was\n {2}900 MiB, and 5 s after the push grove's process held 520 MiB and the engine's 300 MiB; Cloudflare published a 40 MB\n/);
      assert.equal(stderr.split("\n").filter((l) => l.startsWith("note: ")).join("\n"), [
        `note: git's 10 clones at once: ${peak} was 600 MiB, above the room check's PEAK_EXPRESS=573 (scripts/bench-lib.sh)`,
        "note: sessions's container anon peak (100 ms samples) was 1203 MiB, above the room check's PEAK_SESSIONS=1091 (scripts/bench-lib.sh)",
      ].join("\n"));
    });

    it("leaves the rest of both files as they were, and a second fill changes nothing", () => {
      const { doc, readme, again } = fill("twice", SUMMARY);
      const original = readFileSync(join(ROOT, "docs", "benchmarks.md"), "utf8");
      const originalReadme = readFileSync(join(ROOT, "README.md"), "utf8");
      const outside = (text: string, from: string, to: string) => [text.slice(0, text.indexOf(from)), text.slice(text.indexOf(to))];

      assert.equal(again().status, 0);
      assert.deepEqual(outside(doc, "## The figures", "The server run, from a checkout"), outside(original, "## The figures", "The server run, from a checkout"));
      assert.deepEqual(outside(readme, "### Measurements", "### Try it"), outside(originalReadme, "### Measurements", "### Try it"));
      assert.equal(readFileSync(join(dir, "page-twice", "benchmarks.md"), "utf8"), doc);
      assert.equal(readFileSync(join(dir, "page-twice", "README.md"), "utf8"), readme);
    });

    it("a decimal peak, the median of an even count, is compared as a number: the comparison with Cloudflare is written and a peak just above the room check's is named", () => {
      const { status, stderr, doc } = fill("decimal", SUMMARY.replace("| 1 | 900 MiB | 56 MiB | 16.1x |", "| 2 | 1004.5 MiB | 56 MiB | 17.9x |"));

      assert.equal(status, 0, stderr);
      assert.match(doc, /grove's memory is far above Cloudflare's published figure: its container anon peak during workerd's push was\n {2}1004\.5 MiB,/);
      assert.match(stderr, /^note: cloudflare's push, whole repository: container anon peak \(100 ms samples of the cgroup's anon memory\) was 1004\.5 MiB, above the room check's PEAK_WORKERD=1004 \(scripts\/bench-lib\.sh\)$/m);
    });

    it("refuses a run that failed, and writes nothing", () => {
      const { status, stderr, doc, readme } = fill("failed", SUMMARY.replace("Every part ran and every figure is present.", "The run failed; its figures are partial:\n\n- forks failed (exit 1)"));

      assert.equal(status, 1);
      assert.match(stderr, /is of a run that failed or is partial; the page is filled only from a whole run/);
      assert.equal(doc, readFileSync(join(ROOT, "docs", "benchmarks.md"), "utf8"));
      assert.equal(readme, readFileSync(join(ROOT, "README.md"), "utf8"));
    });

    it("a summary that does not say how its parts started fills those cells as not recorded, says the parts shared an instance, and exits 1", () => {
      const { status, stderr, doc, readme } = fill("shared", SUMMARY.split("\n").filter((l) => !l.startsWith("Started on ")).join("\n"));

      assert.equal(status, 1);
      assert.match(stderr, /written as such: cloudflare: container anon at the start; cloudflare: engine process RSS at the start; cloudflare: grove process RSS at the start$/m);
      assert.match(doc, /^\| workerd: container anon at the part's start \| not recorded \| \| \|$/m);
      assert.match(doc, /^- How the parts started: not recorded in this summary/m);
      assert.match(readme, /The parts shared one grove instance in this run, so workerd's memory includes what the earlier parts left\./);
    });
  });

  describe("bench-artifacts.sh", () => {
    const fakes = () => join(dir, "art-fakes");

    before(() => {
      const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

      mkdirSync(fakes(), { recursive: true });
      writeFileSync(join(fakes(), "curl"), `#!/bin/sh
printf '%s\\n' "curl $*" >> "$FAKE_LOG"
case "$*" in *http_code*) ;; *) [ -z "$FAKE_PROBE_FAILS" ] || exit 7; echo "0.016 0.044 0.073"; exit 0 ;; esac
body=
while [ $# -gt 0 ]; do [ "$1" = -o ] && body=$2; shift; done
case "$(cat "$FAKE_LOG" | tail -1)" in
  *"-X DELETE"*)
    case "$FAKE_DELETE" in
      refuse) echo '{"success":false,"errors":[{"message":"delete refused"}]}' > "$body"; printf 200 ;;
      broken) echo 'gateway' > "$body"; printf 502 ;;
      *) echo '{"success":true,"result":{}}' > "$body"; printf 200 ;;
    esac ;;
  *"/tokens"*)
    if [ -n "$FAKE_TOKEN_REFUSED" ]; then echo '{"success":false,"result":{"plaintext":"repo-secret"}}' > "$body"; printf 403
    else echo '{"success":true,"result":{"plaintext":"repo-secret"}}' > "$body"; printf 200; fi ;;
  *) echo '{"success":true,"result":{"remote":"https://art.invalid/r.git"}}' > "$body"; printf 200 ;;
esac
`);
      writeFileSync(join(fakes(), "git"), `#!/bin/sh
case "$*" in
  commit*|*" commit "*) [ -z "$FAKE_COMMIT_FAILS" ] || exit 1 ;;
  *art.invalid*|*" origin"*|*"origin HEAD"*)
    printf '%s\\n' "git $*" >> "$FAKE_LOG"
    case "$*" in
      clone*) for last; do :; done; ${real} init -q "$last" ;;
      *" push -q origin HEAD:main") ${real} -C "$2" update-ref refs/remotes/origin/main HEAD; echo "$2" > "$FAKE_LOG.pushed" ;;
      *" fetch -q origin") ${real} -C "$2" fetch -q "$(cat "$FAKE_LOG.pushed")" HEAD:refs/remotes/origin/main ;;
    esac
    exit 0 ;;
esac
exec ${real} "$@"
`);
      chmodSync(join(fakes(), "curl"), 0o755);
      chmodSync(join(fakes(), "git"), 0o755);
      writeFileSync(join(dir, "cf-token"), "cf-secret\n");
    });

    const env = (out: string, more: Record<string, string> = {}) => ({
      PATH: onPath(fakes()), CF_ACCOUNT: "0", CF_TOKEN_FILE: join(dir, "cf-token"), PERF_REPO: join(dir, "src"), PERF_OUT: join(dir, out), ...more,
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

    it("more slices than first-parent commits are refused by the plan, before any request, with --plan too", async () => {
      for (const args of [[], ["--plan"]]) {
        const { status, stderr, calls } = await run("bench-artifacts.sh", args, env(`art-slices-${args.length}`, { SLICES: "2", RUNS: "1", CONC: "1" }));

        assert.equal(status, 1);
        assert.deepEqual(calls, []);
        assert.match(stderr, /could not plan the operations: master has 1 first-parent commits, fewer than SLICES=2/);
      }
    });

    it("a clock that fails during a run is a missing timing and a failed run, never a blank figure", async () => {
      const perl = join(dir, "failing-perl");

      mkdirSync(perl, { recursive: true });
      writeFileSync(join(perl, "perl"), "#!/bin/sh\nexit 1\n");
      chmodSync(join(perl, "perl"), 0o755);

      const out = env("art-clock", { RUNS: "1", BIG_RUNS: "1", CONC: "1", CONC_RUNS: "1" });
      const { status } = await run("bench-artifacts.sh", [], { ...out, PATH: `${perl}:${out.PATH}` }, undefined, join(dir, "bin", "bash-without-its-clock"));
      const runs = readFileSync(join(dir, "art-clock", "runs.tsv"), "utf8");

      assert.equal(status, 1);
      assert.doesNotMatch(runs, /\t\t/);
      assert.match(readFileSync(join(dir, "art-clock", "status.txt"), "utf8"), /^missing: artifacts push, whole repository, run 1 \(got ''\)$/m);
    });

    it("a network probe that fails is a failure, not a figure", async () => {
      const { status } = await run("bench-artifacts.sh", [], env("art-probe", { FAKE_PROBE_FAILS: "1" }));

      assert.equal(status, 1);
      assert.match(readFileSync(join(dir, "art-probe", "status.txt"), "utf8"), /^failed: network probe 1$/m);
    });

    it("a token call the API refuses fails the run, and nothing is pushed with that token", async () => {
      const { status, calls } = await run("bench-artifacts.sh", [], env("art-token", { FAKE_TOKEN_REFUSED: "1" }));

      assert.equal(status, 1);
      assert.deepEqual(calls.filter((c) => c.startsWith("git")), []);
      assert.match(readFileSync(join(dir, "art-token", "status.txt"), "utf8"), /^failed: create failed, run 1$/m);
    });

    it("a setup commit that fails records no small push or fetch timing, only failures", async () => {
      const { status } = await run("bench-artifacts.sh", [], env("art-commit", { FAKE_COMMIT_FAILS: "1" }));
      const runs = readFileSync(join(dir, "art-commit", "runs.tsv"), "utf8");

      assert.equal(status, 1);
      assert.doesNotMatch(runs, /\t(push, one small commit|fetch, one new commit)\t/);
      assert.match(runs, /\tcommit for a small push failed\t1\t/);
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
