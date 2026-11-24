#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: scripts/sessions.sh churn | PERF_REPO=<repository> scripts/sessions.sh forks"
case "${1:-}" in
  -h|--help)
    echo "$USAGE"
    echo "churn: SESSIONS repositories, AT_ONCE at a time; each gets COMMITS commits pushed one by one and a fresh clone after every 5th"
    echo "forks: PERF_REPO's PERF_BRANCH pushed once, forked FORKS times AT_ONCE at a time, one commit pushed to FORK_WRITES of the forks FORK_AT_ONCE at a time"
    echo "env: GROVE_CONTAINER=grove-qs GROVE_PORT=8787 SESS_OUT SESSIONS=400 AT_ONCE=8 COMMITS=15 FORKS=300 FORK_WRITES=50 FORK_AT_ONCE=4 PERF_BRANCH=master IDLE=60 OP_TIMEOUT=900"
    echo "it makes its own namespace and repositories and deletes only those; it exits 1 if an operation failed or a figure is missing"
    exit 0 ;;
  churn|forks|_session|_fork_push) ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd) || exit 1
. "$HERE/bench-lib.sh"

running() { [ -f "$W/repos" ]; }
session() {
  local name=$1 d=$W/s-$1 c s url
  running || return 0
  url=$(url_of "$NS" "$name"); as_repo "$NS" "$name" || { echo "$name token" >> "$W/failed"; return; }
  if ! { git init -q -b main "$d" && cd "$d"; }; then echo "$name init" >> "$W/failed"; return; fi
  for ((c = 1; c <= COMMITS; c++)); do
    running || return 0
    if ! head -c $((RANDOM % 4000 + 500)) /dev/urandom | base64 > "file$((c % 6)).txt"; then echo "$name write $c" >> "$W/failed"; continue; fi
    if ! { git add -A && git commit -qm "step $c"; }; then echo "$name commit $c" >> "$W/failed"; continue; fi
    s=$(now)
    if limited git push -q "$url" HEAD:main 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/push"; else echo "$name push $c" >> "$W/failed"; fi
    if [ $((c % 5)) = 0 ]; then
      s=$(now)
      if limited git clone -q "$url" "$d.c" 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/clone"; else echo "$name clone $c" >> "$W/failed"; fi
      rm -rf "$d.c"
    fi
  done
  rm -rf "$d"
}

fork_push() {
  local s; s=$(now)
  running || return 0
  as_repo "$NS" "$1" || { echo "$1 token" >> "$W/failed"; return; }
  if limited git -C "$W/base" push -q "$(url_of "$NS" "$1")" HEAD:main 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/fpush"; else echo "$1 fork-push" >> "$W/failed"; fi
}

case $1 in
  _session|_fork_push) trap 'exit 130' INT; trap 'exit 143' TERM ;;
esac
case $1 in
  _session) session "$2"; exit 0 ;;
  _fork_push) fork_push "$2"; exit 0 ;;
esac

MODE=$1
OUT=${SESS_OUT:-/tmp/grove-$MODE-$(date +%Y%m%d-%H%M%S)-$$}
N=${SESSIONS:-400}; K=${AT_ONCE:-8}; COMMITS=${COMMITS:-15}; FORKS=${FORKS:-300}; FORK_WRITES=${FORK_WRITES:-50}; FORK_AT_ONCE=${FORK_AT_ONCE:-4}; IDLE=${IDLE:-60}
SRC=${PERF_REPO:-}; BRANCH=${PERF_BRANCH:-master}
positive N K COMMITS FORKS FORK_AT_ONCE OP_TIMEOUT || exit 2
whole FORK_WRITES IDLE || exit 2
if [ "$MODE" = forks ] && ! git -C "${SRC:-/nonexistent}" rev-parse -q --verify "$BRANCH^{commit}" >/dev/null 2>&1; then
  echo "$USAGE: PERF_REPO must be a repository with branch $BRANCH (PERF_BRANCH); scripts/bench.sh fetches one" >&2
  exit 2
fi
find_cli || exit 1
if [ "$MODE" = churn ]; then room "${TMPDIR:-/tmp}" $((K * 2)) $((N * SESSION_KIB / 1024 + 1)) "$PEAK_SESSIONS" "$K" || exit 1
else
  SRC_SIZES=$(sizes "$SRC" "$BRANCH") || { echo "could not measure the size of $SRC: git count-objects or ls-tree failed" >&2; exit 1; }
  room "${TMPDIR:-/tmp}" $((2 * $(clone_mib "${SRC_SIZES% *}" "${SRC_SIZES#* }"))) $(( $(pushed_mib "${SRC_SIZES% *}") + FORKS * FORK_KIB / 1024 + 1 )) \
    "$PEAK_SESSIONS" $((FORK_AT_ONCE * ${SRC_SIZES% *})) || exit 1
fi
fresh_dir "$OUT" || exit 2
start_work
NS=$MODE-$RUN_ID
fresh_namespace "$NS" || exit 2
export CLI C P W OUT NS COMMITS OP_TIMEOUT
: > "$W/push"; : > "$W/clone"; : > "$W/fpush"; : > "$W/failed"; : > "$OUT/status.txt"

