#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: CF_ACCOUNT=<account id> CF_TOKEN_FILE=<file> PERF_REPO=<bare repository> scripts/bench-artifacts.sh"
help() {
  echo "COSTS MONEY: every operation runs on Cloudflare Artifacts, billed to your own Cloudflare account; at most MAX_OPS are made"
  echo "$USAGE"
  echo "the operations of scripts/perf.sh's grove part, against Cloudflare Artifacts: whole push, ls-remote, clone, small push and fetch, fork, clones at once"
  echo "SLICES=n pushes PERF_BRANCH's first-parent history in n pushes instead (a repository over one push's limit), then clones and forks it"
  echo "the API token is read from CF_TOKEN_FILE, sent only in Authorization headers, and never printed or written to the results"
  echo "env: CF_ACCOUNT CF_TOKEN_FILE CF_NAMESPACE=grove-bench PERF_REPO PERF_BRANCH=master PERF_OUT MAX_OPS=300 SLICES"
  echo "     RUNS=5 BIG_RUNS=5 CONC=10 CONC_RUNS=3 OP_TIMEOUT=900"
}
case "${1:-}" in
  -h|--help) help; exit 0 ;;
  "") ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/bench-lib.sh"
SRC=${PERF_REPO:-}; BRANCH=${PERF_BRANCH:-master}
RUNS=${RUNS:-5}; BIG_RUNS=${BIG_RUNS:-5}; CONC=${CONC:-10}; CONC_RUNS=${CONC_RUNS:-3}; MAX_OPS=${MAX_OPS:-300}; SLICES=${SLICES:-}
NS=${CF_NAMESPACE:-grove-bench}
OUT=${PERF_OUT:-/tmp/artifacts-$(date +%Y%m%d-%H%M%S)}
if [ -z "${CF_ACCOUNT:-}" ] || [ ! -r "${CF_TOKEN_FILE:-/nonexistent}" ]; then echo "$USAGE: set CF_ACCOUNT, and CF_TOKEN_FILE to a readable file" >&2; exit 2; fi
if ! git -C "${SRC:-/nonexistent}" rev-parse -q --verify "$BRANCH^{commit}" >/dev/null 2>&1; then echo "$USAGE: PERF_REPO must be a repository with branch $BRANCH (PERF_BRANCH)" >&2; exit 2; fi
case "$MAX_OPS$SLICES" in *[!0-9]*) echo "$USAGE: MAX_OPS and SLICES are whole numbers" >&2; exit 2 ;; esac
API=https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT/artifacts/namespaces

mkdir -p "$OUT"
umask 077
W=$(mktemp -d /tmp/artifacts-bench.XXXX)
printf 'Authorization: Bearer %s\n' "$(tr -d '\r\n' < "$CF_TOKEN_FILE")" > "$W/auth"
OPS=0; LIVE=

