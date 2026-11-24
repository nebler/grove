#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: scripts/many.sh"
case "${1:-}" in
  -h|--help)
    echo "$USAGE"
    echo "grows grove to each count in STEPS repositories of 200 small files, then keeps each count in LOADS active for LOAD_S seconds"
    echo "env: GROVE_CONTAINER=grove-qs GROVE_PORT=8787 MANY_OUT STEPS='100 300 1000' LOADS='1 10 50' LOAD_S=40 IDLE=60 OP_TIMEOUT=900"
    echo "it makes its own namespace and repositories and deletes only those; it exits 1 if an operation failed"
    exit 0 ;;
  "") ;;
  _push) ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd) || exit 1
. "$HERE/bench-lib.sh"

if [ "${1:-}" = _push ]; then
  trap 'exit 130' INT; trap 'exit 143' TERM
  [ -f "$W/repos" ] || exit 0
  s=$(now); as_repo "$NS" "$2" || { echo "$2 token" >> "$W/failed"; exit 0; }
  if limited git -C "$W/small" push -q "$(url_of "$NS" "$2")" main:refs/heads/main 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/pms"; else echo "$2 push" >> "$W/failed"; fi
  exit 0
fi

OUT=${MANY_OUT:-/tmp/grove-many-$(date +%Y%m%d-%H%M%S)-$$}
STEPS=${STEPS:-"100 300 1000"}; LOADS=${LOADS:-"1 10 50"}; LOAD_S=${LOAD_S:-40}; IDLE=${IDLE:-60}
whole LOAD_S IDLE || exit 2
positive OP_TIMEOUT || exit 2
last=0
for v in $STEPS $LOADS; do is_count "$v" || { echo "STEPS and LOADS are lists of counts of at least 1" >&2; exit 2; }; done
for v in $STEPS; do [ "$v" -gt "$last" ] || { echo "STEPS must grow" >&2; exit 2; }; last=$v; done
find_cli || exit 1
room "${TMPDIR:-/tmp}" 16 $((last * MANY_KIB / 1024 + 1)) "$PEAK_MANY" 50 || exit 1
fresh_dir "$OUT" || exit 2
start_work
NS=many-$RUN_ID
fresh_namespace "$NS" || exit 2
export CLI C P W OUT NS OP_TIMEOUT
: > "$W/failed"

note() { echo "$*" | tee -a "$OUT/report.txt"; }
pick() { awk -v k="$1" -v n="$2" 'BEGIN { srand(); while (c < k && c < n) { r = int(rand() * n); if (!(r in s)) { s[r] = 1; c++; print r } } }'; }
timed_clone() { local s; s=$(now); ( as_repo "$NS" "r$1" && limited git clone -q "$(url_of "$NS" "r$1")" "$W/c" 2>> "$OUT/client.log" ) && ms_since "$s" >> "$2" || echo "r$1 clone" >> "$W/failed"; rm -rf "$W/c"; }

( git init -q -b main "$W/small" && cd "$W/small" || exit 1
  for ((c = 1; c <= 20; c++)); do
    for ((f = 1; f <= 10; f++)); do
      mkdir -p "d$((f % 5))" && head -c 2048 /dev/urandom | base64 > "d$((f % 5))/f$c-$f.txt" || exit 1
    done
    git add -A && git commit -qm "c$c" || exit 1
  done ) || { echo "could not build the small repository to push" >&2; exit 1; }
{ echo "date: $(date -u +%FT%TZ)"; echo "grove's machine: $(machine)"; echo "client: $(uname -sm), $(git --version)"; } > "$OUT/notes.txt"
note "small repository: $(shown git -C "$W/small" count-objects -v | tr '\n' ' ')"
note "  start, no repositories: $(state)"

