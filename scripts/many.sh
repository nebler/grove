#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: scripts/many.sh"
case "${1:-}" in
  -h|--help)
    echo "$USAGE"
    echo "grows grove to each count in STEPS repositories of 200 small files, then keeps each count in LOADS active for LOAD_S seconds"
    echo "env: GROVE_CONTAINER=grove-qs GROVE_PORT=8787 MANY_OUT STEPS='100 300 1000' LOADS='1 10 50' LOAD_S=40 IDLE=60 MIN_FREE_MIB=2500"
    exit 0 ;;
  "") ;;
  _push) ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/bench-lib.sh"

if [ "${1:-}" = _push ]; then
  s=$(now)
  if git -C "$W/small" push -q "$3" main:refs/heads/main 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/pms"; else echo "$2" >> "$OUT/push-failed.txt"; fi
  exit
fi

OUT=${MANY_OUT:-/tmp/grove-many-$(date +%Y%m%d-%H%M%S)}
STEPS=${STEPS:-"100 300 1000"}; LOADS=${LOADS:-"1 10 50"}; LOAD_S=${LOAD_S:-40}; IDLE=${IDLE:-60}; MIN_FREE_MIB=${MIN_FREE_MIB:-2500}
find_cli || exit 1
mkdir -p "$OUT"
W=$(mktemp -d /tmp/grove-many.XXXX)
NS=many-r$RANDOM
export CLI C P W OUT
trap 'kill $(jobs -p) 2>/dev/null; cd / && rm -rf "$W"' EXIT

note() { echo "$*" | tee -a "$OUT/report.txt"; }
url() { awk -v n="$1" -v ns="$NS" -v p="$P" '$1 == n { print "http://x:" $2 "@127.0.0.1:" p "/" ns "/" n ".git" }' "$OUT/repos.txt"; }
pick() { awk -v k="$1" -v n="$2" 'BEGIN { srand(); while (c < k && c < n) { r = int(rand() * n); if (!(r in s)) { s[r] = 1; c++; print r } } }'; }
free_mib() { inside "$C" 'df -Pk /root/.rivetkit | awk "NR == 2 { print int(\$4 / 1024) }"'; }

git init -q -b main "$W/small"
( cd "$W/small" && for c in $(seq 1 20); do
    for f in $(seq 1 10); do mkdir -p "d$((f % 5))"; head -c 2048 /dev/urandom | base64 > "d$((f % 5))/f$c-$f.txt"; done
    git add -A && git commit -qm "c$c"
  done )
{ echo "date: $(date -u +%FT%TZ)"; echo "grove's machine: $(machine)"; echo "client: $(uname -sm), $(git --version)"; } > "$OUT/notes.txt"
note "small repository: $(git -C "$W/small" count-objects -v | tr '\n' ' ')"
note "  start, no repositories: $(state)"

have=0
for step in $STEPS; do
  [ "$(free_mib)" -gt "$MIN_FREE_MIB" ] || { note "stopped at $have: under $MIN_FREE_MIB MiB of disk left beside grove's data"; break; }
  t=$(now)
  many create "$NS" r "$have" $((step - have)) 8 | grep '^r[0-9]' > "$W/new"
  cat "$W/new" >> "$OUT/repos.txt"
  awk '$2 != "-" { print $3 }' "$W/new" > "$W/cms"
  note "== $step repositories"
  note "  create $((step - have)): wall $(ms_since "$t") ms, per create p50 $(pct "$W/cms" 50) ms p95 $(pct "$W/cms" 95) ms, failed $(awk '$2 == "-"' "$W/new" | wc -l | tr -d ' ')"
  t=$(now); : > "$W/pms"
  awk '$2 != "-" { print $1 }' "$W/new" | while read -r n; do echo "$n $(url "$n")"; done | xargs -P 8 -L 1 "$HERE/many.sh" _push
  note "  first push to each (8 at once): wall $(ms_since "$t") ms, p50 $(pct "$W/pms" 50) ms p95 $(pct "$W/pms" 95) ms, pushed $(wc -l < "$W/pms" | tr -d ' ')"
  have=$step
  note "  right after: $(state)"
  sleep "$IDLE"
  note "  after $IDLE s idle: $(state)"
  : > "$W/cold"; : > "$W/warm"
  for r in $(pick 5 "$have"); do
    s=$(now); git clone -q "$(url "r$r")" "$W/c" 2>> "$OUT/client.log" && ms_since "$s" >> "$W/cold"; rm -rf "$W/c"
    s=$(now); git clone -q "$(url "r$r")" "$W/c" 2>> "$OUT/client.log" && ms_since "$s" >> "$W/warm"; rm -rf "$W/c"
  done
  note "  clone of an idle repository: $(tr '\n' ' ' < "$W/cold")ms; again right away: $(tr '\n' ' ' < "$W/warm")ms"
done

for n in $LOADS; do
  [ "$n" -le "$have" ] || continue
  : > "$W/lp"; : > "$W/lc"; : > "$W/lf"
  sampler_start "$C" "$W/mem"
  end=$(( $(date +%s) + LOAD_S ))
  pids=()
  for k in $(pick "$n" "$have"); do
    ( u=$(url "r$k"); git clone -q "$u" "$W/w$k" 2>> "$OUT/client.log" || exit
      while [ "$(date +%s)" -lt "$end" ]; do
        ( cd "$W/w$k" && echo "$RANDOM $(now)" >> load.txt && git add load.txt && git commit -qm load )
        s=$(now); if git -C "$W/w$k" push -q origin HEAD:main 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/lp"; else echo push >> "$W/lf"; fi
        s=$(now); if git clone -q "$u" "$W/x$k" 2>> "$OUT/client.log"; then ms_since "$s" >> "$W/lc"; else echo clone >> "$W/lf"; fi
        rm -rf "$W/x$k"
      done ) & pids+=($!)
  done
  wait "${pids[@]}"
  peak=$(sampler_stop "$C" "$W/mem")
  note "== $n repositories active for $LOAD_S s (push then clone, in a loop)"
  note "  pushes $(wc -l < "$W/lp" | tr -d ' '): p50 $(pct "$W/lp" 50) ms p95 $(pct "$W/lp" 95) ms; clones $(wc -l < "$W/lc" | tr -d ' '): p50 $(pct "$W/lc" 50) ms p95 $(pct "$W/lc" 95) ms; failed $(wc -l < "$W/lf" | tr -d ' '); peak container memory $peak MiB; load $(load)"
  rm -rf "$W"/w*
  note "  right after: $(state)"
done
sleep "$IDLE"
note "end, after $IDLE s idle: $(state)"
note "deleted the repositories: $(many delete "$NS" r 0 "$have" 8 | awk '$2 == "-"' | wc -l | tr -d ' ') failed"
echo "report: $OUT/report.txt"
