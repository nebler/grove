#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: scripts/bench.sh [--plan] [git] [sessions] [forks] [cloudflare] | clean"
PARTS_ALL="git sessions forks cloudflare"
TUNABLES="GROVE_CONTAINER GROVE_PORT CONTAINER_CLI BENCH_OUT BENCH_SOURCES BENCH_SMOKE EXPRESS_URL EXPRESS_BRANCH WORKERD_URL WORKERD_BRANCH
  RUNS BIG_RUNS SLEEP_RUNS CONC CONC_RUNS IDLE CF_RUNS CF_BIG_RUNS CF_SLEEP_RUNS CF_CONC CF_CONC_RUNS SESSIONS AT_ONCE COMMITS FORKS FORK_WRITES OP_TIMEOUT"
help() {
  echo "$USAGE"
  echo "runs the named parts (all four when none is named) against the grove in GROVE_CONTAINER and writes one results directory with summary.md"
  echo "  git         express pushed, cloned, fetched and forked on grove and on plain git over HTTP (scripts/perf.sh)"
  echo "  sessions    session churn: many small repositories, each pushed to commit by commit, cloned now and then (scripts/sessions.sh churn)"
  echo "  forks       fork fan-out from one express baseline, the first push to a fork, a clone of a fork (scripts/sessions.sh forks)"
  echo "  cloudflare  workerd pushed, cloned awake and asleep, with peak memory, beside Cloudflare's published figures (scripts/perf.sh);"
  echo "              grove must have been started with the test limits docs/benchmarks.md gives"
  echo "  --plan      print what would be created, needed and how long it takes, check, and stop"
  echo "  clean       remove the plain git container and image"
  echo "env: GROVE_CONTAINER=grove-qs GROVE_PORT=8787 BENCH_OUT=~/grove-bench-<date> BENCH_SOURCES (kept between runs; unset: fetched to a temporary directory)"
  echo "     BENCH_SMOKE=1 (one of everything, a few minutes; not figures to quote)"
  echo "     EXPRESS_URL=https://github.com/expressjs/express.git EXPRESS_BRANCH=master WORKERD_URL=https://github.com/cloudflare/workerd.git WORKERD_BRANCH=main"
  echo "     git: RUNS=5 BIG_RUNS=3 SLEEP_RUNS=2 CONC=10 CONC_RUNS=2; cloudflare: CF_RUNS=3 CF_BIG_RUNS=1 CF_SLEEP_RUNS=1 CF_CONC=4 CF_CONC_RUNS=1"
  echo "     sessions: SESSIONS=400 AT_ONCE=8 COMMITS=15; forks: FORKS=300 FORK_WRITES=50"
  echo "     IDLE (seconds idle before a clone asleep: 45 in git and cloudflare, 60 in sessions) OP_TIMEOUT (900 in git, 1200 in cloudflare)"
}
COMMAND=
for v in $TUNABLES; do [ -z "${!v+set}" ] || COMMAND="$COMMAND $v=${!v}"; done
USER_IDLE=${IDLE:-}; USER_OP_TIMEOUT=${OP_TIMEOUT:-}
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/bench-lib.sh"

PLAN=0; PARTS=
for a in "$@"; do
  case $a in
    -h|--help) help; exit 0 ;;
    --plan) PLAN=1 ;;
    clean) exec "$HERE/perf.sh" clean ;;
    git|sessions|forks|cloudflare) case " $PARTS " in *" $a "*) ;; *) PARTS="$PARTS $a" ;; esac ;;
    *) echo "$USAGE" >&2; exit 2 ;;
  esac