rec() { printf '%s\t%s\t%s\t%s\t%s\n' "$@" >> "$OUT/runs.tsv"; printf '   %-9s %-28s run %-2s %s %s\n' "$@"; }
hidden() { sed -e 's/"token": *"[^"]*"/"token":"-"/g' -e 's/"plaintext": *"[^"]*"/"plaintext":"-"/g'; }
cf() { local m=$1 p=$2; shift 2; curl -sS --max-time 120 -X "$m" -H @"$W/auth" -H 'Content-Type: application/json' "$API$p" "$@"; }
op() {
  OPS=$((OPS + ${1:-1}))
  [ "$OPS" -le "$MAX_OPS" ] || { echo "stopped: $OPS operations would pass MAX_OPS=$MAX_OPS" >&2; exit 3; }
}
as_repo() { export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Bearer $1"; }
forget() { LIVE=$(echo "$LIVE" | tr ' ' '\n' | grep -vx "$1" | tr '\n' ' '); }
cleanup() {
  local r
  for r in $LIVE; do cf DELETE "/$NS/repos/$r" >/dev/null 2>&1; OPS=$((OPS + 1)); done
  echo "operations counted: $OPS" | tee -a "$OUT/notes.txt"
  cd / && rm -rf "$W"
}
trap cleanup EXIT

mk() {
  local out token
  op 2
  out=$(cf POST "/$NS/repos" --data "{\"name\":\"$1\"}")
  URL=$(echo "$out" | field remote)
  [ -n "$URL" ] || { echo "create $1 failed: $(echo "$out" | hidden)" >&2; return 1; }
  LIVE="$LIVE $1"
  token=$(cf POST "/$NS/tokens" --data "{\"repo\":\"$1\",\"scope\":\"write\",\"ttl\":7200}" | field plaintext)
  [ -n "$token" ] || { echo "no token for $1" >&2; return 1; }
  as_repo "$token"
}
rmrepo() { op; cf DELETE "/$NS/repos/$1" >/dev/null; forget "$1"; }
timed() {
  local m=$1 i=$2 t rc; shift 2
  op; t=$(now)
  limited "$@" >> "$OUT/client.log" 2>&1; rc=$?
  if [ $rc -ne 0 ]; then rec artifacts "$m failed" "$i" "$rc" exit; return $rc; fi
  rec artifacts "$m" "$i" "$(ms_since "$t")" ms
}
network() {
  local host i
  host=${URL#https://}; host=${host%%/*}
  for i in $(seq 1 5); do
    curl -s -o /dev/null -w '%{time_connect} %{time_appconnect} %{time_starttransfer}\n' "https://$host/" |
      awk -v i="$i" '{ printf "network\ttcp connect\t%s\t%d\tms\nnetwork\ttls ready\t%s\t%d\tms\nnetwork\tfirst byte\t%s\t%d\tms\n", i, $1 * 1000, i, $2 * 1000, i, $3 * 1000 }' >> "$OUT/runs.tsv"
  done
}
clones() {
  local i
  for i in $(seq 1 "$RUNS"); do
    timed "clone, awake" "$i" git clone -q "$URL" "$W/c"
    [ "$i" = 1 ] && [ -d "$W/c" ] && echo "clone: $(git -C "$W/c" count-objects -v | tr '\n' ' ')" >> "$OUT/notes.txt"
    rm -rf "$W/c"
  done
}
forks() {
  local i t f out
  for i in $(seq 1 "$RUNS"); do
    f=fork-$i-$RANDOM
    op; t=$(now); out=$(cf POST "/$NS/repos/$1/fork" --data "{\"name\":\"$f\"}")
    if echo "$out" | grep -q '"remote"'; then rec artifacts "fork (api call, wall)" "$i" "$(ms_since "$t")" ms; LIVE="$LIVE $f"; rmrepo "$f"
    else rec artifacts "fork failed" "$i" 1 exit; echo "$out" | hidden >> "$OUT/client.log"; fi
  done
}
at_once() {
  local i k t pids failed
  for i in $(seq 1 "$1"); do
    pids=(); failed=0; op "$CONC"; t=$(now)
    for k in $(seq 1 "$CONC"); do limited git clone -q "$URL" "$W/cc$k" >> "$OUT/client.log" 2>&1 & pids+=($!); done
    for k in "${pids[@]}"; do wait "$k" || failed=$((failed + 1)); done
    rec artifacts "$CONC clones at once: total" "$i" "$(ms_since "$t")" ms
    [ $failed = 0 ] || rec artifacts "$CONC clones at once: failed" "$i" $failed clones
    rm -rf "$W"/cc*
  done
}

measure() {
  local i name main='' mainurl='' maintoken=
  for i in $(seq 1 "$BIG_RUNS"); do
    name=express-$i-$RANDOM
    mk "$name" || { rec artifacts "create failed" "$i" 1 exit; continue; }
    [ "$i" = 1 ] && network
    timed "push, whole repository" "$i" git -C "$SRC" push -q "$URL" "$BRANCH:refs/heads/main" || { rmrepo "$name"; continue; }
    if [ -z "$main" ]; then main=$name; mainurl=$URL; maintoken=$GIT_CONFIG_VALUE_0; else rmrepo "$name"; fi
  done
  [ -n "$main" ] || { echo "no repository was pushed"; return 1; }
  URL=$mainurl; export GIT_CONFIG_VALUE_0=$maintoken
  for i in $(seq 1 "$RUNS"); do timed "ls-remote" "$i" git ls-remote "$URL"; done
  clones
  op 2; git clone -q "$URL" "$W/work" && git clone -q "$URL" "$W/fetcher"
  for i in $(seq 1 "$RUNS"); do
    (cd "$W/work" && echo "perf $i $(now)" >> perf.txt && git add perf.txt && git commit -qm "perf $i")
    timed "push, one small commit" "$i" git -C "$W/work" push -q origin HEAD:main
    timed "fetch, one new commit" "$i" git -C "$W/fetcher" fetch -q origin
  done
  rm -rf "$W/work" "$W/fetcher"
  forks "$main"
  at_once "$CONC_RUNS"
  rmrepo "$main"
}

sliced() {
  local name=sliced-$RANDOM n k c t0 total=0
  mk "$name" || return 1
  git -C "$SRC" rev-list --first-parent --reverse "$BRANCH" > "$W/fp"; n=$(wc -l < "$W/fp")
  for k in $(seq 1 "$SLICES"); do
    c=$(sed -n "$((n * k / SLICES))p" "$W/fp")
    t0=$(now)
    timed "push, slice of history" "$k" git -C "$SRC" push -q "$URL" "$c:refs/heads/main" || return 1
    total=$((total + $(ms_since "$t0")))
  done
  rec artifacts "push, whole history in $SLICES slices" 1 "$total" ms
  clones
  forks "$name"
  at_once 1
  rmrepo "$name"
}

if [ -n "$SLICES" ]; then planned=$((2 + SLICES + 2 * RUNS + CONC + 1)); else planned=$((3 * BIG_RUNS + 4 * RUNS + 2 + 2 * RUNS + CONC_RUNS * CONC + 1)); fi
{ echo "date: $(date -u +%FT%TZ)"; echo "client: $(uname -sm), $(git --version)"
  echo "repository: $SRC ($BRANCH at $(git -C "$SRC" rev-parse --short "$BRANCH"))"
  echo "runs: RUNS=$RUNS BIG_RUNS=$BIG_RUNS CONC=$CONC CONC_RUNS=$CONC_RUNS SLICES=${SLICES:-none} MAX_OPS=$MAX_OPS; about $planned operations planned"; } | tee "$OUT/notes.txt"
[ "$planned" -le "$MAX_OPS" ] || { echo "stopped before starting: about $planned operations planned, over MAX_OPS=$MAX_OPS" >&2; exit 3; }
if [ -n "$SLICES" ]; then sliced; else measure; fi
sort -t$'\t' -k1,1 -k2,2 -k4,4g "$OUT/runs.tsv" | awk -F'\t' '
  function flush() { if (key != "") printf "| %s | %s | %s %s |\n", key, n, (n % 2 ? v[(n + 1) / 2] : (v[n / 2] + v[n / 2 + 1]) / 2), u; n = 0 }
  BEGIN { print "| metric | runs | median |"; print "|---|---|---|" }
  { k = $1 ": " $2; if (k != key) { flush(); key = k }; v[++n] = $4; u = $5 }
  END { flush() }' | tee "$OUT/table.md"
echo "results: $OUT"
