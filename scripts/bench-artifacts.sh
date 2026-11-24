#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: CF_ACCOUNT=<account id> CF_TOKEN_FILE=<file> PERF_REPO=<repository> scripts/bench-artifacts.sh [--plan]"
help() {
  echo "COSTS MONEY: every operation runs on Cloudflare Artifacts, billed to your own Cloudflare account; at most MAX_OPS are made"
  echo "$USAGE"
  echo "the operations of scripts/perf.sh's grove part, against Cloudflare Artifacts: whole push, ls-remote, clone, small push and fetch, fork, clones at once"
  echo "SLICES=n pushes PERF_BRANCH's first-parent history in n pushes instead (a repository over one push's limit), then clones and forks it"
  echo "an operation is one API call, one git command against Artifacts (each makes two or more HTTP requests), or one network probe;"
  echo "the count is planned by a dry pass through the same steps before the first request, each repository's delete is reserved when it is made,"
  echo "and the run stops before an operation would pass MAX_OPS; --plan prints the count and makes no request"
  echo "the API token is read from CF_TOKEN_FILE and reaches curl only in a header file of mode 600; repository tokens reach git only in its environment"
  echo "env: CF_ACCOUNT CF_TOKEN_FILE CF_NAMESPACE=grove-bench PERF_REPO PERF_BRANCH=master PERF_OUT (must be new) MAX_OPS=300 SLICES"
  echo "     RUNS=5 BIG_RUNS=5 CONC=10 CONC_RUNS=3 OP_TIMEOUT=900"
}
PLAN_ONLY=0
case "${1:-}" in
  -h|--help) help; exit 0 ;;
  --plan) PLAN_ONLY=1 ;;
  "") ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd) || exit 1
. "$HERE/bench-lib.sh"
SRC=${PERF_REPO:-}; BRANCH=${PERF_BRANCH:-master}
RUNS=${RUNS:-5}; BIG_RUNS=${BIG_RUNS:-5}; CONC=${CONC:-10}; CONC_RUNS=${CONC_RUNS:-3}; MAX_OPS=${MAX_OPS:-300}; SLICES=${SLICES:-}
NS=${CF_NAMESPACE:-grove-bench}
OUT=${PERF_OUT:-/tmp/artifacts-$(date +%Y%m%d-%H%M%S)-$$}
if [ "$PLAN_ONLY" = 0 ] && { [ -z "${CF_ACCOUNT:-}" ] || [ ! -r "${CF_TOKEN_FILE:-/nonexistent}" ]; }; then echo "$USAGE: set CF_ACCOUNT, and CF_TOKEN_FILE to a readable file" >&2; exit 2; fi
if ! git -C "${SRC:-/nonexistent}" rev-parse -q --verify "$BRANCH^{commit}" >/dev/null 2>&1; then echo "$USAGE: PERF_REPO must be a repository with branch $BRANCH (PERF_BRANCH)" >&2; exit 2; fi
positive RUNS BIG_RUNS CONC CONC_RUNS OP_TIMEOUT || exit 2
whole MAX_OPS || exit 2
[ -z "$SLICES" ] || positive SLICES || exit 2
API=https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT:-}/artifacts/namespaces

