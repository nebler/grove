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
# `__wbg_reset_state`, which the loader calls to replace an instance that trapped; the script checks
# that the glue has what the loader relies on, and fails saying what to do if not.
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
# What instance.js relies on in the glue, which the flag's name does not promise: the reset function
# it calls after a trap, which moves the glue's instance id on before it makes the new instance, and
# a finalizer that frees a reader only in the instance that made it. A later wasm-bindgen may keep
# the flag and change what it writes.
GLUE="crates/format-wasm/$OUT/grove_format_wasm.js"

for want in '^export function __wbg_reset_state *\(\)' 'if \(instance === __wbg_instance_id\) wasm\.__wbg_packingest_free\('; do
  if ! grep -Eq "$want" "$GLUE"; then
    echo "build-wasm.sh: the glue wasm-bindgen $HAVE wrote has no line matching '$want', which crates/format-wasm/instance.js relies on to replace an instance that trapped." >&2
    echo "Read what that version's --experimental-reset-state-function writes, change instance.js to match, then change this check." >&2
    exit 1
  fi
done

if ! grep -A1 '^export function __wbg_reset_state' "$GLUE" | grep -q '__wbg_instance_id++'; then
  echo "build-wasm.sh: the glue's __wbg_reset_state no longer moves the instance id on first, which crates/format-wasm/instance.js relies on when a fresh instance cannot be made." >&2
  echo "Read what wasm-bindgen $HAVE writes there, change instance.js to match, then change this check." >&2
  exit 1
fi

echo "built crates/format-wasm/$OUT ($PROFILE, $(wc -c < "crates/format-wasm/$OUT/grove_format_wasm_bg.wasm" | tr -d ' ') bytes)"
