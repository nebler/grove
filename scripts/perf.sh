#!/usr/bin/env bash
# grove against plain git on the same machine, with the real git CLI as the client of both.
# Runs on the server where grove runs, like e2e.sh. From the Mac:
#   GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 GROVE_MEMORY=1500m scripts/dev.sh
#   GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 scripts/dev.sh sh 'scripts/perf.sh'
# Usage: scripts/perf.sh [measure]   every metric, each the median of several runs: runs.tsv and table.md
#        scripts/perf.sh profile     a push, a clone, a small fetch and a clone after sleep under the CPU profiler; needs grove started
#                                    with GROVE_ENV="-e NODE_OPTIONS=--require=/w/scripts/perf/profiler.cjs"
#        scripts/perf.sh memory      where memory goes: grove's V8 heap, external and RSS, the engine's RSS and the container's,
#                                    at the peak of a push, a clone and CONC clones and after each (after a forced GC too); needs
#                                    grove started with GROVE_ENV="-e NODE_OPTIONS=--require=/w/scripts/perf/memory.cjs"
#        scripts/perf.sh table DIR   table.md again from DIR/runs.tsv
#        scripts/perf.sh clean       removes the baseline's container and image
# The baseline: `git http-backend` behind lighttpd in a container (GIT_CONTAINER, grove-perf-git) on
# 127.0.0.1:GIT_PORT (8794), with receive.fsckObjects and transfer.fsckObjects. Results go to
# PERF_OUT (/tmp/grove-perf-<time>). RUNS (5), BIG_RUNS (5: first pushes), SLEEP_RUNS (3),
# CONC (10 clones at once), CONC_RUNS (3), IDLE (45 s: RivetKit sleeps an actor after 30 s idle).
set -uo pipefail
case "${1:-}" in
  -h|--help)
    echo "usage: scripts/perf.sh [measure|profile|memory|table DIR|clean]"
    echo "env: GROVE_CONTAINER GROVE_PORT GROVE_DIR GIT_CONTAINER GIT_PORT PERF_REPO PERF_BRANCH PERF_OUT RUNS BIG_RUNS SLEEP_RUNS CONC CONC_RUNS IDLE"
    exit 0 ;;
esac
C=${GROVE_CONTAINER:-grove}
P=${GROVE_PORT:-8787}
DATA=${GROVE_DIR:-$PWD}/data
GC=${GIT_CONTAINER:-grove-perf-git}
GP=${GIT_PORT:-8794}
SRC=${PERF_REPO:-/root/grove-work/express}
BRANCH=${PERF_BRANCH:-master}
RUNS=${RUNS:-5}; BIG_RUNS=${BIG_RUNS:-5}; SLEEP_RUNS=${SLEEP_RUNS:-3}; CONC=${CONC:-10}; CONC_RUNS=${CONC_RUNS:-3}; IDLE=${IDLE:-45}
OUT=${PERF_OUT:-/tmp/grove-perf-$(date +%Y%m%d-%H%M%S)}
IMAGE=localhost/grove-perf-git
HERE=$(cd "$(dirname "$0")" && pwd)
export GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

if [ "$C" = grove ] && [ "${PERF_ON_MAIN:-0}" != 1 ]; then
  echo "perf.sh measures the instance named by GROVE_CONTAINER; for the main one (grove) set PERF_ON_MAIN=1" >&2
  exit 2
fi