have=0
for step in $STEPS; do
  t=$(now)
  many create "$NS" r "$have" $((step - have)) 8 | tee "$W/new" | own_created "$NS" || echo "creates for $step: the command failed" >> "$W/failed"
  awk '$1 ~ /^[a-z]+[0-9]+$/ && NF == 4 && $2 != "-" { print $3 }' "$W/new" > "$W/cms"
  made=$(wc -l < "$W/cms" | tr -d ' ')
  [ "$made" = $((step - have)) ] || echo "creates: $((step - have - made)) failed" >> "$W/failed"
  note "== $step repositories"
  note "  create $((step - have)): wall $(shown ms_since "$t") ms, per create p50 $(pct "$W/cms" 50) ms p95 $(pct "$W/cms" 95) ms, failed $((step - have - made))"
  t=$(now); : > "$W/pms"
  awk '$1 ~ /^[a-z]+[0-9]+$/ && NF == 4 && $2 != "-" { print $1 }' "$W/new" | xargs -P 8 -L 1 "$HERE/many.sh" _push || echo "first pushes for $step: xargs exit $?" >> "$W/failed"
  pushed=$(count_lines "$W/pms") || { echo "first pushes for $step: could not count them" >> "$W/failed"; pushed=0; }
  [ "$pushed" = "$made" ] || echo "first pushes: $pushed of $made measured" >> "$W/failed"
  note "  first push to each (8 at once): wall $(shown ms_since "$t") ms, p50 $(pct "$W/pms" 50) ms p95 $(pct "$W/pms" 95) ms, pushed $pushed"
  have=$step
  note "  right after: $(state)"
  pause "$IDLE"
  note "  after $IDLE s idle: $(state)"
  : > "$W/cold"; : > "$W/warm"
  for r in $(pick 5 "$have"); do timed_clone "$r" "$W/cold"; timed_clone "$r" "$W/warm"; done
  note "  clone of an idle repository: $(tr '\n' ' ' < "$W/cold")ms; again right away: $(tr '\n' ' ' < "$W/warm")ms"
done

for n in $LOADS; do
  [ "$n" -le "$have" ] || continue
  : > "$W/lp"; : > "$W/lc"; : > "$W/lf"
  sampler_start "$C" "$W/mem"
  end=$(( $(date +%s) + LOAD_S ))
  pids=()
  for k in $(pick "$n" "$have"); do
    ( as_repo "$NS" "r$k" || { echo "r$k token" >> "$W/lf"; exit; }; u=$(url_of "$NS" "r$k")
      limited git clone -q "$u" "$W/w$k" 2>> "$OUT/client.log" || { echo "r$k clone" >> "$W/lf"; exit; }
      while [ "$(date +%s)" -lt "$end" ]; do
        ( cd "$W/w$k" && echo "$RANDOM $(now)" >> load.txt && git add load.txt && git commit -qm load ) || { echo "r$k commit" >> "$W/lf"; continue; }
        s=$(now); if limited git -C "$W/w$k" push -q origin HEAD:main 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/lp"; else echo "r$k push" >> "$W/lf"; fi
        s=$(now); if limited git clone -q "$u" "$W/x$k" 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/lc"; else echo "r$k clone" >> "$W/lf"; fi
        rm -rf "$W/x$k"
      done ) & pids+=($!)
  done
  for k in "${pids[@]}"; do wait "$k" || echo "a worker with $n active exited $?" >> "$W/failed"; done
  sampler_stop
  peak=$(peak_of "$W/mem")
  [ -n "$peak" ] || echo "missing: container anon peak with $n repositories active" >> "$W/failed"
  cat "$W/lf" >> "$W/failed"
  note "== $n repositories active for $LOAD_S s (push then clone, in a loop)"
  note "  pushes $(wc -l < "$W/lp" | tr -d ' '): p50 $(pct "$W/lp" 50) ms p95 $(pct "$W/lp" 95) ms; clones $(wc -l < "$W/lc" | tr -d ' '): p50 $(pct "$W/lc" 50) ms p95 $(pct "$W/lc" 95) ms; failed $(wc -l < "$W/lf" | tr -d ' '); container anon peak (100 ms samples) ${peak:-missing} MiB; load $(shown load)"
  rm -rf "$W"/w*
  note "  right after: $(state)"
done
pause "$IDLE"
note "end, after $IDLE s idle: $(state)"
left=$(delete_owned)
note "deleted the repositories: $left failed"
[ "$left" = 0 ] || echo "deletes: $left failed" >> "$W/failed"
note "failed in all: $(wc -l < "$W/failed" | tr -d ' ')"
echo "report: $OUT/report.txt"
[ ! -s "$W/failed" ] || { cp "$W/failed" "$OUT/failed.txt"; exit 1; }
