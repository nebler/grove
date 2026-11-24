#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: PERF_REPO=<repository> scripts/perf.sh [measure|profile|memory|table DIR|clean]"
case "${1:-}" in
  -h|--help)
    echo "$USAGE"
    echo "env: GROVE_CONTAINER=grove-qs GROVE_PORT=8787 GIT_CONTAINER=grove-perf-git GIT_PORT=8794 GIT_MEMORY=1500m PERF_REPO PERF_BRANCH=master PERF_OUT"
    echo "     SERVERS='git grove' RUNS=5 BIG_RUNS=5 SLEEP_RUNS=3 CONC=10 CONC_RUNS=3 IDLE=45 OP_TIMEOUT=900 PERF_ON_MAIN=0"
    echo "measure runs with Docker or Podman, here or on a server; profile and memory need Podman on Linux"
    echo "it makes its own namespace, repositories and plain git container and removes only those; it exits 1 if an operation failed or a figure is missing"
    echo "clean removes GIT_CONTAINER and the image whatever made them"
    exit 0 ;;
esac
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd) || exit 1
. "$HERE/bench-lib.sh"
GC=${GIT_CONTAINER:-grove-perf-git}
GP=${GIT_PORT:-8794}
SRC=${PERF_REPO:-}
BRANCH=${PERF_BRANCH:-master}
SERVERS=${SERVERS:-git grove}
RUNS=${RUNS:-5}; BIG_RUNS=${BIG_RUNS:-5}; SLEEP_RUNS=${SLEEP_RUNS:-3}; CONC=${CONC:-10}; CONC_RUNS=${CONC_RUNS:-3}; IDLE=${IDLE:-45}
OUT=${PERF_OUT:-/tmp/grove-perf-$(date +%Y%m%d-%H%M%S)-$$}
IMAGE=localhost/grove-perf-git
CHECK=()
SAMPLED="100 ms samples of the cgroup's anon memory"

if [ "$C" = grove ] && [ "${PERF_ON_MAIN:-0}" != 1 ]; then
  echo "perf.sh measures the instance named by GROVE_CONTAINER; for the main one (grove) set PERF_ON_MAIN=1" >&2
  exit 2
fi