now() { date +%s%N; }
ms_since() { echo $(( ($(now) - $1) / 1000000 )); }
field() { sed -n "s/.*\"$1\": *\"\{0,1\}\([^\",]*\)\"\{0,1\}.*/\1/p" | head -1; }
logfield() { sed -n "s/.* $1=\([^ ]*\).*/\1/p"; }
api() { podman exec -w /w/packages/rivet "$C" npx tsx scripts/api.ts "$@" 2>/dev/null | grep -v '^level='; }
cgroup() { echo "/sys/fs/cgroup$(podman inspect -f '{{.State.CgroupPath}}' "$1")"; }
# A container's CPU time (ms) and its anonymous memory (MiB): every process in it, short-lived ones too.
cpu_ms() { awk '/^usage_usec/ { print int($2 / 1000) }' "$(cgroup "$1")/cpu.stat"; }
anon_mib() { awk '/^anon / { print int($2 / 1048576) }' "$(cgroup "$1")/memory.stat"; }
# The host pid of the container's process whose command line matches $2.
hpid() { podman top "$1" hpid args 2>/dev/null | awk -v m="$2" 'index($0, m) { print $1; exit }'; }
# grove's server: tsx's child process (the one with its preflight), not npx or tsx's parent.
grove_pid() { podman top "$C" hpid args 2>/dev/null | awk 'index($0, "preflight") && index($0, "src/server.ts") { print $1; exit }'; }
rss_mib() { awk '/^VmRSS/ { print int($2 / 1024) }' "/proc/$1/status" 2>/dev/null; }
# rec <server> <metric> <run> <value> <unit>
rec() { printf '%s\t%s\t%s\t%s\t%s\n' "$@" >> "$OUT/runs.tsv"; printf '   %-5s %-28s run %-2s %s %s\n' "$@"; }
note() { echo "$*" | tee -a "$OUT/notes.txt"; }

git_up() {
  if ! podman image exists "$IMAGE"; then
    podman build -q -t "$IMAGE" -f "$HERE/perf/git.Containerfile" "$HERE/perf" >/dev/null || { echo "building $IMAGE failed" >&2; exit 1; }
  fi
  podman rm -f "$GC" >/dev/null 2>&1
  podman run -d --name "$GC" --memory "${GIT_MEMORY:-1500m}" -p "127.0.0.1:$GP:8080" "$IMAGE" >/dev/null || exit 1
  for _ in $(seq 1 30); do curl -s -o /dev/null "http://127.0.0.1:$GP/" && return; sleep 1; done
  echo "the baseline did not come up" >&2; exit 1
}

# mk <server> <name>: a new empty repository; prints its URL (grove's carries a token: never printed).
mk() {
  case $1 in
    grove) local t; t=$(api "$NS" create "$2" | field token); [ -n "$t" ] && echo "http://x:$t@127.0.0.1:$P/$NS/$2.git" ;;
    git) podman exec "$GC" git init -q --bare -b main "/srv/git/$2.git" && echo "http://127.0.0.1:$GP/git/$2.git" ;;
  esac
}
rmrepo() {
  case $1 in
    grove) api "$NS" delete "$2" >/dev/null ;;
    git) podman exec "$GC" rm -rf "/srv/git/$2.git" ;;
  esac
}
container() { if [ "$1" = grove ]; then echo "$C"; else echo "$GC"; fi; }
# The last grove log line with msg="$1" in the last $2 seconds.
logline() { podman logs --since "${2:-60}s" "$C" 2>&1 | grep "msg=\"$1\"" | tail -1; }
# timed <server> <metric> <run> <cmd...>: wall ms and the server's CPU ms of one command, under a timeout.
timed() {
  local s=$1 m=$2 i=$3 t c0 rc; shift 3
  c0=$(cpu_ms "$(container "$s")"); t=$(now)
  timeout "${OP_TIMEOUT:-900}" "$@" >> "$OUT/client.log" 2>&1; rc=$?
  if [ $rc -ne 0 ]; then rec "$s" "$m failed" "$i" "$rc" exit; return $rc; fi
  rec "$s" "$m" "$i" "$(ms_since "$t")" ms
  rec "$s" "$m, server cpu" "$i" $(( $(cpu_ms "$(container "$s")") - c0 )) ms
}
# Samples the server's anonymous memory every 50 ms into $1 until killed.
sample_mem() { local cg; cg=$(cgroup "$2"); while :; do awk '/^anon / { print int($2 / 1048576) }' "$cg/memory.stat" >> "$1"; sleep 0.05; done; }
load() { cut -d' ' -f1-3 /proc/loadavg; }

