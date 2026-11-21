#!/usr/bin/env bash
# Builds the Node addon (crates/format-napi) with cargo alone and puts it where its loader finds
# it: crates/format-napi/grove-format.node. Needs no Node: on the server it runs in a Rust
# container that has none (scripts/dev.sh).
# Usage: scripts/build-addon.sh [--release | --counting]
#
# --counting builds, for one test (crates/format-napi/test/allocations.test.ts), a debug addon
# whose Rust allocations are counted, to crates/format-napi/grove-format-counting.node; the
# ordinary addon is left as it is.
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

# cargo names a cdylib after the platform; Node loads any file named .node.
case "$(uname -s)" in
  Darwin) LIB=libgrove_format_napi.dylib ;;
  Linux) LIB=libgrove_format_napi.so ;;
  *) echo "build-addon.sh: no addon name known for $(uname -s)" >&2; exit 1 ;;
esac

TARGET=${CARGO_TARGET_DIR:-target}
# A new file, not the old one overwritten: macOS kills a process that loads a signed library
# whose file was changed in place.
rm -f "crates/format-napi/$OUT"
cp "$TARGET/$PROFILE/$LIB" "crates/format-napi/$OUT"
echo "built crates/format-napi/$OUT ($PROFILE)"
