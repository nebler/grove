#!/usr/bin/env bash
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