measure_server() {
  local s=$1 url i main
  echo "== $s"
  # First push of the whole branch, into a new repository each run.
  for i in $(seq 1 "$BIG_RUNS"); do
    local d0=0 name=express-$i
    url=$(mk "$s" "$name") || { rec "$s" "create failed" "$i" 1 exit; continue; }
    [ "$s" = grove ] && d0=$(du -sb "$DATA" | cut -f1)
    timed "$s" "push, whole repository" "$i" git -C "$SRC" push -q "$url" "$BRANCH:refs/heads/main" || continue
    if [ "$s" = grove ]; then
      rec grove "push: storing objects (log)" "$i" "$(logline "push stored" 120 | logfield ms)" ms
      sleep 5
      rec grove "memory after a push: process" "$i" "$(rss_mib "$(grove_pid)")" MiB
      rec grove "disk: data dir growth" "$i" $(( ($(du -sb "$DATA" | cut -f1) - d0) >> 20 )) MiB
    else
      sleep 5
      rec git "disk: repository as pushed" "$i" $(( $(podman exec "$GC" du -sb "/srv/git/$name.git" | cut -f1) >> 20 )) MiB
    fi
    rec "$s" "memory after a push: container" "$i" "$(anon_mib "$(container "$s")")" MiB
    if [ "$i" = 1 ]; then main=$url; else rmrepo "$s" "$name"; fi
  done
  [ -n "${main:-}" ] || { echo "no repository was pushed to $s"; return; }
  url=$main
  if [ "$s" = grove ]; then
    api "$NS/express-1" info > "$OUT/grove-info.json"
    rec grove "disk: objects + deltas (logical)" 1 $(( ($(field storedBytes < "$OUT/grove-info.json") + $(field deltaBytes < "$OUT/grove-info.json")) >> 20 )) MiB
  else
    for i in $(seq 1 "$RUNS"); do
      git ls-remote "$url" >/dev/null
      timed git "clone, before git gc" "$i" git clone -q "$url" "$W/c"; rm -rf "$W/c"
    done
    podman exec "$GC" git -C /srv/git/express-1.git gc -q
    rec git "disk: repository after git gc" 1 $(( $(podman exec "$GC" du -sb /srv/git/express-1.git | cut -f1) >> 20 )) MiB
  fi

  for i in $(seq 1 "$RUNS"); do timed "$s" "ls-remote" "$i" git ls-remote "$url"; done
  for i in $(seq 1 "$RUNS"); do
    git ls-remote "$url" >/dev/null
    timed "$s" "clone, awake" "$i" git clone -q "$url" "$W/c"
    [ "$s" = grove ] && rec grove "clone: planning the pack (log)" "$i" "$(logline "fetch planned" 60 | logfield ms)" ms
    rm -rf "$W/c"
  done

  # One small commit pushed, then fetched into a full clone that lacks only it.
  git clone -q "$url" "$W/work" && git clone -q "$url" "$W/fetcher"
  for i in $(seq 1 "$RUNS"); do
    (cd "$W/work" && echo "perf $i $(now)" >> perf.txt && git add perf.txt && git commit -qm "perf $i")
    timed "$s" "push, one small commit" "$i" git -C "$W/work" push -q origin HEAD:main
    timed "$s" "fetch, one new commit" "$i" git -C "$W/fetcher" fetch -q origin
    [ "$s" = grove ] && rec grove "fetch: planning the pack (log)" "$i" "$(logline "fetch planned" 60 | logfield ms)" ms
  done
  rm -rf "$W/work" "$W/fetcher"

  if [ "$s" = grove ]; then
    for i in $(seq 1 "$RUNS"); do
      local t out; t=$(now); out=$(api "$NS" fork express-1 "fork-$i")
      rec grove "fork (server's forkMs)" "$i" "$(echo "$out" | field forkMs)" ms
      rec grove "fork (api call, wall)" "$i" "$(ms_since "$t")" ms
      rmrepo grove "fork-$i"
    done
  fi

  for i in $(seq 1 "$CONC_RUNS"); do
    local k t f=$W/mem c0 pids=() failed=0 sp
    git ls-remote "$url" >/dev/null
    : > "$f"; sample_mem "$f" "$(container "$s")" & sp=$!
    c0=$(cpu_ms "$(container "$s")"); t=$(now)
    for k in $(seq 1 "$CONC"); do timeout "${OP_TIMEOUT:-900}" git clone -q "$url" "$W/cc$k" >> "$OUT/client.log" 2>&1 & pids+=($!); done
    for k in "${pids[@]}"; do wait "$k" || failed=$((failed + 1)); done
    rec "$s" "$CONC clones at once: total" "$i" "$(ms_since "$t")" ms
    rec "$s" "$CONC clones at once, server cpu" "$i" $(( $(cpu_ms "$(container "$s")") - c0 )) ms
    kill "$sp"; wait "$sp" 2>/dev/null
    rec "$s" "$CONC clones at once: peak memory" "$i" "$(sort -n "$f" | tail -1)" MiB
    [ $failed = 0 ] || rec "$s" "$CONC clones at once: failed" "$i" $failed clones
    rm -rf "$W"/cc*
  done

  if [ "$s" = grove ]; then
    for i in $(seq 1 "$SLEEP_RUNS"); do
      sleep "$IDLE"
      timed grove "clone, asleep" "$i" git clone -q "$url" "$W/c"; rm -rf "$W/c"
    done
  fi
  rmrepo "$s" express-1
}

