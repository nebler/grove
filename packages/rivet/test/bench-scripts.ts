import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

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

export let dir = "";
let server: Server;
let port = 0;
export let runs = 0;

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

export const onPath = (...bins: string[]) => [...bins, join(dir, "bin"), process.env.PATH ?? ""].join(":");

export const run = async (script: string, args: string[], env: Record<string, string>, stopWhen?: RegExp, shell = "bash") => {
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

export const starting = (name: string, env: Record<string, string> = {}, stopWhen?: RegExp, parts = ["sessions", "forks"]) => {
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

export const lifecycle = (calls: string[]) => calls.flatMap((c) => (/^(container exists|volume inspect|volume create|create|start|stop|rm|volume rm|volume prune|system prune|rmi) /.test(c)
  ? [c.replace(/^create .* -v (grove-bench-[0-9]+-[a-z]+):\/root\/\.rivetkit .*/, "create on $1").replace(/grove-bench-[0-9]+-/g, "grove-bench-<id>-").replace(/grove-bench-run=[0-9]+/g, "grove-bench-run=<id>")] : []));

export const removed = (calls: string[]) => lifecycle(calls).filter((c) => /^(rm|volume rm|volume prune|system prune|rmi) /.test(c));