DRY=1; OPS=0; LIVE=; URL=; W=
CHECK=()
rec() {
  [ "$DRY" = 0 ] || return 0
  case $4 in ''|*[!0-9]*) echo "missing: $1 $2, run $3 (got '$4')" >> "$OUT/status.txt"; return ;; esac
  printf '%s\t%s\t%s\t%s\t%s\n' "$@" >> "$OUT/runs.tsv"; printf '   %-9s %-28s run %-2s %s %s\n' "$@"
  case $2 in *failed) echo "failed: $2, run $3" >> "$OUT/status.txt" ;; esac
}
failure() { if [ "$DRY" = 1 ]; then echo "$*" >&2; else echo "failed: $*" >> "$OUT/status.txt"; fi; }
hidden() { sed -e 's/"token": *"[^"]*"/"token":"-"/g' -e 's/"plaintext": *"[^"]*"/"plaintext":"-"/g'; }
cf() {
  local m=$1 p=$2 code; shift 2
  if [ "$DRY" = 1 ]; then echo '{"success":true,"remote":"https://dry.invalid/r.git","plaintext":"dry"}'; return 0; fi
  : > "$W/body"
  code=$(curl -sS --max-time 120 -o "$W/body" -w '%{http_code}' -X "$m" -H @"$W/auth" -H 'Content-Type: application/json' "$API$p" "$@" 2>> "$W/curl.err") || code=000
  cat "$W/body"
  case $code in 2??) ;; *) return 1 ;; esac
  grep -q '"success": *true' "$W/body"
}
op() {
  OPS=$((OPS + $1))
  [ "$DRY" = 1 ] || [ "$OPS" -le "$MAX_OPS" ] || { echo "stopped: $OPS operations would pass MAX_OPS=$MAX_OPS" >&2; exit 3; }
}
as_repo_token() { export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Bearer $1"; }
forget() { local r kept=; for r in $LIVE; do [ "$r" = "$1" ] || kept="$kept $r"; done; LIVE=$kept; }
LEFT=
cleanup() {
  local status=$? r p c
  trap '' INT TERM
  trap - EXIT
  for p in $(jobs -p); do
    for c in $(frozen_tree "$p"); do kill "$c" 2>/dev/null; kill -CONT "$c" 2>/dev/null; done
  done
  wait 2>/dev/null
  for r in $LIVE; do rmrepo "$r"; done
  if [ -n "$LEFT" ]; then
    { echo "could not delete $(echo "$LEFT" | wc -w | tr -d ' ') repositories on Cloudflare Artifacts; they cost money until deleted:"
      for r in $LEFT; do echo "  curl -X DELETE -H \"Authorization: Bearer \$(cat $CF_TOKEN_FILE)\" $API/$NS/repos/$r"; done; } | tee -a "$OUT/notes.txt" >&2
    [ "$status" != 0 ] || status=1
  fi
  [ "$DRY" = 1 ] || echo "operations counted, the deletes reserved for every repository made included: $OPS" | tee -a "$OUT/notes.txt"
  if [ -n "$W" ] && ! { cd / && rm -rf "$W"; }; then echo "could not remove $W, which holds the API token's header: remove it" >&2; status=1; fi
  exit "$status"
}

mk() {
  local out token ok
  op 3
  out=$(cf POST "/$NS/repos" --data "{\"name\":\"$1\"}"); ok=$?
  URL=$(echo "$out" | field remote)
  [ -z "$URL" ] || LIVE="$LIVE $1"
  [ "$ok" = 0 ] && [ -n "$URL" ] || { echo "create $1 failed: $(echo "$out" | hidden)" >&2; return 1; }
  out=$(cf POST "/$NS/tokens" --data "{\"repo\":\"$1\",\"scope\":\"write\",\"ttl\":7200}"); ok=$?
  token=$(echo "$out" | field plaintext)
  [ "$ok" = 0 ] && [ -n "$token" ] || { echo "no token for $1: $(echo "$out" | hidden)" >&2; return 1; }
  as_repo_token "$token"
}
rmrepo() {
  forget "$1"
  [ "$DRY" = 0 ] || return 0
  cf DELETE "/$NS/repos/$1" > "$W/deleted" && return 0
  LEFT="$LEFT $1"
  echo "failed: delete of $1: $(hidden < "$W/deleted" | head -c 300)" >> "$OUT/status.txt"
}
git_op() { op 1; [ "$DRY" = 1 ] || limited "$@" >> "$OUT/client.log" 2>&1; }
timed() {
  local m=$1 i=$2 t rc; shift 2
  t=$(now)
  git_op "$@"; rc=$?
  t=$(ms_since "$t")
  if [ $rc -ne 0 ]; then CHECK=(); rec artifacts "$m failed" "$i" "$rc" exit; return $rc; fi
  if [ "$DRY" = 0 ] && [ ${#CHECK[@]} -gt 0 ] && ! "${CHECK[@]}"; then CHECK=(); rec artifacts "$m, which did not do its work, failed" "$i" 1 exit; return 1; fi
  CHECK=()
  rec artifacts "$m" "$i" "$t" ms
}
network() {
  local host i
  host=${URL#https://}; host=${host%%/*}
  op 5
  [ "$DRY" = 0 ] || return 0
  local times
  for ((i = 1; i <= 5; i++)); do
    if times=$(curl -s -o /dev/null -w '%{time_connect} %{time_appconnect} %{time_starttransfer}\n' "https://$host/") && [[ $times =~ ^[0-9.]+\ [0-9.]+\ [0-9.]+$ ]]; then
      printf '%s\n' "$times" | awk -v i="$i" '{ printf "network\ttcp connect\t%s\t%d\tms\nnetwork\ttls ready\t%s\t%d\tms\nnetwork\tfirst byte\t%s\t%d\tms\n", i, $1 * 1000, i, $2 * 1000, i, $3 * 1000 }' >> "$OUT/runs.tsv"
    else
      echo "failed: network probe $i" >> "$OUT/status.txt"
    fi
  done
}
clones() {
  local i
  for ((i = 1; i <= RUNS; i++)); do
    timed "clone, awake" "$i" git clone -q "$URL" "$W/c"
    [ "$DRY" = 1 ] || [ "$i" != 1 ] || [ ! -d "$W/c" ] || echo "clone: $(git -C "$W/c" count-objects -v | tr '\n' ' ')" >> "$OUT/notes.txt"
    [ "$DRY" = 1 ] || rm -rf "$W/c"
  done
}
forks() {
  local i t f out ok ms
  for ((i = 1; i <= RUNS; i++)); do
    f=fork-$i-$RANDOM
    op 2; t=$(now); out=$(cf POST "/$NS/repos/$1/fork" --data "{\"name\":\"$f\"}"); ok=$?
    ms=$(ms_since "$t")
    if echo "$out" | grep -q '"remote"'; then LIVE="$LIVE $f"; fi
    if [ "$ok" = 0 ] && echo "$out" | grep -q '"remote"'; then rec artifacts "fork (api call, wall)" "$i" "$ms" ms
    else rec artifacts "fork failed" "$i" 1 exit; echo "$out" | hidden >> "$OUT/client.log"; fi
    case " $LIVE " in *" $f "*) rmrepo "$f" ;; esac
  done
}
at_once() {
  local i k t pids failed
  for ((i = 1; i <= $1; i++)); do
    op "$CONC"
    [ "$DRY" = 0 ] || continue
    pids=(); failed=0; t=$(now)
    for ((k = 1; k <= CONC; k++)); do limited git clone -q "$URL" "$W/cc$k" >> "$OUT/client.log" 2>&1 & pids+=($!); done
    for k in "${pids[@]}"; do wait "$k" || failed=$((failed + 1)); done
    t=$(ms_since "$t")
    if [ $failed = 0 ]; then rec artifacts "$CONC clones at once: total" "$i" "$t" ms
    else rec artifacts "$CONC clones at once: some clones failed" "$i" $failed clones; fi
    rm -rf "$W"/cc*
  done
}

measure() {
  local i name new main='' mainurl='' maintoken=''
  for ((i = 1; i <= BIG_RUNS; i++)); do
    name=express-$i-$RANDOM
    mk "$name" || { rec artifacts "create failed" "$i" 1 exit; continue; }
    [ "$i" = 1 ] && network
    timed "push, whole repository" "$i" git -C "$SRC" push -q "$URL" "$BRANCH:refs/heads/main" || { rmrepo "$name"; continue; }
    if [ -z "$main" ]; then main=$name; mainurl=$URL; maintoken=$GIT_CONFIG_VALUE_0; else rmrepo "$name"; fi
  done
  [ -n "$main" ] || { failure "no repository was pushed"; return 1; }
  URL=$mainurl; export GIT_CONFIG_VALUE_0=$maintoken
  for ((i = 1; i <= RUNS; i++)); do timed "ls-remote" "$i" git ls-remote "$URL"; done
  clones
  if git_op git clone -q "$URL" "$W/work" && git_op git clone -q "$URL" "$W/fetcher"; then
    for ((i = 1; i <= RUNS; i++)); do
      new=dry
      if [ "$DRY" = 1 ] || new=$(small_commit "$W/work" "$i"); then
        CHECK=(tracks "$W/work" "$new"); timed "push, one small commit" "$i" git -C "$W/work" push -q origin HEAD:main
        CHECK=(tracks "$W/fetcher" "$new"); timed "fetch, one new commit" "$i" git -C "$W/fetcher" fetch -q origin
      else
        rec artifacts "commit for a small push failed" "$i" 1 exit
      fi
    done
  else
    rec artifacts "clone for the small pushes failed" 1 1 exit
  fi
  [ "$DRY" = 1 ] || rm -rf "$W/work" "$W/fetcher"
  forks "$main"
  at_once "$CONC_RUNS"
  rmrepo "$main"
}

sliced() {
  local name=sliced-$RANDOM n k c d t0 total=0
  mk "$name" || { rec artifacts "create failed" 1 1 exit; return 1; }
  git -C "$SRC" rev-list --first-parent --reverse "$BRANCH" > "$1" || { failure "reading $BRANCH's history"; rmrepo "$name"; return 1; }
  n=$(count_lines "$1") || { failure "counting $BRANCH's history"; rmrepo "$name"; return 1; }
  [ "$n" -ge "$SLICES" ] || { failure "$BRANCH has $n first-parent commits, fewer than SLICES=$SLICES"; rmrepo "$name"; return 1; }
  for ((k = 1; k <= SLICES; k++)); do
    c=$(sed -n "$((n * k / SLICES))p" "$1")
    [[ $c =~ ^[0-9a-f]{40}$ ]] || { failure "slice $k of $BRANCH's history"; rmrepo "$name"; return 1; }
    t0=$(now)
    timed "push, slice of history" "$k" git -C "$SRC" push -q "$URL" "$c:refs/heads/main" || { rmrepo "$name"; return 1; }
    d=$(ms_since "$t0") || { failure "the clock, slice $k"; rmrepo "$name"; return 1; }
    total=$((total + d))
  done
  rec artifacts "push, whole history in $SLICES slices" 1 "$total" ms
  clones
  forks "$name"
  at_once 1
  rmrepo "$name"
}
steps() { if [ -n "$SLICES" ]; then sliced "$1"; else measure; fi; }

plan_file=$(mktemp "${TMPDIR:-/tmp}/artifacts-plan.XXXXXX") || { echo "could not make a file for the plan" >&2; exit 1; }
plan_errors=$(mktemp "${TMPDIR:-/tmp}/artifacts-plan.XXXXXX") || { echo "could not make a file for the plan" >&2; rm -f "$plan_file"; exit 1; }
planned=$( steps "$plan_file" 2> "$plan_errors" >/dev/null && echo "$OPS" )
why=$(head -1 "$plan_errors")
rm -f "$plan_file" "$plan_errors"
num "$planned" >/dev/null || { echo "could not plan the operations: ${why:-the dry pass failed}" >&2; exit 1; }
echo "operations planned: $planned (MAX_OPS=$MAX_OPS)"
[ "$PLAN_ONLY" = 0 ] || exit 0
[ "$planned" -le "$MAX_OPS" ] || { echo "stopped before starting: $planned operations planned, over MAX_OPS=$MAX_OPS" >&2; exit 3; }

fresh_dir "$OUT" || exit 2
umask 077
W=$(mktemp -d "${TMPDIR:-/tmp}/artifacts-bench.XXXXXX") || { echo "could not make a work directory" >&2; exit 1; }
trap cleanup EXIT
trap 'trap "" INT TERM; exit 130' INT
trap 'trap "" INT TERM; exit 143' TERM
api_token=$(tr -d '\r\n' < "$CF_TOKEN_FILE") && [ -n "$api_token" ] || { echo "$CF_TOKEN_FILE holds no token" >&2; exit 2; }
printf 'Authorization: Bearer %s\n' "$api_token" > "$W/auth" || { echo "could not write the API token's header" >&2; exit 1; }
unset api_token
DRY=0; OPS=0
: > "$OUT/status.txt"
{ echo "date: $(date -u +%FT%TZ)"; echo "client: $(uname -sm), $(git --version)"
  echo "repository: $SRC ($BRANCH at $(git -C "$SRC" rev-parse --short "$BRANCH"), $(git -C "$SRC" rev-list --objects "$BRANCH" | wc -l | tr -d ' ') objects reachable)"
  echo "runs: RUNS=$RUNS BIG_RUNS=$BIG_RUNS CONC=$CONC CONC_RUNS=$CONC_RUNS SLICES=${SLICES:-none} MAX_OPS=$MAX_OPS; $planned operations planned"; } | tee "$OUT/notes.txt"
steps "$W/first-parents"
sort -t$'\t' -k1,1 -k2,2 -k4,4g "$OUT/runs.tsv" | awk -F'\t' '
  function flush() { if (key != "") printf "| %s | %s | %s %s |\n", key, n, (n % 2 ? v[(n + 1) / 2] : (v[n / 2] + v[n / 2 + 1]) / 2), u; n = 0 }
  BEGIN { print "| metric | runs | median |"; print "|---|---|---|" }
  { k = $1 ": " $2; if (k != key) { flush(); key = k }; v[++n] = $4; u = $5 }
  END { flush() }' | tee "$OUT/table.md" || echo "failed: writing $OUT/table.md" >> "$OUT/status.txt"
echo "results: $OUT"
[ ! -s "$OUT/status.txt" ] || { cat "$OUT/status.txt" >&2; exit 1; }