# Medians per server and metric, then one row per metric: grove, git, and grove / git.
table() {
  local runs=$1/runs.tsv
  echo "| metric | runs | grove | plain git | grove / git |"
  echo "|---|---|---|---|---|"
  sort -t$'\t' -k2,2 -k1,1 -k4,4g "$runs" | awk -F'\t' '
    function flush() { if (key == "") return; n = nv; med = (n % 2) ? v[(n + 1) / 2] : (v[n / 2] + v[n / 2 + 1]) / 2
      m[key] = med; cnt[key] = n; split(key, kk, SUBSEP); if (!(kk[2] in seen)) { seen[kk[2]] = 1; order[++no] = kk[2] }; nv = 0 }
    { k = $1 SUBSEP $2; if (k != key) { flush(); key = k }; v[++nv] = $4; unit[$2] = $5 }
    END { flush()
      for (j = 1; j <= no; j++) { x = order[j]; g = (("grove" SUBSEP x) in m) ? m["grove" SUBSEP x] : ""; b = (("git" SUBSEP x) in m) ? m["git" SUBSEP x] : ""
        n = (("grove" SUBSEP x) in cnt) ? cnt["grove" SUBSEP x] : cnt["git" SUBSEP x]
        f = (g != "" && b != "" && b > 0) ? sprintf("%.1fx", g / b) : ""
        printf "| %s | %s | %s | %s | %s |\n", x, n, (g == "" ? "" : g " " unit[x]), (b == "" ? "" : b " " unit[x]), f } }'
}

# Per-thread CPU ticks (1/100 s) of every process in container $1: pid/tid, process, thread, ticks.
threads() {
  podman exec "$1" sh -c 'for t in /proc/[0-9]*/task/[0-9]*; do p=${t%/task/*}; s=$(cat $t/stat 2>/dev/null) || continue; echo "$t|$(cat $p/comm)|$(cat $t/comm)|$s"; done' 2>/dev/null |
    awk -F'|' '{ split($4, a, ") "); split(a[2], f, " "); print $1 "\t" $2 "\t" $3 "\t" f[12] + f[13] }'
}
# CPU seconds per process and thread name between two `threads` snapshots.
thread_diff() {
  awk -F'\t' 'NR == FNR { b[$1] = $4; next } { d = $4 - b[$1]; if (d > 0) { gsub(/[0-9]+$/, "", $3); s[$2 "\t" $3] += d } }
    END { for (k in s) printf "%.2f\t%s\n", s[k] / 100, k }' "$1" "$2" | sort -rn
}

