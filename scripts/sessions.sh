#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: scripts/sessions.sh churn | PERF_REPO=<bare repository> scripts/sessions.sh forks"
case "${1:-}" in
  -h|--help)
    echo "$USAGE"
    echo "churn: SESSIONS repositories, AT_ONCE at a time; each gets COMMITS commits pushed one by one and a fresh clone after every 5th"
    echo "forks: PERF_REPO's PERF_BRANCH pushed once, forked FORKS times AT_ONCE at a time, one commit pushed to FORK_WRITES of the forks"
    echo "env: GROVE_CONTAINER=grove-qs GROVE_PORT=8787 SESS_OUT SESSIONS=400 AT_ONCE=8 COMMITS=15 FORKS=300 FORK_WRITES=50 PERF_BRANCH=master IDLE=60"
    exit 0 ;;
  churn|forks|_session|_fork_push) ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/bench-lib.sh"

session() {
  local name=$1 url=$2 d=$W/$1 c s
  git init -q -b main "$d" && cd "$d" || return
  for c in $(seq 1 "$COMMITS"); do
    head -c $((RANDOM % 4000 + 500)) /dev/urandom | base64 > "file$((c % 6)).txt"
    git add -A && git commit -qm "step $c"
    s=$(now)
    if git push -q "$url" HEAD:main 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/push"; else echo "$name push $c" >> "$OUT/failed.txt"; fi
    if [ $((c % 5)) = 0 ]; then
      s=$(now)
      if git clone -q "$url" "$d.c" 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/clone"; else echo "$name clone $c" >> "$OUT/failed.txt"; fi
      rm -rf "$d.c"
    fi
  done
  rm -rf "$d"
}

fork_push() {
  local s; s=$(now)
  if git -C "$W/base" push -q "$2" HEAD:main 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/fpush"; else echo "$1 fork-push" >> "$OUT/failed.txt"; fi
}

case $1 in
  _session) session "$2" "$3"; exit ;;
  _fork_push) fork_push "$2" "$3"; exit ;;
esac

MODE=$1
OUT=${SESS_OUT:-/tmp/grove-$MODE-$(date +%Y%m%d-%H%M%S)}
N=${SESSIONS:-400}; K=${AT_ONCE:-8}; COMMITS=${COMMITS:-15}; FORKS=${FORKS:-300}; FORK_WRITES=${FORK_WRITES:-50}; IDLE=${IDLE:-60}
SRC=${PERF_REPO:-}; BRANCH=${PERF_BRANCH:-master}
if [ "$MODE" = forks ] && ! git -C "${SRC:-/nonexistent}" rev-parse -q --verify "$BRANCH^{commit}" >/dev/null 2>&1; then
  echo "$USAGE: PERF_REPO must be a repository with branch $BRANCH (PERF_BRANCH); scripts/bench.sh fetches one" >&2
  exit 2
fi
find_cli || exit 1
mkdir -p "$OUT"
W=$(mktemp -d /tmp/grove-sess.XXXX)
NS=$MODE-r$RANDOM
export CLI C P W OUT COMMITS
trap 'cd / && rm -rf "$W"' EXIT

pcts() { sort -n "$1" | awk '{ v[NR] = $1 } END { if (!NR) { print "none"; exit } printf "n %d, p50 %d, p95 %d, p99 %d, max %d ms", NR, v[int((NR - 1) * .5) + 1], v[int((NR - 1) * .95) + 1], v[int((NR - 1) * .99) + 1], v[NR] }'; }
note() { echo "$*" | tee -a "$OUT/report.txt"; }
row() { printf '| %s | %s |\n' "$1" "$2" >> "$OUT/table.md"; }
created() { awk '$2 != "-" { print $1, $2 }' "$1"; }
failures() { awk '$2 == "-" { print $3 }' "$1" | sort | uniq -c | head -3 | tr '\n' ' ' | grep . || echo none; }
remove() { many delete "$1" "$2" 0 "$3" "$K" | awk '$2 == "-"' | wc -l | tr -d ' '; }

{ echo "date: $(date -u +%FT%TZ)"; echo "grove's machine: $(machine)"; echo "client: $(uname -sm), $(git --version)"; } > "$OUT/notes.txt"
printf '| %s | %s |\n|---|---|\n' "$MODE" "measured" > "$OUT/table.md"
note "start: $(state)"