done
PARTS=${PARTS:-$PARTS_ALL}
has() { case " $PARTS " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

if [ "${BENCH_SMOKE:-0}" = 1 ]; then
  : "${RUNS:=1}" "${BIG_RUNS:=1}" "${SLEEP_RUNS:=1}" "${CONC:=2}" "${CONC_RUNS:=1}" "${SESSIONS:=8}" "${COMMITS:=5}" "${FORKS:=8}" "${FORK_WRITES:=4}"
  : "${CF_RUNS:=1}" "${CF_CONC:=2}"
fi
RUNS=${RUNS:-5}; BIG_RUNS=${BIG_RUNS:-3}; SLEEP_RUNS=${SLEEP_RUNS:-2}; CONC=${CONC:-10}; CONC_RUNS=${CONC_RUNS:-2}
PERF_IDLE=${USER_IDLE:-45}; SESS_IDLE=${USER_IDLE:-60}
CF_RUNS=${CF_RUNS:-3}; CF_BIG_RUNS=${CF_BIG_RUNS:-1}; CF_SLEEP_RUNS=${CF_SLEEP_RUNS:-1}; CF_CONC=${CF_CONC:-4}; CF_CONC_RUNS=${CF_CONC_RUNS:-1}
SESSIONS=${SESSIONS:-400}; AT_ONCE=${AT_ONCE:-8}; COMMITS=${COMMITS:-15}; FORKS=${FORKS:-300}; FORK_WRITES=${FORK_WRITES:-50}
EXPRESS_URL=${EXPRESS_URL:-https://github.com/expressjs/express.git}; EXPRESS_BRANCH=${EXPRESS_BRANCH:-master}
WORKERD_URL=${WORKERD_URL:-https://github.com/cloudflare/workerd.git}; WORKERD_BRANCH=${WORKERD_BRANCH:-main}
OUT=${BENCH_OUT:-$HOME/grove-bench-$(date +%Y%m%d-%H%M%S)}
IMAGE=localhost/grove-perf-git
NEED_PUSH_BYTES=$((128 << 20)); NEED_OBJECTS=250000; NEED_INFLATED_BYTES=$((8 << 30))
LIMITS_COMMAND="GROVE_TEST_MAX_PUSH_BYTES=$NEED_PUSH_BYTES GROVE_TEST_MAX_OBJECTS=$NEED_OBJECTS GROVE_TEST_MAX_INFLATED_BYTES=$NEED_INFLATED_BYTES"

find_cli || exit 1
for tool in git curl awk; do command -v "$tool" >/dev/null || { echo "bench.sh needs $tool" >&2; exit 1; }; done
[ -n "${EPOCHREALTIME:-}" ] || command -v perl >/dev/null || { echo "bench.sh needs bash 5 or perl for its clock" >&2; exit 1; }
curl -s -o /dev/null "http://127.0.0.1:$P/" || { echo "grove does not answer on 127.0.0.1:$P (GROVE_PORT)" >&2; exit 1; }
[ "$(api bench-probe exists)" = false ] || { echo "grove's API does not answer in $C (scripts/quickstart.sh logs)" >&2; exit 1; }

mib_free() { df -Pk "$1" | awk 'NR == 2 { print int($4 / 1024) }'; }
grove_free() { inside "$C" 'df -Pk /root/.rivetkit | awk "NR == 2 { print int(\$4 / 1024) }"'; }
mem_available() { inside "$C" 'awk "/^MemAvailable/ { print int(\$2 / 1024) }" /proc/meminfo'; }
mem_limit() { inside "$C" 'm=$(cat /sys/fs/cgroup/memory.max); [ "$m" = max ] && echo max || echo $((m / 1048576))'; }
test_limits() { "$CLI" logs "$C" 2>&1 | grep '^grove: test limits in effect:' | tail -1; }
limit_of() { echo "$1" | tr ' ' '\n' | sed -n "s/^$2=//p"; }

need_client=0; need_grove=0; need_mem=0; need_limit=0; minutes=0
plan_part() {
  local client=$1 grove=$2 mem=$3 limit=$4 s=$5
  need_client=$((need_client + client)); need_grove=$((need_grove + grove)); minutes=$((minutes + (s + 59) / 60))
  [ "$mem" -le "$need_mem" ] || need_mem=$mem
  [ "$limit" -le "$need_limit" ] || need_limit=$limit
}
has git && plan_part 500 500 2500 1536 $(( 2 * (BIG_RUNS * 12 + RUNS * 4 + CONC_RUNS * 8) + SLEEP_RUNS * (PERF_IDLE + 2) + 60 ))
has sessions && plan_part 200 1000 1500 1536 $(( SESSIONS * COMMITS * 35 / 100 / AT_ONCE + SESS_IDLE + 60 ))
has forks && plan_part 200 500 1500 1536 $(( FORKS / 20 + FORK_WRITES / 8 + 60 ))
has cloudflare && plan_part 3000 2000 4500 3072 $(( 2 * (CF_BIG_RUNS * 45 + CF_RUNS * 25 + CF_CONC_RUNS * 40) + CF_SLEEP_RUNS * (PERF_IDLE + 10) + 120 ))

mkdir -p "$(dirname "$OUT")"
SOURCES=${BENCH_SOURCES:-}
free_client=$(mib_free "$(dirname "$OUT")"); free_tmp=$(mib_free /tmp); free_grove=$(grove_free); avail=$(mem_available); limit=$(mem_limit)
limits_line=$(test_limits)
echo "parts:$PARTS"
echo "it creates:"
echo "  $OUT (the results, kept)"
if [ -n "$SOURCES" ]; then echo "  bare clones of express$(has cloudflare && echo " and workerd") in $SOURCES (kept)"; else echo "  bare clones of express$(has cloudflare && echo " and workerd") in a temporary directory (removed)"; fi
echo "  repositories in namespaces perf-r*, churn-r* and forks-r* on grove ($C), each deleted when its part ends"
{ has git || has cloudflare; } && echo "  a plain git server: container grove-perf-git and image $IMAGE ($CLI), removed at the end"
echo "  work trees under /tmp, removed as each part ends"
echo "it needs: ${need_client} MiB of disk here (free: $free_client MiB beside the results, $free_tmp MiB in /tmp), ${need_grove} MiB beside grove's data (free: $free_grove MiB),"
echo "  $need_mem MiB of memory available (now: $avail MiB), and grove's container allowed $need_limit MiB (its limit: $limit)"
echo "it takes: about $minutes minutes on a 4-vCPU server like docs/benchmarks.md's$(has cloudflare && echo ", plus fetching workerd if BENCH_SOURCES does not hold it"); longer on a laptop"
problems=
[ "$free_client" -ge "$need_client" ] && [ "$free_tmp" -ge "$need_client" ] || problems="$problems\n  not enough disk here"
[ "$free_grove" -ge "$need_grove" ] || problems="$problems\n  not enough disk beside grove's data"
[ "$avail" -ge "$need_mem" ] || problems="$problems\n  not enough memory available"
if [ "$C" = grove ] && [ "${PERF_ON_MAIN:-0}" != 1 ] && { has git || has cloudflare; }; then
  problems="$problems\n  $C is the main instance; measure another (GROVE_CONTAINER) or set PERF_ON_MAIN=1"
fi
[ "$limit" = max ] || [ "$limit" -ge "$need_limit" ] || problems="$problems\n  grove's container may use $limit MiB; start it with more (scripts/dev.sh: GROVE_MEMORY=${need_limit}m)"
if has cloudflare; then
  if [ "$(limit_of "$limits_line" GROVE_TEST_MAX_PUSH_BYTES)" -ge "$NEED_PUSH_BYTES" ] 2>/dev/null && [ "$(limit_of "$limits_line" GROVE_TEST_MAX_OBJECTS)" -ge "$NEED_OBJECTS" ] 2>/dev/null &&
    [ "$(limit_of "$limits_line" GROVE_TEST_MAX_INFLATED_BYTES)" -ge "$NEED_INFLATED_BYTES" ] 2>/dev/null; then :; else
    problems="$problems\n  cloudflare: workerd is over grove's default limits, which are Cloudflare's; restart grove with test limits:"
    problems="$problems\n    scripts/quickstart.sh down && $LIMITS_COMMAND scripts/quickstart.sh up"
    problems="$problems\n    or, on a server: $LIMITS_COMMAND GROVE_MEMORY=3g scripts/dev.sh restart"
  fi
fi
if [ -n "$problems" ]; then printf "stopped before starting:%b\n" "$problems" >&2; exit 1; fi
[ "$PLAN" = 0 ] || { echo "checks passed; nothing was created"; exit 0; }

mkdir -p "$OUT"
image_before=0; "$CLI" image inspect "$IMAGE" >/dev/null 2>&1 && image_before=1
TMP_SOURCES=
if [ -z "$SOURCES" ]; then TMP_SOURCES=$(mktemp -d /tmp/grove-bench-sources.XXXX); SOURCES=$TMP_SOURCES; fi
cleanup() {
  "$CLI" rm -f grove-perf-git >/dev/null 2>&1
  [ "$image_before" = 1 ] || "$CLI" rmi -f "$IMAGE" >/dev/null 2>&1
  [ -z "$TMP_SOURCES" ] || rm -rf "$TMP_SOURCES"
}
trap cleanup EXIT
started=$(now)

fetch() {
  local dir=$SOURCES/$1.git
  if [ -d "$dir" ]; then git -C "$dir" fetch -q origin "+refs/heads/$3:refs/heads/$3" || return 1
  else git clone -q --bare --single-branch -b "$3" "$2" "$dir" || return 1; fi
  echo "$1: $2 $3 at $(git -C "$dir" rev-parse --short "$3"), $(git -C "$dir" rev-list --count "$3") commits, $(git -C "$dir" count-objects -v | awk '/^in-pack/ { print $2 }') objects, pack $(git -C "$dir" count-objects -vH | sed -n 's/^size-pack: //p')" | tee -a "$OUT/sources.txt"
}
echo "fetching sources into $SOURCES"
fetch express "$EXPRESS_URL" "$EXPRESS_BRANCH" || { echo "fetching express failed" >&2; exit 1; }
if has cloudflare; then fetch workerd "$WORKERD_URL" "$WORKERD_BRANCH" || { echo "fetching workerd failed" >&2; exit 1; }; fi

revision=$(inside "$C" 'cat /w/.revision 2>/dev/null')
{ echo "date: $(date -u +%FT%TZ)"
  echo "grove: ${revision:-unknown revision} in container $C ($CLI) on 127.0.0.1:$P"
  echo "grove's machine: $(machine)"
  echo "client: $(uname -sm), $(git --version)"
  if [ -n "$limits_line" ]; then echo "test limits: $limits_line"; else echo "test limits: none, the defaults (Cloudflare's)"; fi
  echo "command:$COMMAND scripts/bench.sh$PARTS"; } > "$OUT/run.txt"
cat "$OUT/run.txt"

run_perf() {
  local part=$1 repo=$2 branch=$3; shift 3
  echo "== $part"
  env "$@" GROVE_CONTAINER="$C" GROVE_PORT="$P" IDLE="$PERF_IDLE" PERF_REPO="$SOURCES/$repo.git" PERF_BRANCH="$branch" PERF_OUT="$OUT/$part" \
    "$HERE/perf.sh" measure 2>&1 | grep -v '^fatal' > "$OUT/$part.log"
  cat "$OUT/$part/table.md" 2>/dev/null || echo "$part: no table; see $OUT/$part.log"
}
run_sessions() {
  echo "== $1"
  env GROVE_CONTAINER="$C" GROVE_PORT="$P" IDLE="$SESS_IDLE" SESSIONS="$SESSIONS" AT_ONCE="$AT_ONCE" COMMITS="$COMMITS" FORKS="$FORKS" FORK_WRITES="$FORK_WRITES" \
    PERF_REPO="$SOURCES/express.git" PERF_BRANCH="$EXPRESS_BRANCH" SESS_OUT="$OUT/$1" "$HERE/sessions.sh" "$2" > "$OUT/$1.log" 2>&1
  cat "$OUT/$1/table.md" 2>/dev/null || echo "$1: no table; see $OUT/$1.log"
}
has git && run_perf git express "$EXPRESS_BRANCH" OP_TIMEOUT="${USER_OP_TIMEOUT:-900}" RUNS="$RUNS" BIG_RUNS="$BIG_RUNS" SLEEP_RUNS="$SLEEP_RUNS" CONC="$CONC" CONC_RUNS="$CONC_RUNS"
has sessions && run_sessions sessions churn
has forks && run_sessions forks forks
has cloudflare && run_perf cloudflare workerd "$WORKERD_BRANCH" OP_TIMEOUT="${USER_OP_TIMEOUT:-1200}" RUNS="$CF_RUNS" BIG_RUNS="$CF_BIG_RUNS" SLEEP_RUNS="$CF_SLEEP_RUNS" CONC="$CF_CONC" CONC_RUNS="$CF_CONC_RUNS"

seconds() { [ -n "$1" ] && awk -v v="$1" 'BEGIN { printf "%.1f s", v / 1000 }'; }
mib() { [ -n "$1" ] && echo "$1 MiB"; }
m() { median_of "$OUT/cloudflare/runs.tsv" "$1" "$2"; }
{ echo "# grove benchmarks"
  echo
  sed 's/^/- /' "$OUT/run.txt"
  sed 's/^/- source: /' "$OUT/sources.txt"
  echo "- took: $(( $(ms_since "$started") / 1000 )) s"
  if [ -f "$OUT/cloudflare/runs.tsv" ]; then
    echo
    echo "## workerd: grove, plain git, and Cloudflare's published figures"
    echo
    echo "| | grove | plain git | Cloudflare Artifacts, published |"
    echo "|---|---|---|---|"
    echo "| push, whole repository | $(seconds "$(m grove "push, whole repository")") | $(seconds "$(m git "push, whole repository")") | 27 s |"
    echo "| clone | $(seconds "$(m grove "clone, awake")") | $(seconds "$(m git "clone, awake")") | 8 s |"
    echo "| clone after sleep | $(seconds "$(m grove "clone, asleep")") | | |"
    echo "| peak memory during the push | $(mib "$(m grove "push, whole repository: peak memory")") (container) | $(mib "$(m git "push, whole repository: peak memory")") (container) | 40 MB |"
    echo
    echo "Cloudflare's figures are from Dillon Mulroy's talk at Cloudflare Connect, 2026-10-22, not measured here."
  fi
  for part in git sessions forks cloudflare; do
    [ -f "$OUT/$part/table.md" ] || continue
    echo; echo "## $part"; echo
    cat "$OUT/$part/table.md"
  done; } > "$OUT/summary.md"
echo "summary: $OUT/summary.md"