profile_one() {
  local what=$1 url=$2 gp=$3 ep t0 f
  ep=$(hpid "$C" rivet-engine)
  threads "$C" > "$W/t0"
  if command -v perf >/dev/null && [ "${PERF:-1}" = 1 ]; then
    perf record -q -F 499 -p "$gp${ep:+,$ep}" -o "$OUT/$what.perf.data" >/dev/null 2>&1 & PERFPID=$!
  fi
  kill -USR2 "$gp"; sleep 0.5
  t0=$(now)
  case $what in
    push) timeout 900 git -C "$SRC" push -q "$url" "$BRANCH:refs/heads/main" >> "$OUT/client.log" 2>&1 ;;
    clone|clone-asleep) timeout 900 git clone -q "$url" "$W/c" >> "$OUT/client.log" 2>&1; rm -rf "$W/c" ;;
    fetch) timeout 900 git -C "$W/fetcher" fetch -q origin >> "$OUT/client.log" 2>&1 ;;
  esac
  echo "$what: $(ms_since "$t0") ms wall" | tee "$OUT/$what-wall.txt"
  sleep 1; kill -USR2 "$gp"; sleep 3
  threads "$C" > "$W/t1"
  { echo "cpu s	process	thread"; thread_diff "$W/t0" "$W/t1"; } > "$OUT/$what-threads.tsv"
  if [ -n "${PERFPID:-}" ]; then
    kill -INT "$PERFPID"; wait "$PERFPID" 2>/dev/null
    perf report -i "$OUT/$what.perf.data" --stdio --sort comm,dso 2>/dev/null | grep -v '^#' | grep -v '^$' | head -25 > "$OUT/$what-perf-dso.txt"
    perf report -i "$OUT/$what.perf.data" --stdio --sort dso,sym 2>/dev/null | grep -v '^#' | grep -v '^$' | head -40 > "$OUT/$what-perf-sym.txt"
    rm -f "$OUT/$what.perf.data"; PERFPID=
  fi
  f=$(podman exec "$C" sh -c 'ls -t /tmp/grove-*.cpuprofile 2>/dev/null | head -1')
  if [ -n "$f" ]; then
    podman exec "$C" node /w/scripts/perf/cpuprofile.mjs "$f" 30 > "$OUT/$what-profile.txt"
    podman cp "$C:$f" "$OUT/$what.cpuprofile" && podman exec "$C" rm -f "$f"
  else
    echo "no CPU profile was written for $what" >&2
  fi
  podman logs --since 600s "$C" 2>&1 | grep -E 'msg="(push stored|fetch planned)"' | tail -1 > "$OUT/$what-log.txt"
}

profile() {
  local gp url
  gp=$(grove_pid)
  tr '\0' '\n' < "/proc/$gp/environ" | grep -q profiler.cjs || {
    echo "grove was not started with the profiler: restart it with GROVE_ENV=\"-e NODE_OPTIONS=--require=/w/scripts/perf/profiler.cjs\"" >&2; exit 2; }
  url=$(mk grove prof) || exit 1
  profile_one push "$url" "$gp"
  git ls-remote "$url" >/dev/null
  profile_one clone "$url" "$gp"
  git clone -q "$url" "$W/work" && git clone -q "$url" "$W/fetcher"
  (cd "$W/work" && echo perf > perf.txt && git add perf.txt && git commit -qm perf && git push -q origin HEAD:main)
  profile_one fetch "$url" "$gp"
  sleep "$IDLE"
  profile_one clone-asleep "$url" "$gp"
  rmrepo grove prof
}

