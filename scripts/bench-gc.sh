#!/usr/bin/env bash
# gc through the TypeScript's marking and through the Rust's, over a store of about 200,000 objects
# (packages/store/scripts/gc-bench.ts says how). Builds the release addon (a debug build makes the
# Rust's walk much slower), makes the store once, then runs each mode three times, in turn, each in
# a fresh process. Prints, for each run: gc's wall time; the objects it kept and deleted; and what
# the marking held as gc paged the objects, after a forced collection, above the same before gc
# (the heap and external memory in use). And, once, in a process of its own, the Rust's walk's own
# bytes at their largest, which that heap does not hold. On the machine it runs on; nothing else.
# It ends by building the debug addon again, which the tests expect beside the sources, where the
# release build went.
set -euo pipefail
cd "$(dirname "$0")/.."

scripts/build-addon.sh --release
work=$(mktemp -d)
trap 'rm -rf "$work"; scripts/build-addon.sh > /dev/null' EXIT
node --expose-gc --import tsx packages/store/scripts/gc-bench.ts make "$work/gc.db"

echo "Node $(node --version); gc of 50,000 commits on main, each changing one of 200 files in 20 directories, and a deleted branch"
echo "the Rust's walk's own bytes at their largest: $(node --expose-gc --import tsx packages/store/scripts/gc-bench.ts own "$work/gc.db") (MiB)"
printf '%-5s %9s %8s %8s %10s\n' mode "time ms" kept deleted "held MiB"

for _ in 1 2 3; do
  for mode in ts rust; do
    GROVE_FORMAT=$mode node --expose-gc --import tsx packages/store/scripts/gc-bench.ts run "$work/gc.db" > "$work/out"
    node -e 'const r = JSON.parse(process.argv[1]); console.log([r.mode.padEnd(5), String(r.ms).padStart(9), String(r.kept).padStart(8), String(r.deleted).padStart(8), r.heldMiB.toFixed(1).padStart(10)].join(" "))' "$(cat "$work/out")"
  done
done
