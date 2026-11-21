#!/usr/bin/env bash
# A fetch's want/have walk over a store of 51,000 commits, for an id no ref reaches
# (packages/store/scripts/walk-bench.ts says how). Builds the release addon (a debug build makes
# the walk much slower), makes the store once, then runs three times in fresh processes, under
# /usr/bin/time -l (macOS; -v on Linux prints the peak as "Maximum resident set size" in KiB, which
# this does not read). Prints, for each run: the timed walk's wall time; the process's peak
# resident memory; what the heap held at its last statement, after a forced collection, above the
# same before it. And, once, in a process of its own, the walk's own bytes at their largest, which
# that heap does not hold. On the machine it runs on; nothing else. It ends by building the debug
# addon again, which the tests expect beside the sources, where the release build went.
set -euo pipefail
case "${1:-}" in
  -h|--help) echo "usage: scripts/bench-walk.sh (benchmarks fetch reach walk over 51,000 commits; macOS /usr/bin/time -l)"; exit 0 ;;
esac
cd "$(dirname "$0")/.."

scripts/build-addon.sh --release
work=$(mktemp -d)
trap 'rm -rf "$work"; scripts/build-addon.sh > /dev/null' EXIT
node --expose-gc --import tsx packages/store/scripts/walk-bench.ts make "$work/walk.db"

echo "Node $(node --version); a walk of the whole history, 51,000 commits"
echo "the walk's own bytes at their largest: $(node --expose-gc --import tsx packages/store/scripts/walk-bench.ts own "$work/walk.db") (MiB)"
printf '%9s %16s %14s\n' "time ms" "peak RSS MiB" "held MiB"

for _ in 1 2 3; do
  /usr/bin/time -l node --expose-gc --import tsx packages/store/scripts/walk-bench.ts run "$work/walk.db" > "$work/out" 2> "$work/time"
  rss=$(awk '/maximum resident set size/ { printf "%.1f", $1 / 1048576 }' "$work/time")
  node -e 'const r = JSON.parse(process.argv[1]); console.log([String(r.ms).padStart(9), process.argv[2].padStart(16), r.heldMiB.toFixed(1).padStart(14)].join(" "))' "$(cat "$work/out")" "$rss"
done
