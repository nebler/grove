#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v cargo >/dev/null 2>&1; then
  echo "build-addon.sh: cargo is not installed; install Rust to build the Node addon" >&2
  exit 1
fi

OUT=grove-format.node

case "${1:-}" in
  -h|--help) echo "usage: scripts/build-addon.sh [--release | --counting]"; exit 0 ;;
  "") PROFILE=debug; cargo build -p grove-format-napi ;;
  --release) PROFILE=release; cargo build -p grove-format-napi --release ;;
  --counting) PROFILE=debug; OUT=grove-format-counting.node; cargo build -p grove-format-napi --features counting ;;
  *) echo "usage: scripts/build-addon.sh [--release | --counting]" >&2; exit 2 ;;
esac

case "$(uname -s)" in
  Darwin) LIB=libgrove_format_napi.dylib ;;
  Linux) LIB=libgrove_format_napi.so ;;
  *) echo "build-addon.sh: no addon name known for $(uname -s)" >&2; exit 1 ;;
esac

TARGET=${CARGO_TARGET_DIR:-target}
rm -f "crates/format-napi/$OUT"
cp "$TARGET/$PROFILE/$LIB" "crates/format-napi/$OUT"
echo "built crates/format-napi/$OUT ($PROFILE)"
