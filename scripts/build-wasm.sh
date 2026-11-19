#!/usr/bin/env bash
# Builds the WebAssembly binding (crates/format-wasm): cargo builds the module for
# wasm32-unknown-unknown, and the wasm-bindgen command writes the JavaScript glue around it, both
# into crates/format-wasm/pkg/, where its loader (index.js) finds them. Needs no Node.
# Usage: scripts/build-wasm.sh [--release | --trapping]
#
# --trapping builds, for one test (crates/format-wasm/test/trap.test.ts), a debug module with
# feature `trapping`, whose one more export panics, to crates/format-wasm/pkg-trapping/; the
# ordinary build is left as it is.
#
# The glue's target is `web`: an ES module that instantiates the module it is handed
# (`initSync({ module })`), so Node loads it from a file here and a bundler or an edge runtime
# can hand it a compiled module later. --experimental-reset-state-function adds
# `__wbg_reset_state`, which the loader calls to replace an instance that trapped.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT=pkg

case "${1:-}" in
  "") PROFILE=debug; FLAGS=() ;;
  --release) PROFILE=release; FLAGS=(--release) ;;
  --trapping) PROFILE=debug; OUT=pkg-trapping; FLAGS=(--features trapping) ;;
  *) echo "usage: scripts/build-wasm.sh [--release | --trapping]" >&2; exit 2 ;;
esac

# The glue and the module must come from one version of wasm-bindgen: the command's must be the
# crate's that Cargo.lock pins.
WANT=$(awk '/^name = "wasm-bindgen"$/ { getline; gsub(/version = |"/, ""); print }' Cargo.lock)
HAVE=$(wasm-bindgen --version 2>/dev/null | awk '{ print $2 }' || true)

if [ "$HAVE" != "$WANT" ]; then
  echo "build-wasm.sh: wasm-bindgen ${HAVE:-is not installed}, but Cargo.lock pins the crate at $WANT." >&2
  echo "Run: cargo install wasm-bindgen-cli --version $WANT --locked" >&2
  exit 1
fi

cargo build -p grove-format-wasm --target wasm32-unknown-unknown "${FLAGS[@]}"

TARGET=${CARGO_TARGET_DIR:-target}
rm -rf "crates/format-wasm/$OUT"
wasm-bindgen --target web --experimental-reset-state-function --no-typescript \
  --out-dir "crates/format-wasm/$OUT" --out-name grove_format_wasm \
  "$TARGET/wasm32-unknown-unknown/$PROFILE/grove_format_wasm.wasm"
echo "built crates/format-wasm/$OUT ($PROFILE, $(wc -c < "crates/format-wasm/$OUT/grove_format_wasm_bg.wasm" | tr -d ' ') bytes)"
