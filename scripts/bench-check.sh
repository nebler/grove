#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  -h|--help) echo "usage: scripts/bench-check.sh (benchmarks push check over 12,000 commits)"; exit 0 ;;
esac
cd "$(dirname "$0")/.."

scripts/build-addon.sh --release
work=$(mktemp -d)
trap 'rm -rf "$work"; scripts/build-addon.sh > /dev/null' EXIT
node --expose-gc --import tsx packages/store/scripts/check-bench.ts make "$work/check.db"

echo "Node $(node --version); a first push of 12,000 commits, each changing one of 200 files in 20 directories"
echo "the check's own bytes at their largest: $(node --expose-gc --import tsx packages/store/scripts/check-bench.ts own "$work/check.db") (MiB)"
printf '%9s %8s %10s\n' "time ms" objects "held MiB"

for _ in 1 2 3; do
  node --expose-gc --import tsx packages/store/scripts/check-bench.ts run "$work/check.db" > "$work/out"
  node -e 'const r = JSON.parse(process.argv[1]); console.log([String(r.ms).padStart(9), String(r.objects).padStart(8), r.heldMiB.toFixed(1).padStart(10)].join(" "))' "$(cat "$work/out")"
done
