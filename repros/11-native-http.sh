#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in
  original|patched) ;;
  *) echo "usage: $0 original|patched [node test options]" >&2; exit 2 ;;
esac
pkg=$(cd packages/rivet/node_modules/rivetkit && pwd -P)
if [[ $(git hash-object --no-filters "$pkg/src/registry/native-http.ts") != 895b958862056e8678054368a7605df6818632c0 ]]; then
  echo "This patch targets the native-http.ts shipped with RivetKit 3.1.1." >&2
  exit 1
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp -R "$pkg/src" "$pkg/package.json" repros/11-native-http.test.mjs "$tmp/"
ln -s "$(dirname "$pkg")" "$tmp/node_modules"
printf '%s\n' '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}' > "$tmp/tsconfig.json"
if [[ $1 == patched ]]; then
  (cd "$tmp" && git apply --no-index --unidiff-zero -) < repros/11-native-http.patch
fi
shift
TSX_TSCONFIG_PATH="$tmp/tsconfig.json" node --expose-gc --import tsx --test "$@" "$tmp/11-native-http.test.mjs"
