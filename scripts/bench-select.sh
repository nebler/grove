#!/usr/bin/env bash
# A fetch's choice of what to send and its plan over the store of 51,000 commits walk-bench.ts
# makes: a clone of main, and a fetch by a client 100 commits behind
# (packages/store/scripts/select-bench.ts says how). As scripts/bench-walk.sh: the release addon,
# the store made once, three runs in fresh processes under /usr/bin/time -l (macOS), printing the
# choice's wall time, the peak resident memory, and what is held once the plan is made, after a
# forced collection; and once, apart, the selection's own bytes at their largest, which that heap
# does not hold. It ends by building the debug addon again.
set -euo pipefail
case "${1:-}" in
  -h|--help) echo "usage: scripts/bench-select.sh (benchmarks fetch select/plan over 51,000 commits; macOS /usr/bin/time -l)"; exit 0 ;;
esac
cd "$(dirname "$0")/.."

scripts/build-addon.sh --release
work=$(mktemp -d)
trap 'rm -rf "$work"; scripts/build-addon.sh > /dev/null' EXIT
node --expose-gc --import tsx packages/store/scripts/walk-bench.ts make "$work/walk.db"

echo "Node $(node --version); 51,000 commits, each with a tree and a blob of its own"

for kind in clone fetch; do
  echo "$kind: own bytes at their largest: $(node --expose-gc --import tsx packages/store/scripts/select-bench.ts own "$work/walk.db" $kind) (MiB)"
  printf '%-5s %9s %9s %16s %14s\n' kind "objects" "time ms" "peak RSS MiB" "held MiB"

  for _ in 1 2 3; do
    /usr/bin/time -l node --expose-gc --import tsx packages/store/scripts/select-bench.ts run "$work/walk.db" $kind > "$work/out" 2> "$work/time"
    rss=$(awk '/maximum resident set size/ { printf "%.1f", $1 / 1048576 }' "$work/time")
    node -e 'const r = JSON.parse(process.argv[1]); console.log([r.kind.padEnd(5), String(r.objects).padStart(9), String(r.ms).padStart(9), process.argv[2].padStart(16), r.heldMiB.toFixed(1).padStart(14)].join(" "))' "$(cat "$work/out")" "$rss"
  done
done