hpid() { podman top "$1" hpid args 2>/dev/null | awk -v m="$2" 'index($0, m) { print $1; exit }'; }
grove_pid() { podman top "$C" hpid args 2>/dev/null | awk 'index($0, "preflight") && index($0, "src/server.ts") { print $1; exit }'; }
rec() {
  case ${4#-} in ''|*[!0-9.]*) echo "missing: $1 $2, run $3 (got '$4')" >> "$OUT/status.txt"; return ;; esac
  printf '%s\t%s\t%s\t%s\t%s\n' "$@" >> "$OUT/runs.tsv"; printf '   %-5s %-28s run %-2s %s %s\n' "$@"
  case $2 in *failed) echo "failed: $1 $2, run $3" >> "$OUT/status.txt" ;; esac
}
note() { echo "$*" | tee -a "$OUT/notes.txt"; }
has_server() { case " $SERVERS " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

git_up() {
  if ! "$CLI" image inspect "$IMAGE" >/dev/null 2>&1; then
    "$CLI" build -q -t "$IMAGE" -f "$HERE/perf/git.Containerfile" "$HERE/perf" >/dev/null || { echo "building $IMAGE failed" >&2; exit 1; }
    own_image "$IMAGE"
  fi
  "$CLI" run -d --name "$GC" --memory "${GIT_MEMORY:-1500m}" -p "127.0.0.1:$GP:8080" "$IMAGE" >/dev/null || { echo "starting $GC failed" >&2; exit 1; }
  own_container "$GC"
  for ((try = 1; try <= 30; try++)); do curl -s -o /dev/null "http://127.0.0.1:$GP/" && return; sleep 1; done
  echo "the baseline did not come up" >&2; exit 1
}

mk() {
  case $1 in
    grove)
      local out rc t
      out=$(api "$NS" create "$2"); rc=$?
      t=$(printf '%s\n' "$out" | field token)
      [ -z "$t" ] || own_repo "$NS" "$2" "$t"
      [ "$rc" = 0 ] && [ -n "$t" ] || return 1
      URL=$(url_of "$NS" "$2"); as_repo "$NS" "$2" ;;
    git) "$CLI" exec "$GC" git init -q --bare -b main "/srv/git/$2.git" || return 1; URL=http://127.0.0.1:$GP/git/$2.git; as_nobody ;;
  esac
}
use() { if [ "$1" = grove ]; then URL=$(url_of "$NS" "$2"); as_repo "$NS" "$2" || return 1; else URL=http://127.0.0.1:$GP/git/$2.git; as_nobody; fi; }
rmrepo() {
  case $1 in
    grove) local left; { left=$(echo "$2" | delete_repos "$NS") && [ "$left" = 0 ]; } || rec grove "delete failed" 1 1 exit ;;
    git) "$CLI" exec "$GC" rm -rf "/srv/git/$2.git" ;;
  esac
}
git_mib() { local v; v=$("$CLI" exec "$GC" du -sb "/srv/git/$1.git") || return 1; num "$(printf '%s\n' "$v" | awk 'NR == 1 { printf "%.0f\n", int($1 / 1048576) }')"; }
container() { if [ "$1" = grove ]; then echo "$C"; else echo "$GC"; fi; }
logline() { "$CLI" logs --since "${2:-60}s" "$C" 2>&1 | grep "msg=\"$1\"" | tail -1; }
logfield() { sed -n "s/.* $1=\([^ ]*\).*/\1/p"; }
timed() {
  local s=$1 m=$2 i=$3 t c0 c1 rc; shift 3
  c0=$(cpu_ms "$(container "$s")"); t=$(now)
  limited "$@" >> "$OUT/client.log" 2>&1; rc=$?
  t=$(ms_since "$t"); c1=$(cpu_ms "$(container "$s")")
  if [ $rc -ne 0 ]; then CHECK=(); rec "$s" "$m failed" "$i" "$rc" exit; return $rc; fi
  if [ ${#CHECK[@]} -gt 0 ] && ! "${CHECK[@]}"; then CHECK=(); rec "$s" "$m, which did not do its work, failed" "$i" 1 exit; return 1; fi
  CHECK=()
  rec "$s" "$m" "$i" "$t" ms
  rec "$s" "$m, server cpu" "$i" "$(delta "$c0" "$c1")" ms
}

measure_server() {
  local s=$1 i main='' rc c1 TIP=''
  SRC_TIP=$(git -C "$SRC" rev-parse "$BRANCH^{commit}") || { echo "failed: reading $BRANCH's tip in $SRC" | tee -a "$OUT/status.txt"; return; }
  echo "== $s"
  for ((i = 1; i <= BIG_RUNS; i++)); do
    local d0='' g name=express-$i
    mk "$s" "$name" || { rec "$s" "create failed" "$i" 1 exit; continue; }
    [ "$s" = grove ] && d0=$(kib_now)
    sampler_start "$(container "$s")" "$W/mem"
    CHECK=(serves "$URL" "$SRC_TIP"); timed "$s" "push, whole repository" "$i" git -C "$SRC" push -q "$URL" "$BRANCH:refs/heads/main"; rc=$?
    sampler_stop
    [ $rc = 0 ] || { rmrepo "$s" "$name"; continue; }
    rec "$s" "push, whole repository: container anon peak ($SAMPLED)" "$i" "$(peak_of "$W/mem")" MiB
    if [ "$s" = grove ]; then
      rec grove "push: storing objects (log)" "$i" "$(logline "push stored" "$((OP_TIMEOUT + 60))" | logfield ms)" ms
      sleep 5
      rec grove "5 s after a push: grove process RSS" "$i" "$(grove_rss)" MiB
      rec grove "5 s after a push: engine process RSS" "$i" "$(engine_rss)" MiB
      g=$(grown "$d0"); rec grove "disk: data dir growth" "$i" "${g:+$(( g / 1024 ))}" MiB
    else
      sleep 5
      rec git "disk: repository as pushed" "$i" "$(git_mib "$name")" MiB
    fi
    rec "$s" "5 s after a push: container anon" "$i" "$(anon_mib "$(container "$s")")" MiB
    if [ -z "$main" ]; then main=$name; else rmrepo "$s" "$name"; fi
  done
  [ -n "$main" ] || { echo "no repository was pushed to $s" | tee -a "$OUT/status.txt"; return; }
  use "$s" "$main" || { echo "failed: no token recorded for $main" | tee -a "$OUT/status.txt"; return; }
  TIP=$SRC_TIP
  if [ "$s" = grove ]; then
    api "$NS/$main" info > "$OUT/grove-info.json"
    b=$(field storedBytes < "$OUT/grove-info.json"); rec grove "disk: stored (logical)" 1 "$(is_count "$b" && echo $(( b >> 20 )))" MiB
  else
    for ((i = 1; i <= RUNS; i++)); do
      git ls-remote "$URL" >/dev/null
      CHECK=(holds "$W/c" "$TIP"); timed git "clone, before git gc" "$i" git clone -q "$URL" "$W/c"; rm -rf "$W/c"
    done
    "$CLI" exec "$GC" git -C "/srv/git/$main.git" gc -q
    rec git "disk: repository after git gc" 1 "$(git_mib "$main")" MiB
  fi

  for ((i = 1; i <= RUNS; i++)); do timed "$s" "ls-remote" "$i" git ls-remote "$URL"; done
  for ((i = 1; i <= RUNS; i++)); do
    git ls-remote "$URL" >/dev/null
    CHECK=(holds "$W/c" "$TIP"); timed "$s" "clone, awake" "$i" git clone -q "$URL" "$W/c"
    [ "$s" = grove ] && rec grove "clone: planning the pack (log)" "$i" "$(logline "fetch planned" 60 | logfield ms)" ms
    rm -rf "$W/c"
  done

  if limited git clone -q "$URL" "$W/work" >> "$OUT/client.log" 2>&1 && limited git clone -q "$URL" "$W/fetcher" >> "$OUT/client.log" 2>&1; then
    for ((i = 1; i <= RUNS; i++)); do
      local new
      if new=$(small_commit "$W/work" "$i"); then
        CHECK=(tracks "$W/work" "$new"); timed "$s" "push, one small commit" "$i" git -C "$W/work" push -q origin HEAD:main && TIP=$new
        CHECK=(tracks "$W/fetcher" "$new")
        timed "$s" "fetch, one new commit" "$i" git -C "$W/fetcher" fetch -q origin &&
          { [ "$s" != grove ] || rec grove "fetch: planning the pack (log)" "$i" "$(logline "fetch planned" 60 | logfield ms)" ms; }
      else
        rec "$s" "commit for a small push failed" "$i" 1 exit
      fi
    done
  else
    rec "$s" "clone for the small pushes failed" 1 1 exit
  fi
  rm -rf "$W/work" "$W/fetcher"

  if [ "$s" = grove ]; then
    for ((i = 1; i <= RUNS; i++)); do
      local t out rc token
      t=$(now); out=$(api "$NS" fork "$main" "fork-$i"); rc=$?; token=$(printf '%s\n' "$out" | field token)
      [ -z "$token" ] || own_repo "$NS" "fork-$i" "$token" fork
      if [ "$rc" = 0 ] && [ -n "$token" ]; then
        rec grove "fork (server's forkMs)" "$i" "$(echo "$out" | field forkMs)" ms
        rec grove "fork (api call through npx, wall)" "$i" "$(ms_since "$t")" ms
        rmrepo grove "fork-$i"
      else
        rec grove "fork failed" "$i" 1 exit
        [ -z "$token" ] || rmrepo grove "fork-$i"
      fi
    done
  fi

  for ((i = 1; i <= CONC_RUNS; i++)); do
    local c0 res ok
    git ls-remote "$URL" >/dev/null 2>> "$OUT/client.log" || rec "$s" "ls-remote before the clones at once failed" "$i" 1 exit
    sampler_start "$(container "$s")" "$W/mem"
    c0=$(cpu_ms "$(container "$s")")
    res=$(CLIENT_LOG="$OUT/client.log" clones_at_once "$W" "$URL" "$TIP" "$CONC"); ok=$?
    c1=$(cpu_ms "$(container "$s")")
    sampler_stop
    if [ $ok = 0 ]; then
      rec "$s" "$CONC clones at once: total" "$i" "$(printf '%s\n' "$res" | sed -n 's/^ms //p')" ms
      rec "$s" "$CONC clones at once, server cpu" "$i" "$(delta "$c0" "$c1")" ms
      rec "$s" "$CONC clones at once: container anon peak ($SAMPLED)" "$i" "$(peak_of "$W/mem")" MiB
    else
      rec "$s" "$CONC clones at once: some clones failed" "$i" "$(printf '%s\n' "$res" | sed -n 's/^failed //p')" clones
    fi
    rm -rf "$W"/cc*
  done

  if [ "$s" = grove ]; then
    for ((i = 1; i <= SLEEP_RUNS; i++)); do
      pause "$IDLE"
      CHECK=(holds "$W/c" "$TIP"); timed grove "clone, after $IDLE s idle" "$i" git clone -q "$URL" "$W/c"; rm -rf "$W/c"
    done
  fi
  rmrepo "$s" "$main"
}

missing() {
  local s m
  for s in $SERVERS; do
    for m in "push, whole repository" "push, whole repository, server cpu" "push, whole repository: container anon peak ($SAMPLED)" \
      "5 s after a push: container anon" "ls-remote" "clone, awake" "push, one small commit" "fetch, one new commit" \
      "$CONC clones at once: total" "$CONC clones at once, server cpu" "$CONC clones at once: container anon peak ($SAMPLED)"; do
      [ -n "$(median_of "$OUT/runs.tsv" "$s" "$m")" ] || echo "missing: $s $m" >> "$OUT/status.txt"
    done
  done
  if has_server git; then
    for m in "clone, before git gc" "disk: repository as pushed" "disk: repository after git gc"; do
      [ -n "$(median_of "$OUT/runs.tsv" git "$m")" ] || echo "missing: git $m" >> "$OUT/status.txt"
    done
  fi
  if has_server grove; then
    for m in "push: storing objects (log)" "5 s after a push: grove process RSS" "5 s after a push: engine process RSS" "disk: data dir growth" \
      "disk: stored (logical)" "clone: planning the pack (log)" "fetch: planning the pack (log)" "fork (server's forkMs)" "fork (api call through npx, wall)"; do
      [ -n "$(median_of "$OUT/runs.tsv" grove "$m")" ] || echo "missing: grove $m" >> "$OUT/status.txt"
    done
    if [ "$SLEEP_RUNS" -gt 0 ]; then
      [ -n "$(median_of "$OUT/runs.tsv" grove "clone, after $IDLE s idle")" ] || echo "missing: grove clone, after $IDLE s idle" >> "$OUT/status.txt"
    fi
  fi
}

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

threads() {
  podman exec "$1" sh -c 'for t in /proc/[0-9]*/task/[0-9]*; do p=${t%/task/*}; s=$(cat $t/stat 2>/dev/null) || continue; echo "$t|$(cat $p/comm)|$(cat $t/comm)|$s"; done' 2>/dev/null |
    awk -F'|' '{ split($4, a, ") "); split(a[2], f, " "); print $1 "\t" $2 "\t" $3 "\t" f[12] + f[13] }'
}
thread_diff() {
  awk -F'\t' 'NR == FNR { b[$1] = $4; next } { d = $4 - b[$1]; if (d > 0) { gsub(/[0-9]+$/, "", $3); s[$2 "\t" $3] += d } }
    END { for (k in s) printf "%.2f\t%s\n", s[k] / 100, k }' "$1" "$2" | sort -rn
}

failed_step() { echo "$*" >> "$W/failed_steps"; }
steps_failed() { [ ! -s "$W/failed_steps" ] || { echo "failed: $(paste -sd ';' "$W/failed_steps")" >&2; return 0; }; return 1; }
profile_one() {
  local what=$1 url=$2 gp=$3 ep t0 f
  if ! { ep=$(hpid "$C" rivet-engine) && num "$ep" >/dev/null; }; then failed_step "$what: the engine's process"; ep=; fi
  threads "$C" > "$W/t0" || failed_step "$what: thread CPU before"
  if command -v perf >/dev/null && [ "${PERF:-1}" = 1 ]; then
    perf record -q -F 499 -p "$gp${ep:+,$ep}" -o "$OUT/$what.perf.data" >/dev/null 2>&1 & PERFPID=$!
  fi
  kill -USR2 "$gp"; sleep 0.5
  local rc
  t0=$(now)
  case $what in
    push) limited git -C "$SRC" push -q "$url" "$BRANCH:refs/heads/main" >> "$OUT/client.log" 2>&1 ;;
    clone|clone-asleep) limited git clone -q "$url" "$W/c" >> "$OUT/client.log" 2>&1 ;;
    fetch) limited git -C "$W/fetcher" fetch -q origin >> "$OUT/client.log" 2>&1 ;;
  esac
  rc=$?
  rm -rf "$W/c"
  if [ "$rc" = 0 ]; then echo "$what: $(shown ms_since "$t0") ms wall" | tee "$OUT/$what-wall.txt"
  else echo "$what failed (exit $rc)" | tee "$OUT/$what-wall.txt"; failed_step "$what (exit $rc)"; fi
  sleep 1; kill -USR2 "$gp" || failed_step "$what: signalling grove to stop profiling"; sleep 3
  threads "$C" > "$W/t1" || failed_step "$what: thread CPU after"
  { echo "cpu s	process	thread"; thread_diff "$W/t0" "$W/t1"; } > "$OUT/$what-threads.tsv" || failed_step "$what: thread CPU"
  if [ -n "${PERFPID:-}" ]; then
    kill -INT "$PERFPID"; wait "$PERFPID" 2>/dev/null; rc=$?
    case $rc in 0|130) ;; *) failed_step "$what: perf record (exit $rc)" ;; esac
    if [ -s "$OUT/$what.perf.data" ]; then
      perf report -i "$OUT/$what.perf.data" --stdio --sort comm,dso 2>/dev/null | grep -v '^#' | grep -v '^$' | head -25 > "$OUT/$what-perf-dso.txt" || failed_step "$what: perf report by library"
      perf report -i "$OUT/$what.perf.data" --stdio --sort dso,sym 2>/dev/null | grep -v '^#' | grep -v '^$' | head -40 > "$OUT/$what-perf-sym.txt" || failed_step "$what: perf report by symbol"
    else
      failed_step "$what: perf recorded nothing"
    fi
    rm -f "$OUT/$what.perf.data"; PERFPID=
  fi
  if f=$(podman exec "$C" sh -c 'ls -t /tmp/grove-*.cpuprofile | head -1') && [ -n "$f" ]; then
    podman exec "$C" node /w/scripts/perf/cpuprofile.mjs "$f" 30 > "$OUT/$what-profile.txt" || failed_step "$what: summarizing the CPU profile"
    { podman cp "$C:$f" "$OUT/$what.cpuprofile" && podman exec "$C" rm -f "$f"; } || failed_step "$what: copying the CPU profile"
  else
    failed_step "$what: no CPU profile was written"
  fi
  podman logs --since 600s "$C" 2>&1 | grep -E 'msg="(push stored|fetch planned)"' | tail -1 > "$OUT/$what-log.txt" || failed_step "$what: grove's log line"
}

