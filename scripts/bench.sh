#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: scripts/bench.sh [--plan] [git] [sessions] [forks] [cloudflare] | clean"
PARTS_ALL="git sessions forks cloudflare"
TUNABLES="GROVE_CONTAINER GROVE_PORT CONTAINER_CLI GIT_CONTAINER BENCH_OUT BENCH_SOURCES BENCH_SMOKE EXPRESS_REPO EXPRESS_URL EXPRESS_BRANCH WORKERD_REPO WORKERD_URL WORKERD_BRANCH
  RUNS BIG_RUNS SLEEP_RUNS CONC CONC_RUNS IDLE CF_RUNS CF_BIG_RUNS CF_SLEEP_RUNS CF_CONC CF_CONC_RUNS SESSIONS AT_ONCE COMMITS FORKS FORK_WRITES FORK_AT_ONCE OP_TIMEOUT"
help() {
  echo "$USAGE"
  echo "runs the named parts (all four when none is named) against the grove in GROVE_CONTAINER and writes one results directory with summary.md"
  echo "  git         express pushed, cloned, fetched and forked on grove and on plain git over HTTP (scripts/perf.sh)"
  echo "  sessions    session churn: many small repositories, each pushed to commit by commit, cloned now and then (scripts/sessions.sh churn)"
  echo "  forks       fork fan-out from one express baseline, the first push to a fork, a clone of a fork (scripts/sessions.sh forks)"
  echo "  cloudflare  workerd pushed, cloned awake and after IDLE s, memory sampled through the push, beside Cloudflare's published figures;"
  echo "              grove must have been started with the test limits docs/benchmarks.md gives"
  echo "  --plan      print what would be created, needed and how long it takes, check, and stop"
  echo "  clean       remove the plain git container and image, whatever made them (scripts/perf.sh clean)"
  echo "each part makes its own namespace and plain git container and removes only the repositories and container it made; the empty namespaces stay;"
  echo "the run exits 1 if any part failed or a figure is missing"
  echo "env: GROVE_CONTAINER=grove-qs GROVE_PORT=8787 GIT_CONTAINER=grove-perf-git BENCH_OUT=~/grove-bench-<date> (must be new or empty)"
  echo "     EXPRESS_REPO, WORKERD_REPO: repositories to push as they are; else BENCH_SOURCES/express.git and workerd.git, used as they are if there,"
  echo "     cloned there if not (BENCH_SOURCES unset: a temporary directory, removed)"
  echo "     EXPRESS_URL=https://github.com/expressjs/express.git EXPRESS_BRANCH=master WORKERD_URL=https://github.com/cloudflare/workerd.git WORKERD_BRANCH=main"
  echo "     BENCH_SMOKE=1 (one of everything, a few minutes; not figures to quote)"
  echo "     git: RUNS=5 BIG_RUNS=3 SLEEP_RUNS=2 CONC=10 CONC_RUNS=2; cloudflare: CF_RUNS=3 CF_BIG_RUNS=1 CF_SLEEP_RUNS=1 CF_CONC=4 CF_CONC_RUNS=1"
  echo "     sessions: SESSIONS=400 AT_ONCE=8 COMMITS=15; forks: FORKS=300 FORK_WRITES=50 FORK_AT_ONCE=4"
  echo "     IDLE (seconds idle before a clone: 45 in git and cloudflare, 60 in sessions) OP_TIMEOUT (seconds an operation may take: 900, 1200 in cloudflare)"
}
COMMAND=
for v in $TUNABLES; do [ -z "${!v+set}" ] || COMMAND="$COMMAND $v=${!v}"; done
USER_IDLE=${IDLE:-}; USER_OP_TIMEOUT=${OP_TIMEOUT:-}
HERE=$(cd "$(dirname "$0")" && pwd) || exit 1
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
PARTS=${PARTS:- $PARTS_ALL}
has() { case " $PARTS " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

if [ "${BENCH_SMOKE:-0}" = 1 ]; then
  : "${RUNS:=1}" "${BIG_RUNS:=1}" "${SLEEP_RUNS:=1}" "${CONC:=2}" "${CONC_RUNS:=1}" "${SESSIONS:=8}" "${COMMITS:=5}" "${FORKS:=8}" "${FORK_WRITES:=4}"
  : "${CF_RUNS:=1}" "${CF_CONC:=2}"
fi
RUNS=${RUNS:-5}; BIG_RUNS=${BIG_RUNS:-3}; SLEEP_RUNS=${SLEEP_RUNS:-2}; CONC=${CONC:-10}; CONC_RUNS=${CONC_RUNS:-2}
CF_RUNS=${CF_RUNS:-3}; CF_BIG_RUNS=${CF_BIG_RUNS:-1}; CF_SLEEP_RUNS=${CF_SLEEP_RUNS:-1}; CF_CONC=${CF_CONC:-4}; CF_CONC_RUNS=${CF_CONC_RUNS:-1}
SESSIONS=${SESSIONS:-400}; AT_ONCE=${AT_ONCE:-8}; COMMITS=${COMMITS:-15}; FORKS=${FORKS:-300}; FORK_WRITES=${FORK_WRITES:-50}; FORK_AT_ONCE=${FORK_AT_ONCE:-4}
PERF_IDLE=${USER_IDLE:-45}; SESS_IDLE=${USER_IDLE:-60}
positive RUNS BIG_RUNS CONC CONC_RUNS CF_RUNS CF_BIG_RUNS CF_CONC CF_CONC_RUNS SESSIONS AT_ONCE COMMITS FORKS FORK_AT_ONCE || exit 2
whole SLEEP_RUNS CF_SLEEP_RUNS FORK_WRITES PERF_IDLE SESS_IDLE || exit 2
[ -z "$USER_OP_TIMEOUT" ] || positive USER_OP_TIMEOUT || exit 2
EXPRESS_URL=${EXPRESS_URL:-https://github.com/expressjs/express.git}; EXPRESS_BRANCH=${EXPRESS_BRANCH:-master}
WORKERD_URL=${WORKERD_URL:-https://github.com/cloudflare/workerd.git}; WORKERD_BRANCH=${WORKERD_BRANCH:-main}
OUT=${BENCH_OUT:-$HOME/grove-bench-$(date +%Y%m%d-%H%M%S)}
GC=${GIT_CONTAINER:-grove-perf-git}
STARTS=${BENCH_START_INSTANCES:-}
case $STARTS in ''|1) ;; *) echo "BENCH_START_INSTANCES is 1, for a run that starts grove itself for each part (bench-server.sh sets it), or unset" >&2; exit 2 ;; esac
IMAGE=localhost/grove-perf-git
NEED_PUSH_BYTES=$((128 << 20)); NEED_OBJECTS=250000; NEED_INFLATED_BYTES=$((8 << 30))
LIMITS_COMMAND="GROVE_TEST_MAX_PUSH_BYTES=$NEED_PUSH_BYTES GROVE_TEST_MAX_OBJECTS=$NEED_OBJECTS GROVE_TEST_MAX_INFLATED_BYTES=$NEED_INFLATED_BYTES"
SAMPLED="100 ms samples of the cgroup's anon memory"

given_source() {
  local name=$1 path=$2 branch=$3
  [ -z "$path" ] || git -C "$path" rev-parse -q --verify "$branch^{commit}" >/dev/null 2>&1 || {
    echo "$name $path is not a repository with branch $branch; a source given is read, never made" >&2; exit 2; }
}
given_source EXPRESS_REPO "${EXPRESS_REPO:-}" "$EXPRESS_BRANCH"
has cloudflare && given_source WORKERD_REPO "${WORKERD_REPO:-}" "$WORKERD_BRANCH"
source_of() {
  local given=$1 name=$2
  if [ -n "$given" ]; then echo "$given"; elif [ -n "${BENCH_SOURCES:-}" ]; then echo "$BENCH_SOURCES/$name.git"; else echo ""; fi
}
EXPRESS_SRC=$(source_of "${EXPRESS_REPO:-}" express)
WORKERD_SRC=$(source_of "${WORKERD_REPO:-}" workerd)
measured() {
  local dir=$1 branch=$2 recorded=$3 v
  if [ -d "$dir" ]; then
    v=$(sizes "$dir" "$branch") || { echo "could not measure the size of $dir: git count-objects or ls-tree failed" >&2; return 1; }
    echo "$v"
  else
    echo "$recorded"
  fi
}
EXPRESS_SIZES=$(measured "$EXPRESS_SRC" "$EXPRESS_BRANCH" "10 10") || exit 1
WORKERD_SIZES=
has cloudflare && { WORKERD_SIZES=$(measured "$WORKERD_SRC" "$WORKERD_BRANCH" "94 94") || exit 1; }
to_fetch=0
{ [ -n "$EXPRESS_SRC" ] && [ -d "$EXPRESS_SRC" ]; } || to_fetch=$((to_fetch + ${EXPRESS_SIZES% *}))
has cloudflare && { { [ -n "$WORKERD_SRC" ] && [ -d "$WORKERD_SRC" ]; } || to_fetch=$((to_fetch + ${WORKERD_SIZES% *})); }

needs() {
  local ep=${EXPRESS_SIZES% *} et=${EXPRESS_SIZES#* } wp=${WORKERD_SIZES% *} wt=${WORKERD_SIZES#* }
  need_here=0; need_grove=0; need_peak=0; need_extra=0; minutes=0
  has git && plan_part $(( CONC * $(clone_mib "$ep" "$et") )) $(( BIG_RUNS * $(pushed_mib "$ep") )) \
    "$PEAK_EXPRESS" $(( PEAK_PLAIN_GIT + CONC * ep )) $(( 2 * (BIG_RUNS * 12 + RUNS * 4 + CONC_RUNS * 8) + SLEEP_RUNS * (PERF_IDLE + 2) + 60 ))
  has sessions && plan_part $(( AT_ONCE * 2 )) $(( SESSIONS * SESSION_KIB / 1024 + 1 )) "$PEAK_SESSIONS" "$AT_ONCE" \
    $(( SESSIONS * COMMITS * 35 / 100 / AT_ONCE + SESS_IDLE + 60 ))
  has forks && plan_part $(( 2 * $(clone_mib "$ep" "$et") )) $(( $(pushed_mib "$ep") + FORKS * FORK_KIB / 1024 + 1 )) \
    "$PEAK_SESSIONS" $(( FORK_AT_ONCE * ep )) $(( FORKS / 20 + FORK_WRITES / FORK_AT_ONCE + 60 ))
  has cloudflare && plan_part $(( (CF_CONC > 2 ? CF_CONC : 2) * $(clone_mib "$wp" "$wt") )) $(( CF_BIG_RUNS * $(pushed_mib "$wp") )) \
    "$PEAK_WORKERD" $(( PEAK_PLAIN_GIT + CF_CONC * wp )) \
    $(( 2 * (CF_BIG_RUNS * 45 + CF_RUNS * 25 + CF_CONC_RUNS * 40) + CF_SLEEP_RUNS * (PERF_IDLE + 10) + 120 ))
  need_here=$((need_here + $1))
}
plan_part() {
  local here=$1 grove=$2 peak=$3 extra=$4 s=$5
  minutes=$((minutes + (s + 59) / 60))
  if [ -n "$STARTS" ]; then
    [ "$grove" -le "$need_grove" ] || need_grove=$grove
    minutes=$((minutes + 1))
  else
    need_grove=$((need_grove + grove))
  fi
  [ "$here" -le "$need_here" ] || need_here=$here
  [ "$peak" -le "$need_peak" ] || need_peak=$peak
  [ "$extra" -le "$need_extra" ] || need_extra=$extra
  return 0
}
needs "$to_fetch"

describe() {
  echo "parts:$PARTS"
  echo "it creates, and removes when each part ends, whether it succeeds or not:"
  echo "  repositories in namespaces perf-<id>, churn-<id> and forks-<id> on grove ($C); the namespaces stay, empty"
  { has git || has cloudflare; } && echo "  a plain git server: container $GC, and image $IMAGE if it is not there already ($CLI)"
  echo "  work trees under ${TMPDIR:-/tmp}"
  [ "$to_fetch" = 0 ] || echo "  clones of the sources it lacks, in ${BENCH_SOURCES:-a temporary directory, removed}"
  echo "  $OUT, the results, kept"
  if [ -n "$STARTS" ]; then
    echo "for each part, a new volume grove-bench-<id>-<part> and a new container $C on it, created for the part and removed after it: each part's figures are its own"
  else
    echo "the parts run one after another on $C as it stands: each part starts with what the parts before it left, and the summary says what that was"
  fi
  echo "it needs, from the sizes of the sources and the peaks measured before (docs/benchmarks.md): $need_here MiB of disk here, $need_grove MiB beside grove's data,"
  echo "  grove's container allowed $need_peak MiB, and the machine that much less what the container holds now, plus $need_extra MiB$( [ "$to_fetch" = 0 ] || echo "; $to_fetch MiB of that disk is for the sources")"
  echo "it takes: about $minutes minutes on a 4-vCPU server like docs/benchmarks.md's$( [ "$to_fetch" = 0 ] || echo ", plus fetching the sources"); longer on a laptop"
}
there() { if "$@" >/dev/null 2>&1; then echo "${there_now:-there}"; else echo "${not_there:-not there, created}"; fi; }
build_plan() {
  local img
  echo "the build (scripts/dev.sh build) creates or replaces, and keeps:"
  echo "  directory $GROVE_DIR, this checkout synced into it with --delete, and the cargo registry, target and node_modules inside it: $(there_now="there, synced over" there test -d "$GROVE_DIR")"
  for img in "$RUST_IMAGE" "$NODE_IMAGE"; do echo "  image $img: $(not_there="not there, pulled" there podman image exists "$img")"; done
  echo "  and runs two throwaway --rm containers, under $1 MiB each, that build the addon and install the dependencies"
  echo "  then bench.sh starts grove, with the test limits and under $1 MiB, in a container of its own on a volume of its own for each part"
}
MAIN_NAME=grove; MAIN_DIR=/root/grove
refused() { echo "$*" >&2; exit 2; }
resolved() { (cd "$1" 2>/dev/null && pwd -P); }
name_free() {
  [ "$C" != "$MAIN_NAME" ] || refused "$C is the main instance; a benchmark runs on an instance of its own"
  ! "$CLI" container exists "$C" 2>/dev/null || refused "a container named $C exists; the run creates $C anew for each part and touches no container it did not create: remove it, or name another"
}
host_room() {
  local free avail limit
  limit=$(mib_of "${GROVE_MEMORY:-}") || { echo "  GROVE_MEMORY must be a size such as 3g or 1500m, got '${GROVE_MEMORY:-}'"; return 1; }
  free=$(here_free "${TMPDIR:-/tmp}") || { echo "  could not read the free disk in ${TMPDIR:-/tmp}"; return 1; }
  if ! { avail=$(awk '$1 == "MemAvailable:" { printf "%.0f\n", int($2 / 1024) }' "${HOST_MEMINFO:-/proc/meminfo}") && num "$avail" >/dev/null; }; then echo "  could not read the memory available"; return 1; fi
  [ "$free" -ge "$need_here" ] || { echo "  $need_here MiB of disk needed for work trees in ${TMPDIR:-/tmp}, $free free"; return 1; }
  [ "$limit" -ge "$need_peak" ] || { echo "  grove's container needs $need_peak MiB, GROVE_MEMORY allows $limit"; return 1; }
  [ "$avail" -ge $((need_peak + need_extra)) ] || { echo "  $((need_peak + need_extra)) MiB of memory needed for the run, $avail available"; return 1; }
}
mib_of() { case $1 in *[gG]) num "${1%[gG]}" >/dev/null && echo $(( ${1%[gG]} * 1024 )) ;; *[mM]) num "${1%[mM]}" ;; *) return 1 ;; esac; }
precheck() {
  local limit build=$((BUILT_MIB + INSTALLED_MIB)) d t avail problems='' img m
  limit=$(mib_of "${GROVE_MEMORY:-}") || { echo "GROVE_MEMORY must be a size such as 3g or 1500m, got '${GROVE_MEMORY:-}'" >&2; exit 2; }
  [ -d "${GROVE_DIR:-}" ] || [ -d "$(dirname "${GROVE_DIR:-/nonexistent}")" ] || { echo "GROVE_DIR's parent does not exist" >&2; exit 2; }
  command -v podman >/dev/null || { echo "the server needs podman, which scripts/dev.sh runs grove with" >&2; exit 1; }
  CLI=podman
  name_free
  m=$(resolved "$MAIN_DIR"); [ -z "$m" ] || [ "$(resolved "$GROVE_DIR")" != "$m" ] || refused "GROVE_DIR=$GROVE_DIR is the main instance's directory; a benchmark runs on an instance of its own"
  if [ "$BENCH_PRECHECK" = plan ]; then build_plan "$limit"; describe; fi
  for img in "$RUST_IMAGE:$RUST_IMAGE_MIB" "$NODE_IMAGE:$NODE_IMAGE_MIB"; do
    podman image exists "${img%:*}" 2>/dev/null || build=$((build + ${img##*:}))
  done
  d=$(here_disk "$GROVE_DIR") || { echo "not enough room to prepare the server: could not read the free disk in $(existing "$GROVE_DIR")" >&2; exit 1; }
  t=$(here_disk "${TMPDIR:-/tmp}") || { echo "not enough room to prepare the server: could not read the free disk in ${TMPDIR:-/tmp}" >&2; exit 1; }
  { avail=$(awk '$1 == "MemAvailable:" { printf "%.0f\n", int($2 / 1024) }' "${HOST_MEMINFO:-/proc/meminfo}") && num "$avail" >/dev/null; } ||
    { echo "not enough room to prepare the server: could not read the memory available" >&2; exit 1; }
  if [ "$d" = "$t" ]; then
    [ "${d#* }" -ge $((build + need_grove + need_here)) ] || problems="$problems; $((build + need_grove + need_here)) MiB of disk needed for the build, grove's data and the work trees, ${d#* } free"
  else
    [ "${d#* }" -ge $((build + need_grove)) ] || problems="$problems; $((build + need_grove)) MiB of disk needed in $(existing "$GROVE_DIR") for the build and grove's data, ${d#* } free"
    [ "${t#* }" -ge "$need_here" ] || problems="$problems; $need_here MiB of disk needed for work trees in ${TMPDIR:-/tmp}, ${t#* } free"
  fi
  [ "$avail" -ge "$limit" ] || problems="$problems; $limit MiB of memory needed for the build and install containers' limit, $avail available"
  [ "$avail" -ge $((need_peak + need_extra)) ] || problems="$problems; $((need_peak + need_extra)) MiB of memory needed for the run, $avail available"
  [ "$limit" -ge "$need_peak" ] || problems="$problems; grove's container needs $need_peak MiB, GROVE_MEMORY allows $limit"
  [ "$limit" -ge "$INSTALL_PEAK_MIB" ] && [ "$limit" -ge "$BUILD_PEAK_MIB" ] ||
    problems="$problems; the build and install measured $BUILD_PEAK_MIB and $INSTALL_PEAK_MIB MiB, more than GROVE_MEMORY's $limit"
  { has git || has cloudflare; } && podman container exists "$GC" 2>/dev/null &&
    problems="$problems; a container named $GC exists already; the run removes only what it creates: remove it, or set GIT_CONTAINER to a free name"
  [ -z "$problems" ] || { echo "not enough room to prepare the server: ${problems#; }" >&2; exit 1; }
  echo "the server has room to build, install and run: $build MiB of disk for the build and install, $limit MiB of memory for their containers"
  [ "$BENCH_PRECHECK" != plan ] || echo "checks passed; nothing was created; grove's answer, its limits and its data's disk are checked in each part, on the instance started for it"
}
if [ -n "${BENCH_PRECHECK:-}" ]; then precheck; exit 0; fi

if [ -n "$STARTS" ]; then
  command -v podman >/dev/null || { echo "BENCH_START_INSTANCES starts grove with scripts/dev.sh, which needs podman" >&2; exit 1; }
  CLI=podman; BASE=$C; LABEL="grove-bench-run=$RUN_ID"
  name_free
  [ -n "${GROVE_DIR:-}" ] || refused "BENCH_START_INSTANCES needs GROVE_DIR, the checkout grove runs from (scripts/dev.sh sh sets it)"
fi
[ -n "$STARTS" ] || find_cli || exit 1
if { has git || has cloudflare; } && "$CLI" container inspect "$GC" >/dev/null 2>&1; then
  echo "a container named $GC exists already; the run removes only what it creates: remove it, or set GIT_CONTAINER to a free name" >&2
  exit 2
fi
for tool in git curl awk; do command -v "$tool" >/dev/null || { echo "bench.sh needs $tool" >&2; exit 1; }; done
[ -n "${EPOCHREALTIME:-}" ] || command -v perl >/dev/null || { echo "bench.sh needs bash 5 or perl for its clock" >&2; exit 1; }
if [ -n "$STARTS" ]; then
  limits_line=
  for v in GROVE_TEST_MAX_PUSH_BYTES GROVE_TEST_MAX_OBJECTS GROVE_TEST_MAX_INFLATED_BYTES; do [ -z "${!v:-}" ] || limits_line="${limits_line:-grove: test limits in effect:} $v=${!v}"; done
else
  curl -s -o /dev/null "http://127.0.0.1:$P/" || { echo "grove does not answer on 127.0.0.1:$P (GROVE_PORT)" >&2; exit 1; }
  { probe=$(api bench-probe exists) && [ "$probe" = false ]; } || { echo "grove's API does not answer in $C (scripts/quickstart.sh logs)" >&2; exit 1; }
  log=$("$CLI" logs "$C" 2>&1) || { echo "could not read grove's log ($CLI logs $C)" >&2; exit 1; }
  limits_line=$(printf '%s\n' "$log" | grep '^grove: test limits in effect:' | tail -1)
fi
room_now() { if [ -n "$STARTS" ]; then host_room; else room "${TMPDIR:-/tmp}" "$need_here" "$need_grove" "$need_peak" "$need_extra"; fi; }
limit_of() { echo "$limits_line" | tr ' ' '\n' | sed -n "s/^$1=//p"; }
at_least() { local v; v=$(limit_of "$1"); is_count "$v" && [ "$v" -ge "$2" ]; }
describe
problems=
short=$(room_now 2>&1) || problems="$problems\n$short"
free=$(here_free "$(dirname "$OUT")") || free=
if [ -z "$free" ]; then problems="$problems\n  could not read the free disk for the results in $(existing "$(dirname "$OUT")")"
elif [ "$free" -lt 10 ]; then problems="$problems\n  10 MiB of disk needed for the results in $(existing "$(dirname "$OUT")"), $free free"; fi
if [ "$to_fetch" != 0 ] && [ -n "${BENCH_SOURCES:-}" ]; then
  free=$(here_free "$BENCH_SOURCES") || free=
  [ -n "$free" ] && [ "$free" -ge "$to_fetch" ] || problems="$problems\n  $to_fetch MiB of disk needed in $BENCH_SOURCES, ${free:-an unreadable amount} free"
fi
if [ "$C" = grove ] && [ "${PERF_ON_MAIN:-0}" != 1 ] && { has git || has cloudflare; }; then
  problems="$problems\n  $C is the main instance; measure another (GROVE_CONTAINER) or set PERF_ON_MAIN=1"
fi
if has cloudflare && ! { at_least GROVE_TEST_MAX_PUSH_BYTES "$NEED_PUSH_BYTES" && at_least GROVE_TEST_MAX_OBJECTS "$NEED_OBJECTS" && at_least GROVE_TEST_MAX_INFLATED_BYTES "$NEED_INFLATED_BYTES"; }; then
  problems="$problems\n  cloudflare: workerd is over grove's default limits, which are Cloudflare's; restart grove with test limits:"
  problems="$problems\n    scripts/quickstart.sh down && $LIMITS_COMMAND scripts/quickstart.sh up"
  problems="$problems\n    or, on a server: $LIMITS_COMMAND GROVE_MEMORY=3g scripts/dev.sh restart"
fi
if [ -n "$problems" ]; then printf "stopped before starting:%b\n" "$problems" >&2; exit 1; fi
[ "$PLAN" = 0 ] || { echo "checks passed; nothing was created"; exit 0; }

m() {
  local v; v=$(median_of "$OUT/cloudflare/runs.tsv" "$1" "$2")
  if [ -z "$v" ]; then echo "missing: cloudflare $1 $2" >> "$OUT/status.txt"; echo "missing"; else echo "$v"; fi
}
seconds() { if [ "$1" = missing ]; then echo missing; else awk -v v="$1" 'BEGIN { printf "%.1f s", v / 1000 }'; fi; }
mib() { if [ "$1" = missing ]; then echo missing; else echo "$1 MiB"; fi; }
cloudflare_table() {
  echo
  echo "## workerd: grove, plain git, and Cloudflare's published figures"
  echo
  echo "| | grove | plain git | Cloudflare Artifacts, published |"
  echo "|---|---|---|---|"
  echo "| push, whole repository | $(seconds "$(m grove "push, whole repository")") | $(seconds "$(m git "push, whole repository")") | 27 s |"
  echo "| clone, awake | $(seconds "$(m grove "clone, awake")") | $(seconds "$(m git "clone, awake")") | 8 s |"
  echo "| clone after $PERF_IDLE s idle | $(seconds "$(m grove "clone, after $PERF_IDLE s idle")") | | |"
  echo "| container anon at the start of the part | $(start_of cloudflare 3) | | |"
  echo "| grove process RSS / engine process RSS at the start of the part | $(start_of cloudflare 4) / $(start_of cloudflare 5) | | |"
  echo "| container anon peak during the push ($SAMPLED) | $(mib "$(m grove "push, whole repository: container anon peak ($SAMPLED)")") | $(mib "$(m git "push, whole repository: container anon peak ($SAMPLED)")") | 40 MB peak, scope not published |"
  echo "| grove process RSS 5 s after the push | $(mib "$(m grove "5 s after a push: grove process RSS")") | | |"
  echo "| engine process RSS 5 s after the push | $(mib "$(m grove "5 s after a push: engine process RSS")") | | |"
  echo
  echo "The part started on $(start_of cloudflare 2)."
  echo "Cloudflare's figures are from Dillon Mulroy's talk at Cloudflare Connect, 2026-10-22, not measured here."
}
summary() {
  local cf=
  [ ! -f "$OUT/cloudflare/runs.tsv" ] || cf=$(cloudflare_table)
  echo "# grove benchmarks"
  echo
  if [ -s "$OUT/run.txt" ]; then sed 's/^/- /' "$OUT/run.txt"; else echo "- run: not recorded (the run stopped before it wrote run.txt)"; fi
  sed 's/^/- source: /' "$OUT/sources.txt"
  echo "- took: $(t=$(ms_since "${started:-x}" 2>/dev/null) && echo "$(( t / 1000 )) s" || echo unreadable)"
  [ -z "$cf" ] || echo "$cf"
  echo; echo "## Status"; echo
  if [ -s "$OUT/status.txt" ]; then echo "The run failed; its figures are partial:"; echo; sed 's/^/- /' "$OUT/status.txt"; else echo "Every part ran and every figure is present."; fi
  for part in git sessions forks cloudflare; do
    on=$(started_on "$part")
    [ -f "$OUT/$part/table.md" ] || [ -n "$on" ] || continue
    echo; echo "## $part"; echo
    [ -z "$on" ] || { echo "$on"; echo; }
    [ ! -f "$OUT/$part/table.md" ] || cat "$OUT/$part/table.md"
  done
}
start_of() { local v; v=$(awk -F'\t' -v p="$1" -v f="$2" '$1 == p { print $f }' "$OUT/starts.tsv" 2>/dev/null); echo "${v:-missing}"; }
started_on() { awk -F'\t' -v p="$1" '$1 == p { print "Started on " $2 ". At the start: container anon " $3 ", grove process RSS " $4 ", engine process RSS " $5 "." }' "$OUT/starts.tsv" 2>/dev/null; }
on_finish() {
  [ -z "$TMP_SOURCES" ] || rm -rf "$TMP_SOURCES" || echo "could not remove $TMP_SOURCES" >> "$W/finish.txt"
  sed 's/^/cleanup: /' "$W/finish.txt" >> "$OUT/status.txt"
  case $1 in 130|143) echo "interrupted (exit $1)" >> "$OUT/status.txt" ;; esac
  summary > "$OUT/summary.md"
  echo "summary: $OUT/summary.md"
  if [ -s "$OUT/status.txt" ]; then echo "the run failed:" >&2; cat "$OUT/status.txt" >&2; return 1; fi
}

TMP_SOURCES=
started=$(now) || started=
fresh_dir "$OUT" || exit 2
{ : > "$OUT/status.txt" && : > "$OUT/sources.txt"; } || { echo "could not write in $OUT" >&2; exit 1; }
start_work
[ -n "$started" ] || echo "the clock failed" >> "$OUT/status.txt"
if [ -z "$EXPRESS_SRC" ] || { has cloudflare && [ -z "$WORKERD_SRC" ]; }; then
  TMP_SOURCES=$(mktemp -d "${TMPDIR:-/tmp}/grove-bench-sources.XXXXXX") || { echo "could not make a directory for the sources" | tee -a "$OUT/status.txt" >&2; exit 1; }
  [ -n "$EXPRESS_SRC" ] || EXPRESS_SRC=$TMP_SOURCES/express.git
  [ -n "$WORKERD_SRC" ] || WORKERD_SRC=$TMP_SOURCES/workerd.git
fi


if [ -n "$STARTS" ]; then revision=$(cat "$HERE/../.revision" 2>/dev/null); else revision=$(inside "$C" 'cat /w/.revision 2>/dev/null'); fi
{ echo "date: $(date -u +%FT%TZ)"
  if [ -n "$STARTS" ]; then echo "grove: ${revision:-unknown revision} in a new container $C for each part ($CLI) on 127.0.0.1:$P"
  else echo "grove: ${revision:-unknown revision} in container $C ($CLI) on 127.0.0.1:$P"; echo "grove's machine: $(machine)"; fi
  echo "client: $(uname -sm), $(git --version)"
  if [ -n "$limits_line" ]; then echo "test limits: $limits_line"; else echo "test limits: none, the defaults (Cloudflare's)"; fi
  echo "command:$COMMAND scripts/bench.sh$PARTS"; } > "$OUT/run.txt"
cat "$OUT/run.txt"

fetch() {
  local name=$1 dir=$2 url=$3 branch=$4
  if [ ! -d "$dir" ]; then mkdir -p "$(dirname "$dir")" && limited git clone -q --bare --single-branch -b "$branch" "$url" "$dir" 2>> "$OUT/fetch.log" || return 1; fi
  git -C "$dir" rev-parse -q --verify "$branch^{commit}" >/dev/null 2>&1 || return 1
  local tip commits objects pack
  tip=$(git -C "$dir" rev-parse --short "$branch") && commits=$(git -C "$dir" rev-list --count "$branch") &&
    objects=$(git -C "$dir" rev-list --objects "$branch") && pack=$(git -C "$dir" count-objects -vH) || return 1
  echo "$name: $dir, $branch at $tip, $commits commits, $(printf '%s\n' "$objects" | grep -c .) objects reachable, packs $(printf '%s\n' "$pack" | sed -n 's/^size-pack: //p')" | tee -a "$OUT/sources.txt"
}
fetch express "$EXPRESS_SRC" "$EXPRESS_URL" "$EXPRESS_BRANCH" || { echo "express: could not fetch $EXPRESS_URL ($EXPRESS_BRANCH) into $EXPRESS_SRC" | tee -a "$OUT/status.txt" >&2; exit 1; }
if has cloudflare; then fetch workerd "$WORKERD_SRC" "$WORKERD_URL" "$WORKERD_BRANCH" || { echo "workerd: could not fetch $WORKERD_URL ($WORKERD_BRANCH) into $WORKERD_SRC" | tee -a "$OUT/status.txt" >&2; exit 1; }; fi
if [ "$to_fetch" != 0 ]; then
  EXPRESS_SIZES=$(measured "$EXPRESS_SRC" "$EXPRESS_BRANCH" -) || { echo "could not measure the size of $EXPRESS_SRC once fetched" | tee -a "$OUT/status.txt" >&2; exit 1; }
  if has cloudflare; then WORKERD_SIZES=$(measured "$WORKERD_SRC" "$WORKERD_BRANCH" -) || { echo "could not measure the size of $WORKERD_SRC once fetched" | tee -a "$OUT/status.txt" >&2; exit 1; }; fi
  needs 0
  short=$(room_now 2>&1) ||
    { printf 'not enough room once the sources were fetched: %s\n' "$(printf '%s\n' "$short" | sed 1d | tr -s '\n ' ' ')" | tee -a "$OUT/status.txt" >&2; exit 1; }
fi

echo "room estimate: $need_here MiB of disk for work trees, $need_grove MiB beside grove's data, grove's container allowed $need_peak MiB, the machine $need_extra MiB more" >> "$OUT/run.txt"
stop_run() { echo "$1 not run: $2; the run stops here" | tee -a "$OUT/parts.txt" "$OUT/status.txt" >&2; exit 1; }
start_instance() {
  local part=$1 cid="$W/cid-$1" t v probe
  VOLUME="grove-bench-$RUN_ID-$part"
  ! "$CLI" volume inspect "$VOLUME" >/dev/null 2>&1 || stop_run "$part" "a volume named $VOLUME exists; the run uses only volumes it creates"
  own_label "$LABEL"
  "$CLI" volume create --label "$LABEL" "$VOLUME" >/dev/null 2>&1 || stop_run "$part" "could not create volume $VOLUME"
  t=$(now) || stop_run "$part" "the clock failed"
  GROVE_HOST=local GROVE_CONTAINER="$BASE" GROVE_DATA_VOLUME="$VOLUME" GROVE_CIDFILE="$cid" GROVE_LABEL="$LABEL" "$HERE/dev.sh" start > "$W/started" 2>> "$OUT/$part-start.log" ||
    stop_run "$part" "grove did not start in a new container $BASE on volume $VOLUME (its output: $OUT/$part-start.log)"
  C=$(head -1 "$W/started"); v=$(cat "$cid" 2>/dev/null)
  [[ $C =~ ^[0-9a-f]{12,64}$ ]] && [ "$C" = "$v" ] || stop_run "$part" "dev.sh start gave no container id that matches its cidfile ('$C', '$v')"
  { probe=$(api bench-probe exists) && [ "$probe" = false ]; } || stop_run "$part" "grove's API does not answer in container $C"
  if [ "$part" = cloudflare ]; then
    limits_line=$("$CLI" logs "$C" 2>&1 | grep '^grove: test limits in effect:' | tail -1)
    if ! { at_least GROVE_TEST_MAX_PUSH_BYTES "$NEED_PUSH_BYTES" && at_least GROVE_TEST_MAX_OBJECTS "$NEED_OBJECTS" && at_least GROVE_TEST_MAX_INFLATED_BYTES "$NEED_INFLATED_BYTES"; }; then
      stop_run "$part" "container $C's log does not show the test limits workerd needs"
    fi
  fi
  v=$(grove_disk) || stop_run "$part" "could not read the free disk of grove's data in container $C"
  [ "${v#* }" -ge "$need_grove" ] || stop_run "$part" "$need_grove MiB of disk needed for grove's data in volume $VOLUME, ${v#* } free"
  grep -q "^grove's machine:" "$OUT/run.txt" || echo "grove's machine: $(machine)" >> "$OUT/run.txt"
  STARTED_MS=$(elapsed "$t") || stop_run "$part" "the clock failed"
}
stop_instance() {
  if [ -n "$PART_FAILED" ]; then
    "$CLI" logs "$C" > "$OUT/$1-grove.log" 2>&1 && echo "$1: grove's log is in $OUT/$1-grove.log" >> "$OUT/status.txt" ||
      echo "cleanup: could not keep the log of container $C of part $1: $CLI logs $C" >> "$OUT/status.txt"
  fi
  "$CLI" stop -t 30 "$C" >/dev/null 2>&1 || echo "cleanup: could not stop container $C of part $1: $CLI stop $C" >> "$OUT/status.txt"
  "$CLI" rm "$C" >/dev/null 2>&1 || echo "cleanup: could not remove container $C of part $1: $CLI rm -f $C" >> "$OUT/status.txt"
  "$CLI" volume rm "$VOLUME" >/dev/null 2>&1 || echo "cleanup: could not remove volume $VOLUME of part $1: $CLI volume rm $VOLUME" >> "$OUT/status.txt"
  C=$BASE
}
reading() { local v; if v=$("$@" 2>/dev/null) && num "$v" >/dev/null; then echo "$v MiB"; else echo missing; fi; }
RAN=
begin_part() {
  local part=$1 how kib anon g e
  if [ -n "$STARTS" ]; then
    echo "== $part: a new volume and container for it"
    start_instance "$part"
    how="a fresh instance: container $C on volume $VOLUME, both created by this run for this part, answering $(( (STARTED_MS + 999) / 1000 )) s after it was created"
  else
    if kib=$(data_kib); then kib="$kib KiB"; else kib=missing; echo "missing: $part: grove's data at the start" >> "$OUT/status.txt"; fi
    if [ -z "$RAN" ]; then how="the instance as it stood before this run, holding $kib of grove's data"
    else how="the instance as it stood, after this run's$RAN, holding $kib of grove's data"; fi
  fi
  anon=$(reading anon_mib "$C"); g=$(reading grove_rss); e=$(reading engine_rss)
  [ "$anon" != missing ] && [ "$g" != missing ] && [ "$e" != missing ] || echo "missing: $part: memory at the start" >> "$OUT/status.txt"
  printf '%s\t%s\t%s\t%s\t%s\n' "$part" "$how" "$anon" "$g" "$e" >> "$OUT/starts.tsv"
  RAN="$RAN $part"
}
PART_FAILED=
part_done() {
  local part=$1 rc=$2
  PART_FAILED=
  if [ "$rc" = 0 ] && [ -f "$OUT/$part/table.md" ]; then echo "$part ok" >> "$OUT/parts.txt"; return; fi
  PART_FAILED=1
  echo "$part failed (exit $rc): $(tr '\n' ';' < "$OUT/$part/status.txt" 2>/dev/null)" | tee -a "$OUT/parts.txt" "$OUT/status.txt" >&2
}
run_perf() {
  local part=$1 repo=$2 branch=$3 rc; shift 3
  begin_part "$part" || return 0
  echo "== $part"
  env "$@" GROVE_CONTAINER="$C" GROVE_PORT="$P" GIT_CONTAINER="$GC" IDLE="$PERF_IDLE" PERF_REPO="$repo" PERF_BRANCH="$branch" PERF_OUT="$OUT/$part" \
    "$HERE/perf.sh" measure > "$OUT/$part.log" 2>&1; rc=$?
  cat "$OUT/$part/table.md" 2>/dev/null
  part_done "$part" "$rc"
  [ -z "$STARTS" ] || stop_instance "$part"
}
run_sessions() {
  local rc
  begin_part "$1" || return 0
  echo "== $1"
  env GROVE_CONTAINER="$C" GROVE_PORT="$P" IDLE="$SESS_IDLE" OP_TIMEOUT="${USER_OP_TIMEOUT:-900}" SESSIONS="$SESSIONS" AT_ONCE="$AT_ONCE" COMMITS="$COMMITS" \
    FORKS="$FORKS" FORK_WRITES="$FORK_WRITES" FORK_AT_ONCE="$FORK_AT_ONCE" PERF_REPO="$EXPRESS_SRC" PERF_BRANCH="$EXPRESS_BRANCH" SESS_OUT="$OUT/$1" \
    "$HERE/sessions.sh" "$2" > "$OUT/$1.log" 2>&1; rc=$?
  cat "$OUT/$1/table.md" 2>/dev/null
  part_done "$1" "$rc"
  [ -z "$STARTS" ] || stop_instance "$1"
}
has git && run_perf git "$EXPRESS_SRC" "$EXPRESS_BRANCH" OP_TIMEOUT="${USER_OP_TIMEOUT:-900}" RUNS="$RUNS" BIG_RUNS="$BIG_RUNS" SLEEP_RUNS="$SLEEP_RUNS" CONC="$CONC" CONC_RUNS="$CONC_RUNS"
has sessions && run_sessions sessions churn
has forks && run_sessions forks forks
has cloudflare && run_perf cloudflare "$WORKERD_SRC" "$WORKERD_BRANCH" OP_TIMEOUT="${USER_OP_TIMEOUT:-1200}" RUNS="$CF_RUNS" BIG_RUNS="$CF_BIG_RUNS" SLEEP_RUNS="$CF_SLEEP_RUNS" CONC="$CF_CONC" CONC_RUNS="$CF_CONC_RUNS"
exit 0
