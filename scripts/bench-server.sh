#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: GROVE_HOST=<user@server> GROVE_CONTAINER=<name> GROVE_DIR=<dir> GROVE_PORT=<port> scripts/bench-server.sh [--plan] [git] [sessions] [forks] [cloudflare]"
PASSED="EXPRESS_REPO WORKERD_REPO EXPRESS_URL EXPRESS_BRANCH WORKERD_URL WORKERD_BRANCH BENCH_OUT BENCH_SOURCES BENCH_SMOKE GIT_CONTAINER
  RUNS BIG_RUNS SLEEP_RUNS CONC CONC_RUNS IDLE CF_RUNS CF_BIG_RUNS CF_SLEEP_RUNS CF_CONC CF_CONC_RUNS SESSIONS AT_ONCE COMMITS FORKS FORK_WRITES FORK_AT_ONCE OP_TIMEOUT GROVE_ENGINE_DEFAULTS GROVE_LOW_MEMORY"
case "${1:-}" in
  -h|--help)
    echo "$USAGE"
    echo "syncs this checkout into GROVE_DIR and builds it there once (scripts/dev.sh build), then runs scripts/bench.sh there, which for each part"
    echo "creates a new volume grove-bench-<id>-<part> and a new container GROVE_CONTAINER on it with the test limits workerd needs, runs the part,"
    echo "and removes both: each part's figures are its own; a container of that name already there is a refusal, and the main instance's"
    echo "names (grove, /root/grove) are refused; the build runs throwaway --rm build and install containers, may pull rust:1.99.1-slim-bookworm"
    echo "and node:22-bookworm-slim, and keeps the cargo registry, target and node_modules inside GROVE_DIR; before any of it, one read-only ssh checks there is room"
    echo "for the build and install (their containers get GROVE_MEMORY too) and for the run, and refuses if not; HOST_MEMINFO names the memory file it reads"
    echo "--plan sends bench.sh from this checkout over one ssh and runs that check and bench.sh's own there, before the first run too, and says what the run"
    echo "would create; it syncs, writes and starts nothing; grove's answer, its limits and its data's disk are checked in each part; bench.sh's variables ($(echo "$PASSED" | tr -s '\n ' ' ')) are passed on; GROVE_MEMORY=3g"
    exit 0 ;;
esac
for v in GROVE_HOST GROVE_CONTAINER GROVE_DIR GROVE_PORT; do
  [ -n "${!v:-}" ] || { echo "$USAGE: set $v; the run creates, replaces and owns GROVE_CONTAINER and GROVE_DIR" >&2; exit 2; }
done
squeezed=$(printf '%s' "$GROVE_DIR" | tr -s /); squeezed=${squeezed%/}
if [ "$GROVE_CONTAINER" = grove ] || [ "$squeezed" = /root/grove ]; then
  echo "GROVE_CONTAINER=grove and GROVE_DIR=/root/grove are the main instance; a benchmark runs on an instance of its own" >&2
  exit 2
fi
case $GROVE_PORT in ''|*[!0-9]*) echo "$USAGE: GROVE_PORT is a port number" >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "$0")" && pwd) || exit 1
export GROVE_HOST GROVE_CONTAINER GROVE_DIR GROVE_PORT
plan=0
for a in "$@"; do [ "$a" != --plan ] || plan=1; done
vars=; args=
for v in $PASSED; do [ -z "${!v+set}" ] || vars="$vars $v=$(printf '%q' "${!v}")"; done
for a in "$@"; do args="$args $(printf '%q' "$a")"; done
GROVE_MEMORY=${GROVE_MEMORY:-3g}
remote_bench() {
  local extra=$1
  sed '/^\. "\$HERE\/bench-lib\.sh"$/d' "$HERE/bench.sh" | cat "$HERE/bench-lib.sh" - |
    ssh "$GROVE_HOST" "env GROVE_CONTAINER=$(printf '%q' "$GROVE_CONTAINER") GROVE_PORT=$GROVE_PORT$extra$vars bash -s --$args"
}
limits="GROVE_TEST_MAX_PUSH_BYTES=134217728 GROVE_TEST_MAX_OBJECTS=250000 GROVE_TEST_MAX_INFLATED_BYTES=8589934592"
fresh=" BENCH_START_INSTANCES=1"
seen=" GROVE_DIR=$(printf '%q' "$GROVE_DIR") GROVE_MEMORY=$(printf '%q' "$GROVE_MEMORY")$fresh"
[ -z "${HOST_MEMINFO:-}" ] || seen="$seen HOST_MEMINFO=$(printf '%q' "$HOST_MEMINFO")"
if [ "$plan" = 1 ]; then remote_bench " BENCH_PRECHECK=plan$seen"; exit; fi
remote_bench " BENCH_PRECHECK=1$seen" || exit
GROVE_MEMORY=$GROVE_MEMORY "$HERE/dev.sh" build || exit
exec "$HERE/dev.sh" sh "env$vars$fresh GROVE_MEMORY=$(printf '%q' "$GROVE_MEMORY") GROVE_TEST_HOOKS=0 $limits scripts/bench.sh$args"
