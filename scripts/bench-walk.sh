#!/usr/bin/env bash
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
