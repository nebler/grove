#!/usr/bin/env bash
# Builds the Node addon (crates/format-napi) with cargo alone and puts it where its loader finds
# it: crates/format-napi/grove-format.node. Needs no Node: on the server it runs in a Rust
# container that has none (scripts/dev.sh).
# Usage: scripts/build-addon.sh [--release]
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in
  "") PROFILE=debug; cargo build -p grove-format-napi ;;
  --release) PROFILE=release; cargo build -p grove-format-napi --release ;;
  *) echo "usage: scripts/build-addon.sh [--release]" >&2; exit 2 ;;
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
rm -f crates/format-napi/grove-format.node
cp "$TARGET/$PROFILE/$LIB" crates/format-napi/grove-format.node
echo "built crates/format-napi/grove-format.node ($PROFILE)"