# memory.cjs's numbers for grove's process: `cmd <word>` sends it a command and prints each thread's answer, "thread: heapUsed/heapTotal, external/arrayBuffers", and the process's RSS.
cmd() {
  local CMDN; CMDN=$(date +%s%N)
  podman exec "$C" sh -c "echo '$CMDN $1' > /tmp/grove-mem-$GPID.cmd"
  sleep 1
  podman exec "$C" sh -c "grep '\"n\":\"$CMDN\"' /tmp/grove-mem-$GPID.out" |
    sed 's/.*"thread":\([0-9]*\).*"rss":\([0-9.]*\),"heapTotal":\([0-9.]*\),"heapUsed":\([0-9.]*\),"external":\([0-9.]*\),"arrayBuffers":\([0-9.]*\).*/\1 \2 \3 \4 \5 \6/' |
    awk '{ printf "t%s heap %s/%s ext %s/%s; ", $1, $4, $3, $5, $6; r = $2 } END { printf "rss %s MiB (MiB: heap used/total, external/arrayBuffers)\n", r }'
}
# A process's resident memory (MiB): all of it, and its anonymous part (what it allocated, not its mapped files).
rss_of() { awk '/^VmRSS/ { r = int($2 / 1024) } /^RssAnon/ { a = int($2 / 1024) } END { print r " " a }' "/proc/$1/status" 2>/dev/null; }
# Samples grove's and the engine's RSS and anonymous RSS, and the container's anonymous memory (MiB), every 50 ms into $1 until killed.
sample_engine() { local cg; cg=$(cgroup "$C"); while :; do echo "$(rss_of "$HP") $(rss_of "$EPID") $(awk '/^anon / { print int($2 / 1048576) }' "$cg/memory.stat")" >> "$1"; sleep 0.05; done; }
col_max() { cut -d' ' -f"$2" "$1" | sort -n | tail -1; }
procs() { echo "grove RSS/anon $(rss_of "$HP" | tr ' ' /) MiB; engine RSS/anon $(rss_of "$EPID" | tr ' ' /) MiB; container anon $(anon_mib "$C") MiB"; }
# mem_step <label> <bash command>: grove's peaks while the command runs, the engine's and the container's, then the numbers 5 s after and after a GC.
mem_step() {
  local label=$1 f=$W/eng sp t; shift
  cmd peak >/dev/null
  : > "$f"; sample_engine "$f" & sp=$!
  t=$(now)
  timeout "${OP_TIMEOUT:-900}" bash -c "$1" >> "$OUT/client.log" 2>&1 || echo "$label: failed" | tee -a "$OUT/memory.txt"
  t=$(ms_since "$t")
  kill "$sp"; wait "$sp" 2>/dev/null
  { echo "== $label: $t ms (load $(load))"
    echo "grove peak:     $(cmd peak)"
    echo "peaks: grove RSS/anon $(col_max "$f" 1)/$(col_max "$f" 2) MiB; engine RSS/anon $(col_max "$f" 3)/$(col_max "$f" 4) MiB; container anon $(col_max "$f" 5) MiB"
    sleep 5
    echo "grove after 5s: $(cmd now)"
    echo "grove after GC: $(cmd gc)"
    echo "$(procs)"; } | tee -a "$OUT/memory.txt"
}
memory() {
  local url
  HP=$(grove_pid); EPID=$(hpid "$C" rivet-engine)
  tr '\0' '\n' < "/proc/$HP/environ" | grep -q memory.cjs || {
    echo "grove was not started with memory.cjs: restart it with GROVE_ENV=\"-e NODE_OPTIONS=--require=/w/scripts/perf/memory.cjs\"" >&2; exit 2; }
  GPID=$(podman top "$C" pid args 2>/dev/null | awk 'index($0, "preflight") && index($0, "src/server.ts") { print $1; exit }')
  { echo "== idle"; echo "grove: $(cmd now)"; echo "grove after GC: $(cmd gc)"; procs; } | tee -a "$OUT/memory.txt"
  for i in $(seq 1 "${MEM_PUSHES:-2}"); do
    url=$(mk grove "m$i") || exit 1
    mem_step "push $i" "git -C '$SRC' push -q '$url' '$BRANCH:refs/heads/main'"
    [ "$i" = 1 ] && main=$url || rmrepo grove "m$i"
  done
  git ls-remote "$main" >/dev/null
  mem_step "clone, awake" "git clone -q '$main' '$W/c' && rm -rf '$W/c'"
  mem_step "$CONC clones at once" "for k in \$(seq 1 $CONC); do git clone -q '$main' '$W/cc'\$k & done; wait; ls -d '$W'/cc* | wc -l | grep -qx $CONC; s=\$?; rm -rf '$W'/cc*; exit \$s"
  sleep "$IDLE"
  { echo "== after $IDLE s idle (the actor asleep)"; echo "grove: $(cmd now)"; echo "grove after GC: $(cmd gc)"; procs; } | tee -a "$OUT/memory.txt"
  mem_step "clone, asleep" "git clone -q '$main' '$W/c' && rm -rf '$W/c'"
  rmrepo grove m1
}