pcts() { sort -n "$1" | awk '{ v[NR] = $1 } END { if (!NR) { print "none"; exit } printf "n %d, p50 %d, p95 %d, p99 %d, max %d ms", NR, v[int((NR - 1) * .5) + 1], v[int((NR - 1) * .95) + 1], v[int((NR - 1) * .99) + 1], v[NR] }'; }
note() { echo "$*" | tee -a "$OUT/report.txt"; }
row() { printf '| %s | %s |\n' "$1" "$2" >> "$OUT/table.md"; }
problem() { echo "$*" | tee -a "$OUT/status.txt" >&2; }
made() {
  local kind=$1 n=$2 file=$3 ok
  ok=$(awk '$1 ~ /^[a-z]+[0-9]+$/ && NF == 4 && $2 != "-"' "$file" | wc -l | tr -d ' ') || { problem "$kind: could not count them"; echo 0; return; }
  awk '{ print $1, ($2 == "-" ? "failed " $3 : "made in " $3 " ms") }' "$file" >> "$OUT/$kind.txt"
  [ "$ok" = "$n" ] || problem "$kind: $((n - ok)) of $n failed"
  echo "$ok"
}
created_names() { awk -v ns="$NS" -v k="$1" '$1 == ns && $4 == k { print $2 }' "$W/repos"; }
figure() { if [ "$2" = "-" ] || [ -z "$2" ]; then problem "missing: $1"; row "$1" missing; else row "$1" "$3"; fi; }
measured() { local n; n=$(count_lines "$1") || { problem "$3: could not count them"; return; }; [ "$n" = "$2" ] || problem "$3: $n of $2 measured"; }
pick_name() { local r; r=$(created_names "$1" | sed -n "$2p"); [ -n "$r" ] || r=$(created_names "$1" | head -1); echo "$r"; }

{ echo "date: $(date -u +%FT%TZ)"; echo "grove's machine: $(machine)"; echo "client: $(uname -sm), $(git --version)"; echo "namespace: $NS"; } > "$OUT/notes.txt"
printf '| %s | %s |\n|---|---|\n' "$MODE" "measured" > "$OUT/table.md"
note "start: $(state)"

if [ "$MODE" = churn ]; then
  note "== session churn: $N sessions, $K at once; each: $COMMITS commits pushed one by one, a fresh clone after every 5th"
  many create "$NS" r 0 "$N" "$K" | tee "$W/created" | own_created "$NS" || problem "making the repositories: the command failed"
  ok=$(made repositories "$N" "$W/created")
  d0=$(kib_now); c0=$(cpu_ms "$C") || c0=
  sampler_start "$C" "$W/mem"
  t=$(now)
  created_names repo | xargs -P "$K" -L 1 "$HERE/sessions.sh" _session || problem "the session workers failed (xargs exit $?)"
  t=$(elapsed "$t") || { problem "the clock failed"; t=; }; sampler_stop; peak=$(peak_of "$W/mem")
  ops=$(( $(wc -l < "$W/push") + $(wc -l < "$W/clone") ))
  failed=$(wc -l < "$W/failed" | tr -d ' ')
  [ "$failed" = 0 ] || problem "git operations: $failed failed (first: $(head -1 "$W/failed"))"
  measured "$W/push" $((ok * COMMITS)) "pushes"
  measured "$W/clone" $((ok * (COMMITS / 5))) "clones"
  grew=$(grown "$d0")
  note "  wall ${t:-unreadable} ms = $(per_second "$((ok * 60))" "$t") sessions a minute, $(per_second "$ops" "$t") git operations a second; server cpu $(c1=$(cpu_ms "$C") && d=$(delta "$c0" "$c1") && echo $(( d / 1000 )) || echo unreadable) s; git operations failed $failed"
  note "  push: $(pcts "$W/push")"
  note "  clone: $(pcts "$W/clone")"
  note "  container anon peak (100 ms samples) ${peak:-missing} MiB; data dir grew ${grew:-?} KiB"
  figure "sessions, $K at once" "$t" "$ok of $N, $COMMITS pushes and $((COMMITS / 5)) clones each, in $t ms"
  figure "a session's small push, p50 / p99" "$(pct "$W/push" 50)" "$(pct "$W/push" 50) / $(pct "$W/push" 99) ms"
  figure "a session's clone, p50 / p99" "$(pct "$W/clone" 50)" "$(pct "$W/clone" 50) / $(pct "$W/clone" 99) ms"
  figure "container anon peak (100 ms samples)" "$peak" "$peak MiB"
  figure "disk a session (the data dir's growth)" "$grew" "$([ -z "$grew" ] || echo "$(( grew / N )) KiB")"
  note "  right after: $(state)"; pause "$IDLE"; note "  after $IDLE s idle: $(state)"
  r=$(pick_name repo 7)
  if [ -z "$r" ]; then problem "missing: clone of a session idle for $IDLE s, no session was made"
  else
    s=$(now)
    if ( as_repo "$NS" "$r" && limited git clone -q "$(url_of "$NS" "$r")" "$W/idle" 2>> "$OUT/client.log" ); then
      ms=$(ms_since "$s"); note "  clone of a session idle for $IDLE s: ${ms:-unreadable} ms"; figure "clone of a session idle for $IDLE s" "$ms" "$ms ms"
    else problem "clone of an idle session failed"; fi
  fi