profile() {
  local gp url
  gp=$(grove_pid); num "$gp" >/dev/null || { echo "could not find grove's process in $C" >&2; exit 1; }
  tr '\0' '\n' < "/proc/$gp/environ" | grep -q profiler.cjs || {
    echo "grove was not started with the profiler: restart it with GROVE_ENV=\"-e NODE_OPTIONS=--require=/w/scripts/perf/profiler.cjs\"" >&2; exit 2; }
  mk grove prof || exit 1
  url=$URL
  profile_one push "$url" "$gp"
  git ls-remote "$url" >/dev/null || failed_step "ls-remote"
  profile_one clone "$url" "$gp"
  if git clone -q "$url" "$W/work" && git clone -q "$url" "$W/fetcher" &&
    (cd "$W/work" && echo perf > perf.txt && git add perf.txt && git commit -qm perf && git push -q origin HEAD:main); then
    profile_one fetch "$url" "$gp"
  else
    failed_step "the fetch's setup"
  fi
  pause "$IDLE"
  profile_one clone-asleep "$url" "$gp"
  rmrepo grove prof
  ! steps_failed || exit 1
}

cmd() {
  local CMDN; CMDN=$(date +%s%N)
  podman exec "$C" sh -c "echo '$CMDN $1' > /tmp/grove-mem-$GPID.cmd"
  sleep 1
  podman exec "$C" sh -c "grep '\"n\":\"$CMDN\"' /tmp/grove-mem-$GPID.out" |
    sed 's/.*"thread":\([0-9]*\).*"rss":\([0-9.]*\),"heapTotal":\([0-9.]*\),"heapUsed":\([0-9.]*\),"external":\([0-9.]*\),"arrayBuffers":\([0-9.]*\).*/\1 \2 \3 \4 \5 \6/' |
    awk '{ printf "t%s heap %s/%s ext %s/%s; ", $1, $4, $3, $5, $6; r = $2 } END { if (NR) printf "rss %s MiB (MiB: heap used/total, external/arrayBuffers)\n", r; else { print "unreadable"; exit 1 } }' ||
    failed_step "grove's memory report ($1)"
}
host_rss() { awk '/^VmRSS/ { r = int($2 / 1024) } /^RssAnon/ { a = int($2 / 1024) } END { if (r == "" || a == "") exit 1; printf "%.0f %.0f\n", r, a }' "/proc/$1/status" 2>/dev/null; }
sample_engine() {
  local cg g e a
  cg=$(podman inspect -f '{{.State.CgroupPath}}' "$C") && [ -n "$cg" ] || return 1
  while [ -e "$2" ]; do
    g=$(host_rss "$HP") && e=$(host_rss "$EPID") && a=$(awk '/^anon / { printf "%.0f\n", int($2 / 1048576) }' "/sys/fs/cgroup$cg/memory.stat") || return 1
    [[ "$g $e $a" =~ ^[0-9]+\ [0-9]+\ [0-9]+\ [0-9]+\ [0-9]+$ ]] || return 1
    echo "$g $e $a" >> "$1"; sleep 0.05
  done
}
col_max() { cut -d' ' -f"$2" "$1" | sort -n | tail -1; }
proc_rss() {
  local v
  if v=$(host_rss "$1") && [[ $v =~ ^[0-9]+\ [0-9]+$ ]]; then echo "${v/ //}"; else failed_step "the RSS of process $1"; echo unreadable; fi
}
container_anon() { local a; if a=$(anon_mib "$C"); then echo "$a"; else failed_step "the container's anon memory"; echo unreadable; fi; }
procs() { echo "grove RSS/anon $(proc_rss "$HP") MiB; engine RSS/anon $(proc_rss "$EPID") MiB; container anon $(container_anon) MiB"; }
mem_step() {
  local label=$1 f=$W/eng sp t; shift
  cmd peak >/dev/null
  : > "$f"; : > "$W/sampling"; sample_engine "$f" "$W/sampling" & sp=$!
  t=$(now)
  limited bash -c "$1" >> "$OUT/client.log" 2>&1 || { echo "$label: failed" | tee -a "$OUT/memory.txt"; failed_step "$label"; }
  t=$(shown ms_since "$t")
  rm -f "$W/sampling"
  wait "$sp" || { failed_step "$label: memory samples"; : > "$f"; }
  { echo "== $label: $t ms (load $(shown load))"
    echo "grove peak:     $(cmd peak)"
    echo "peaks: grove RSS/anon $(col_max "$f" 1)/$(col_max "$f" 2) MiB; engine RSS/anon $(col_max "$f" 3)/$(col_max "$f" 4) MiB; container anon $(col_max "$f" 5) MiB"
    sleep 5
    echo "grove after 5s: $(cmd now)"
    echo "grove after GC: $(cmd gc)"
    procs; } | tee -a "$OUT/memory.txt"
}
memory() {
  local main
  MEM_PUSHES=${MEM_PUSHES:-2}; positive MEM_PUSHES || exit 2
  HP=$(grove_pid); EPID=$(hpid "$C" rivet-engine)
  { num "$HP" >/dev/null && num "$EPID" >/dev/null; } || { echo "could not find grove's or the engine's process in $C" >&2; exit 1; }
  tr '\0' '\n' < "/proc/$HP/environ" | grep -q memory.cjs || {
    echo "grove was not started with memory.cjs: restart it with GROVE_ENV=\"-e NODE_OPTIONS=--require=/w/scripts/perf/memory.cjs\"" >&2; exit 2; }
  GPID=$(podman top "$C" pid args 2>/dev/null | awk 'index($0, "preflight") && index($0, "src/server.ts") { print $1; exit }')
  { echo "== idle"; echo "grove: $(cmd now)"; echo "grove after GC: $(cmd gc)"; procs; } | tee -a "$OUT/memory.txt"
  for ((i = 1; i <= MEM_PUSHES; i++)); do
    mk grove "m$i" || exit 1
    mem_step "push $i" "git -C '$SRC' push -q '$URL' '$BRANCH:refs/heads/main'"
    if [ "$i" = 1 ]; then main=$URL; else rmrepo grove "m$i"; fi
  done
  use grove m1 || exit 1
  git ls-remote "$main" >/dev/null || failed_step "ls-remote"
  mem_step "clone, awake" "git clone -q '$main' '$W/c' && rm -rf '$W/c'"
  mem_step "$CONC clones at once" "p=; for ((k = 1; k <= $CONC; k++)); do git clone -q '$main' '$W/cc'\$k & p=\"\$p \$!\"; done; s=0; for j in \$p; do wait \$j || s=1; done; rm -rf '$W'/cc*; exit \$s"
  pause "$IDLE"
  { echo "== after $IDLE s idle (the actor asleep)"; echo "grove: $(cmd now)"; echo "grove after GC: $(cmd gc)"; procs; } | tee -a "$OUT/memory.txt"
  mem_step "clone, asleep" "git clone -q '$main' '$W/c' && rm -rf '$W/c'"
  rmrepo grove m1
  ! steps_failed || exit 1
}