MODE=${1:-measure}
case $MODE in
  table) table "$2" ;;
  clean) podman rm -f "$GC" >/dev/null 2>&1; podman rmi -f "$IMAGE" >/dev/null 2>&1; echo removed "$GC" and "$IMAGE" ;;
  measure|profile|memory)
    mkdir -p "$OUT"
    W=$(mktemp -d /tmp/grove-perf-work.XXXX)
    trap 'cd / && rm -rf "$W"; [ -n "${LP:-}" ] && kill "$LP" 2>/dev/null' EXIT
    NS=perf-r$RANDOM
    { echo "date: $(date -u +%FT%TZ)"; echo "host: $(nproc) cpus, $(free -m | awk '/^Mem/ { print $2 }') MiB"; echo "git client: $(git --version)"
      echo "grove: $C on 127.0.0.1:$P; repository: $SRC ($BRANCH, $(git -C "$SRC" rev-list --count "$BRANCH") commits)"
      echo "runs: RUNS=$RUNS BIG_RUNS=$BIG_RUNS SLEEP_RUNS=$SLEEP_RUNS CONC=$CONC CONC_RUNS=$CONC_RUNS IDLE=$IDLE"
      echo "load at start: $(load)"; echo "containers:"; podman stats --no-stream --format '  {{.Name}} cpu {{.CPUPerc}} mem {{.MemUsage}}' 2>/dev/null; } | tee "$OUT/notes.txt"
    # The node's load every 10 s, to judge how quiet the run was.
    ( while :; do echo "$(date +%s) $(load)" >> "$OUT/load.txt"; sleep 10; done ) & LP=$!
    if [ "$MODE" = profile ]; then profile; exit; fi
    if [ "$MODE" = memory ]; then memory; exit; fi
    git_up
    note "baseline: $(podman exec "$GC" git --version), $(podman exec "$GC" lighttpd -v 2>&1 | head -1)"
    for s in ${SERVERS:-git grove}; do measure_server "$s"; done
    podman rm -f "$GC" >/dev/null
    note "load at end: $(load); 1-min load during the run: min/median/max $(awk '{ print $2 }' "$OUT/load.txt" | sort -n | awk '{ v[NR] = $1 } END { print v[1] "/" v[int((NR + 1) / 2)] "/" v[NR] }')"
    table "$OUT" | tee "$OUT/table.md"
    echo "results: $OUT" ;;
  *) echo "usage: scripts/perf.sh [measure|profile|memory|table DIR|clean]" >&2; exit 2 ;;
esac
