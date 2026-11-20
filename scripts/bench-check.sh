#!/usr/bin/env bash
# A push's check before its ref moves, through the TypeScript's check and through the Rust's, on a
# first push of 48,222 objects (packages/store/scripts/check-bench.ts says how: the history
# scripts/bench-gc.sh makes, cut to 12,000 commits, as one push may bring 50,000 objects). Builds
# the release addon (a debug build makes the Rust's check much slower), makes the store once, then
# runs each three times, in turn, each in a fresh process. Prints, for each run: the check's wall
# time (moveRefs, the push's objects held in memory); and what the TypeScript's graph held when the
# check had settled, after a forced collection, above the same before. And, once, in a process of
# its own, the Rust's check's own bytes at their largest, which that heap does not hold. On the
# machine it runs on; nothing else. It ends by building the debug addon again, which the tests
# expect beside the sources, where the release build went.
set -euo pipefail
cd "$(dirname "$0")/.."

scripts/build-addon.sh --release
work=$(mktemp -d)
trap 'rm -rf "$work"; scripts/build-addon.sh > /dev/null' EXIT
node --expose-gc --import tsx packages/store/scripts/check-bench.ts make "$work/check.db"

echo "Node $(node --version); a first push of 12,000 commits, each changing one of 200 files in 20 directories"
echo "the Rust's check's own bytes at their largest: $(node --expose-gc --import tsx packages/store/scripts/check-bench.ts own "$work/check.db") (MiB)"
printf '%-5s %9s %8s %10s\n' check "time ms" objects "held MiB"

for _ in 1 2 3; do
  for mode in ts rust; do
    node --expose-gc --import tsx packages/store/scripts/check-bench.ts run "$work/check.db" $mode > "$work/out"
    node -e 'const r = JSON.parse(process.argv[1]); console.log([r.mode.padEnd(5), String(r.ms).padStart(9), String(r.objects).padStart(8), r.heldMiB.toFixed(1).padStart(10)].join(" "))' "$(cat "$work/out")"
  done
done
