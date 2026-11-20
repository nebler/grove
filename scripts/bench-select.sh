#!/usr/bin/env bash
# A fetch's choice of what to send and its plan through the TypeScript and through the Rust, over
# the store of 51,000 commits walk-bench.ts makes: a clone of main, and a fetch by a client 100
# commits behind (packages/store/scripts/select-bench.ts says how). As scripts/bench-walk.sh: the
# release addon, the store made once, each mode three times in turn in a fresh process under
# /usr/bin/time -l (macOS), printing the choice's wall time, the peak resident memory, and what is
# held once the plan is made, after a forced collection; and once, apart, the Rust's own bytes at
# their largest, which that heap does not hold. It ends by building the debug addon again.
set -euo pipefail
cd "$(dirname "$0")/.."

scripts/build-addon.sh --release
work=$(mktemp -d)
trap 'rm -rf "$work"; scripts/build-addon.sh > /dev/null' EXIT
node --expose-gc --import tsx packages/store/scripts/walk-bench.ts make "$work/walk.db"

echo "Node $(node --version); 51,000 commits, each with a tree and a blob of its own"

for kind in clone fetch; do
  echo "$kind: the Rust's own bytes at their largest: $(node --expose-gc --import tsx packages/store/scripts/select-bench.ts own "$work/walk.db" $kind) (MiB)"
  printf '%-5s %-5s %9s %9s %16s %14s\n' kind mode "objects" "time ms" "peak RSS MiB" "held MiB"

  for _ in 1 2 3; do
    for mode in ts rust; do
      GROVE_FORMAT=$mode /usr/bin/time -l node --expose-gc --import tsx packages/store/scripts/select-bench.ts run "$work/walk.db" $kind > "$work/out" 2> "$work/time"
      rss=$(awk '/maximum resident set size/ { printf "%.1f", $1 / 1048576 }' "$work/time")
      node -e 'const r = JSON.parse(process.argv[1]); console.log([r.kind.padEnd(5), r.mode.padEnd(5), String(r.objects).padStart(9), String(r.ms).padStart(9), process.argv[2].padStart(16), r.heldMiB.toFixed(1).padStart(14)].join(" "))' "$(cat "$work/out")" "$rss"
    done
  done
done
