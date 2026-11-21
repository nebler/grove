#!/usr/bin/env bash
# The walk's set of ids against a JavaScript Set: a million ids built in batches of 1, 400 and
# 100,000, then three million lookups, half of them hits. Time and bytes held, Rust (a release
# build of crates/format/examples/idmap_bench.rs) then Node (idmap_bench.mjs, heap growth after
# a forced GC). Each side times its inserts alone, of ids made before its clock starts, and
# each row makes them afresh (idmap_bench.mjs says why). On the machine it runs on; nothing
# else.
set -euo pipefail
case "${1:-}" in
  -h|--help) echo "usage: scripts/bench-idmap.sh (benchmarks Rust IdMap vs Node Set)"; exit 0 ;;
esac
cd "$(dirname "$0")/.."

echo "Rust IdMap"
cargo run -q --release -p grove-format --example idmap_bench
echo
echo "Node $(node --version) Set"
node --expose-gc crates/format/examples/idmap_bench.mjs
