#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: scripts/create-rate.sh"
case "${1:-}" in
  -h|--help)
    echo "$USAGE"
    echo "creates repositories in one namespace at each 'count:at once' of ROUNDS, then in NAMESPACES namespaces at once, deleting each round's"
    echo "env: GROVE_CONTAINER=grove-qs GROVE_PORT=8787 ROUNDS='300:1 500:8 1000:32 1000:128' NAMESPACES=4 PER_NAMESPACE=500 PER_AT_ONCE=32"
    echo "it makes its own namespaces and repositories and deletes only those; it exits 1 if a create or a delete failed"
    exit 0 ;;
  "") ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd) || exit 1
. "$HERE/bench-lib.sh"
ROUNDS=${ROUNDS:-"300:1 500:8 1000:32 1000:128"}; NAMESPACES=${NAMESPACES:-4}; PER_NAMESPACE=${PER_NAMESPACE:-500}; PER_AT_ONCE=${PER_AT_ONCE:-32}
positive NAMESPACES PER_NAMESPACE PER_AT_ONCE || exit 2
most=$((NAMESPACES * PER_NAMESPACE))
for round in $ROUNDS; do
  { is_count "${round%:*}" && is_count "${round#*:}"; } || { echo "ROUNDS is a list of count:at once, each at least 1" >&2; exit 2; }
  [ "${round%:*}" -le "$most" ] || most=${round%:*}
done
find_cli || exit 1
room "${TMPDIR:-/tmp}" 1 $((most * MANY_KIB / 1024 + 1)) "$PEAK_SESSIONS" 0 || exit 1
start_work
failed=0

ok() { awk '$1 ~ /^[a-z]+[0-9]+$/ && NF == 4 && $2 != "-"' "$@" | wc -l | tr -d ' '; }

for round in $ROUNDS; do
  n=${round%:*}; k=${round#*:}; ns=rate-$RUN_ID-$n-$k
  fresh_namespace "$ns" || exit 2
  t=$(now); many create "$ns" r 0 "$n" "$k" | tee "$W/out" | own_created "$ns" || { echo "round $round: the create command failed"; failed=$((failed + 1)); }; t=$(elapsed "$t") || { echo "the clock failed"; failed=$((failed + 1)); t=; }
  made=$(ok "$W/out"); failed=$((failed + n - made))
  awk '$2 != "-" { print $3 }' "$W/out" > "$W/ms"
  left=$(delete_owned); failed=$((failed + left))
  echo "1 namespace, $k at once: $made of $n created in ${t:-unreadable} ms, the client's start included, = $(per_second "$made" "$t")/s; per create p50 $(pct "$W/ms" 50) ms p95 $(pct "$W/ms" 95) ms; load $(shown load); delete failed $left"
done

pids=()
for ((k = 1; k <= NAMESPACES; k++)); do fresh_namespace "rate-$RUN_ID-p$k" || exit 2; done
t=$(now)
for ((k = 1; k <= NAMESPACES; k++)); do many create "rate-$RUN_ID-p$k" r 0 "$PER_NAMESPACE" "$PER_AT_ONCE" | tee "$W/p$k" | own_created "rate-$RUN_ID-p$k" & pids+=($!); done
for k in "${pids[@]}"; do wait "$k" || { echo "parallel creates: a job exited $?"; failed=$((failed + 1)); }; done; t=$(elapsed "$t") || { echo "the clock failed"; failed=$((failed + 1)); t=; }
made=$(ok "$W"/p*); failed=$((failed + NAMESPACES * PER_NAMESPACE - made))
echo "$NAMESPACES namespaces, $PER_AT_ONCE at once each: $made of $((NAMESPACES * PER_NAMESPACE)) created in ${t:-unreadable} ms = $(per_second "$made" "$t")/s; load $(shown load)"
echo "memory and disk: $(state)"
left=$(delete_owned); failed=$((failed + left))
echo "deleted the repositories: $left failed"
echo "failed in all: $failed"
[ "$failed" = 0 ] || exit 1