else
  note "== fork fan-out: $BRANCH of $SRC pushed once, forked $FORKS times $K at once, one commit pushed to $FORK_WRITES of the forks $FORK_AT_ONCE at a time"
  many create "$NS" r 0 1 1 | tee "$W/created" | own_created "$NS" || problem "making the baseline: the command failed"
  [ "$(made repositories 1 "$W/created")" = 1 ] || exit 1
  as_repo "$NS" r0 || { problem "no token is recorded for the baseline"; exit 1; }
  s=$(now)
  limited git -C "$SRC" push -q "$(url_of "$NS" r0)" "$BRANCH:refs/heads/main" 2>> "$OUT/client.log" || { problem "the baseline push failed"; exit 1; }
  ms=$(ms_since "$s"); note "  baseline push: ${ms:-unreadable} ms"; figure "baseline push ($(shown git -C "$SRC" rev-list --count "$BRANCH") commits)" "$ms" "$ms ms"
  pause 5; d0=$(kib_now); note "  before forks: $(state)"
  t=$(now); many fork "$NS" f 0 "$FORKS" "$K" r0 | tee "$W/forks" | own_created "$NS" fork || problem "forking: the command failed"; t=$(elapsed "$t") || { problem "the clock failed"; t=; }
  ok=$(made forks "$FORKS" "$W/forks")
  awk '$2 != "-" { print $3 }' "$W/forks" > "$W/fk"; awk '$2 != "-" && $4 != "-" { print $4 }' "$W/forks" > "$W/fks"
  note "  $ok of $FORKS forks in ${t:-unreadable} ms, $K at once = $(per_second "$ok" "$t") a second"
  note "  fork, whole call: $(pcts "$W/fk")"; note "  fork, server's own time: $(pcts "$W/fks")"
  pause 5; grew=$(grown "$d0")
  note "  data dir grew ${grew:-?} KiB for the forks"
  figure "forks, $K at once, the client's start included" "$t" "$ok of $FORKS in $t ms = $(per_second "$ok" "$t") a second"
  figure "a fork's call, $K at once: p50 / slowest" "$(pct "$W/fk" 50)" "$(pct "$W/fk" 50) / $(pct "$W/fk" 100) ms"
  figure "a fork, the server's own time: p50" "$(pct "$W/fks" 50)" "$(pct "$W/fks" 50) ms"
  figure "disk a fork (the data dir's growth)" "$grew" "$([ -z "$grew" ] || echo "$(( grew / FORKS )) KiB")"
  note "  after forks: $(state)"
  if limited git clone -q "$(url_of "$NS" r0)" "$W/base" 2>> "$OUT/client.log"; then
    if (cd "$W/base" && echo change > agent.txt && git add agent.txt && git commit -qm agent); then
      created_names fork | head -n "$FORK_WRITES" | xargs -P "$FORK_AT_ONCE" -L 1 "$HERE/sessions.sh" _fork_push || problem "the fork pushers failed (xargs exit $?)"
    else problem "the commit to push to the forks failed"; fi
  else problem "the clone of the baseline failed"; fi
  created_names fork | head -n "$FORK_WRITES" > "$W/writes"; writes=$(count_lines "$W/writes") || { problem "could not count the forks to push to"; writes=0; }
  measured "$W/fpush" "$writes" "pushes to forks"
  [ "$writes" = "$FORK_WRITES" ] || problem "pushes to forks: $writes forks to push to, $FORK_WRITES asked for"
  failed=$(wc -l < "$W/failed" | tr -d ' ')
  [ "$failed" = 0 ] || problem "pushes to forks: $failed failed"
  note "  first push to a fork ($FORK_AT_ONCE at once): $(pcts "$W/fpush")"
  [ "$FORK_WRITES" = 0 ] || figure "first push to a fork, $FORK_AT_ONCE at once: p50 / p99" "$(pct "$W/fpush" 50)" "$(pct "$W/fpush" 50) / $(pct "$W/fpush" 99) ms"
  r=$(pick_name fork 3)
  if [ -z "$r" ]; then problem "missing: clone of a fork, no fork was made"
  else
    s=$(now)
    if ( as_repo "$NS" "$r" && limited git clone -q "$(url_of "$NS" "$r")" "$W/fc" 2>> "$OUT/client.log" ); then
      ms=$(ms_since "$s"); note "  clone of a fork: ${ms:-unreadable} ms"; figure "clone of a fork" "$ms" "$ms ms"
    else problem "the clone of a fork failed"; fi
  fi
fi
left=$(delete_owned)
[ "$left" = 0 ] || problem "deleting: $left failed"
note "end: $(state)"
echo "results: $OUT"
[ ! -s "$OUT/status.txt" ] || exit 1
