#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: scripts/create-rate.sh"
case "${1:-}" in
  -h|--help)
    echo "$USAGE"
    echo "creates repositories in one namespace at each 'count:at once' of ROUNDS, then in NAMESPACES namespaces at once, deleting each round's"
    echo "env: GROVE_CONTAINER=grove-qs GROVE_PORT=8787 ROUNDS='300:1 500:8 1000:32 1000:128' NAMESPACES=4 PER_NAMESPACE=500 PER_AT_ONCE=32"
    exit 0 ;;
  "") ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/bench-lib.sh"
ROUNDS=${ROUNDS:-"300:1 500:8 1000:32 1000:128"}; NAMESPACES=${NAMESPACES:-4}; PER_NAMESPACE=${PER_NAMESPACE:-500}; PER_AT_ONCE=${PER_AT_ONCE:-32}
find_cli || exit 1
W=$(mktemp -d /tmp/grove-create.XXXX)
trap 'cd / && rm -rf "$W"' EXIT

ok() { awk '$2 != "-"' "$@" | wc -l | tr -d ' '; }
clean() { many delete "$1" r 0 "$2" 32 | awk '$2 == "-"' | wc -l | tr -d ' '; }

for round in $ROUNDS; do
  n=${round%:*}; k=${round#*:}; ns=rate-r$RANDOM
  t=$(now); many create "$ns" r 0 "$n" "$k" | grep '^r[0-9]' > "$W/out"; t=$(ms_since "$t")
  awk '$2 != "-" { print $3 }' "$W/out" > "$W/ms"
  echo "1 namespace, $k at once: $(ok "$W/out") of $n created in $t ms (includes about 1 s of client start) = $(( $(ok "$W/out") * 1000 / t ))/s; per create p50 $(pct "$W/ms" 50) ms p95 $(pct "$W/ms" 95) ms; load $(load); delete failed $(clean "$ns" "$n")"
done

base=rate-p$RANDOM; t=$(now); pids=()
for k in $(seq 1 "$NAMESPACES"); do many create "$base-$k" r 0 "$PER_NAMESPACE" "$PER_AT_ONCE" | grep '^r[0-9]' > "$W/p$k" & pids+=($!); done
wait "${pids[@]}"; t=$(ms_since "$t")
echo "$NAMESPACES namespaces, $PER_AT_ONCE at once each: $(ok "$W"/p*) of $((NAMESPACES * PER_NAMESPACE)) created in $t ms = $(( $(ok "$W"/p*) * 1000 / t ))/s; load $(load)"
echo "memory and disk: $(state)"
failed=0
for k in $(seq 1 "$NAMESPACES"); do failed=$(( failed + $(clean "$base-$k" "$PER_NAMESPACE") )); done
echo "deleted the repositories: $failed failed"