if [ "$MODE" = churn ]; then
  note "== session churn: $N sessions, $K at once; each: $COMMITS commits pushed one by one, a fresh clone after every 5th"
  many create "$NS" r 0 "$N" "$K" | grep '^r[0-9]' > "$OUT/repos.txt"
  note "  created $(created "$OUT/repos.txt" | wc -l | tr -d ' ') repositories; failed: $(failures "$OUT/repos.txt")"
  d0=$(data_kib); c0=$(cpu_ms "$C"); : > "$W/push"; : > "$W/clone"
  sampler_start "$C" "$W/mem"
  t=$(now)
  created "$OUT/repos.txt" | while read -r name token; do echo "$name $(repo_url "$NS" "$name" "$token")"; done |
    xargs -P "$K" -L 1 "$HERE/sessions.sh" _session
  t=$(ms_since "$t"); peak=$(sampler_stop "$C" "$W/mem")
  ops=$(( $(wc -l < "$W/push") + $(wc -l < "$W/clone") ))
  failed=$(cat "$OUT/failed.txt" 2>/dev/null | wc -l | tr -d ' ')
  grew=$(( $(data_kib) - d0 ))
  note "  wall $t ms = $(( N * 60000 / t )) sessions a minute, $(( ops * 1000 / t )) git operations a second; server cpu $(( ($(cpu_ms "$C") - c0) / 1000 )) s; failed $failed"
  note "  push: $(pcts "$W/push")"
  note "  clone: $(pcts "$W/clone")"
  note "  peak container memory $peak MiB; data dir grew $((grew / 1024)) MiB = $((grew / N)) KiB a session"
  row "sessions, $K at once" "$N, $COMMITS pushes and $((COMMITS / 5)) clones each, in $t ms"
  row "a session's small push, p50 / p99" "$(pct "$W/push" 50) / $(pct "$W/push" 99) ms"
  row "a session's clone, p50 / p99" "$(pct "$W/clone" 50) / $(pct "$W/clone" 99) ms"
  row "failed operations" "$failed"
  row "peak container memory" "$peak MiB"
  row "disk a session" "$((grew / N)) KiB"
  note "  right after: $(state)"; sleep "$IDLE"; note "  after $IDLE s idle: $(state)"
  r=$(created "$OUT/repos.txt" | sed -n 7p)
  s=$(now)
  if git clone -q "$(repo_url "$NS" "${r% *}" "${r#* }")" "$W/idle" 2>> "$OUT/client.log"; then
    ms=$(ms_since "$s"); note "  clone of a session idle for $IDLE s: $ms ms"; row "clone of a session idle for $IDLE s" "$ms ms"
  fi
  note "  deleted the repositories: $(remove "$NS" r "$N") failed"
else
  note "== fork fan-out: $BRANCH of $SRC pushed once, forked $FORKS times $K at once, one commit pushed to $FORK_WRITES of the forks"
  base=$(many create "$NS" r 0 1 1 | awk '/^r0 / && $2 != "-" { print $2 }')
  [ -n "$base" ] || { note "creating the baseline failed"; exit 1; }
  bu=$(repo_url "$NS" r0 "$base")
  s=$(now)
  git -C "$SRC" push -q "$bu" "$BRANCH:refs/heads/main" 2>> "$OUT/client.log" || { note "the baseline push failed"; exit 1; }
  ms=$(ms_since "$s"); note "  baseline push: $ms ms"; row "baseline push ($(git -C "$SRC" rev-list --count "$BRANCH") commits)" "$ms ms"
  sleep 5; d0=$(data_kib); note "  before forks: $(state)"
  t=$(now); many fork "$NS" f 0 "$FORKS" "$K" r0 | grep '^f[0-9]' > "$OUT/forks.txt"; t=$(ms_since "$t")
  awk '$2 != "-" { print $3 }' "$OUT/forks.txt" > "$W/fk"; awk '$2 != "-" && $4 != "-" { print $4 }' "$OUT/forks.txt" > "$W/fks"
  ok=$(wc -l < "$W/fk" | tr -d ' ')
  note "  $ok of $FORKS forks in $t ms, $K at once = $(( ok * 1000 / t )) a second; failed: $(failures "$OUT/forks.txt")"
  note "  fork, whole call: $(pcts "$W/fk")"; note "  fork, server's own time: $(pcts "$W/fks")"
  sleep 5; grew=$(( $(data_kib) - d0 ))
  note "  data dir grew $((grew / 1024)) MiB for the forks = $((grew / FORKS)) KiB a fork"
  row "forks, $K at once, with the client's start" "$ok of $FORKS in $t ms = $(( ok * 1000 / t )) a second"
  row "fork, whole call: p50 / max" "$(pct "$W/fk" 50) / $(pct "$W/fk" 100) ms"
  row "fork, server's own time: p50" "$(pct "$W/fks" 50) ms"
  row "disk a fork" "$((grew / FORKS)) KiB"
  note "  after forks: $(state)"
  git clone -q "$bu" "$W/base" 2>> "$OUT/client.log" && (cd "$W/base" && echo change > agent.txt && git add agent.txt && git commit -qm agent)
  : > "$W/fpush"
  created "$OUT/forks.txt" | head -n "$FORK_WRITES" | while read -r name token; do echo "$name $(repo_url "$NS" "$name" "$token")"; done |
    xargs -P 4 -L 1 "$HERE/sessions.sh" _fork_push
  note "  first push to a fork (4 at once): $(pcts "$W/fpush")"
  row "first push to a fork, 4 at once: p50 / p99" "$(pct "$W/fpush" 50) / $(pct "$W/fpush" 99) ms"
  r=$(created "$OUT/forks.txt" | sed -n 3p)
  s=$(now)
  if git clone -q "$(repo_url "$NS" "${r% *}" "${r#* }")" "$W/fc" 2>> "$OUT/client.log"; then
    ms=$(ms_since "$s"); note "  clone of a fork: $ms ms, $(git -C "$W/fc" rev-list --count HEAD) commits"; row "clone of a fork" "$ms ms"
  fi
  note "  deleted the forks and the baseline: $(remove "$NS" f "$FORKS") and $(remove "$NS" r 1) failed"
fi
note "end: $(state); failed in all: $(cat "$OUT/failed.txt" 2>/dev/null | wc -l | tr -d ' ')"
echo "results: $OUT"