[ "${BASH_SOURCE[0]}" = "$0" ] || return 0
MODE=${1:-measure}
case $MODE in
  table) table "$2" ;;
  clean)
    left=
    for c in docker podman; do
      command -v "$c" >/dev/null || continue
      if "$c" container inspect "$GC" >/dev/null 2>&1; then "$c" rm -f "$GC" >/dev/null && echo "removed container $GC ($c)" || left="$left $c:$GC"; fi
      if "$c" image inspect "$IMAGE" >/dev/null 2>&1; then "$c" rmi -f "$IMAGE" >/dev/null && echo "removed image $IMAGE ($c)" || left="$left $c:$IMAGE"; fi
    done
    [ -z "$left" ] || { echo "could not remove:$left" >&2; exit 1; } ;;
  measure|profile|memory)
    git -C "${SRC:-/nonexistent}" rev-parse -q --verify "$BRANCH^{commit}" >/dev/null 2>&1 || { echo "$USAGE: PERF_REPO must be a repository with branch $BRANCH (PERF_BRANCH); scripts/bench.sh fetches one" >&2; exit 2; }
    positive RUNS BIG_RUNS CONC CONC_RUNS OP_TIMEOUT || exit 2
    whole SLEEP_RUNS IDLE || exit 2
    find_cli || exit 1
    if [ "$MODE" = measure ] && has_server git && "$CLI" container inspect "$GC" >/dev/null 2>&1; then
      echo "a container named $GC exists already; perf.sh removes only what it creates: remove it, or set GIT_CONTAINER to a free name" >&2
      exit 2
    fi
    fresh_dir "$OUT" || exit 2
    start_work
    NS=perf-$RUN_ID
    fresh_namespace "$NS" || exit 2
    : > "$OUT/status.txt"
    { echo "date: $(date -u +%FT%TZ)"; echo "grove's machine: $(machine)"; echo "client: $(uname -sm), $(git --version)"
      echo "grove: $C ($CLI) on 127.0.0.1:$P, namespace $NS; repository: $SRC ($BRANCH at $(git -C "$SRC" rev-parse --short "$BRANCH"), $(git -C "$SRC" rev-list --count "$BRANCH") commits)"
      echo "runs: SERVERS='$SERVERS' RUNS=$RUNS BIG_RUNS=$BIG_RUNS SLEEP_RUNS=$SLEEP_RUNS CONC=$CONC CONC_RUNS=$CONC_RUNS IDLE=$IDLE"
      echo "load at start: $(shown load)"; } | tee "$OUT/notes.txt"
    ( while :; do l=$(load) && echo "$(date +%s) $l" >> "$OUT/load.txt"; sleep 10; done ) &
    if [ "$MODE" = profile ]; then profile; exit; fi
    if [ "$MODE" = memory ]; then memory; exit; fi
    if has_server git; then git_up; note "baseline: $("$CLI" exec "$GC" git --version), $("$CLI" exec "$GC" lighttpd -v 2>&1 | head -1)"; fi
    for s in $SERVERS; do measure_server "$s"; done
    note "load at end: $(shown load); 1-min load during the run: min/median/max $(awk '{ print $2 }' "$OUT/load.txt" | sort -n | awk '{ v[NR] = $1 } END { print v[1] "/" v[int((NR + 1) / 2)] "/" v[NR] }')"
    table "$OUT" | tee "$OUT/table.md" || echo "failed: writing $OUT/table.md" >> "$OUT/status.txt"
    missing
    echo "results: $OUT"
    if [ -s "$OUT/status.txt" ]; then cat "$OUT/status.txt" >&2; exit 1; fi ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
