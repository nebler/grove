#!/usr/bin/env bash
set -euo pipefail
umask 077

rounds=${2-2}
if [[ $# -lt 1 || $# -gt 2 || ! $rounds =~ ^[1-9]$ ]]; then
  echo "usage: $0 /path/to/workerd.git [rounds 1-9]" >&2
  exit 2
fi
SOURCE=$(cd "$1" && pwd -P)
export SOURCE
cd "$(dirname "$0")/.."
git -C "$SOURCE" rev-parse --verify refs/heads/main
pkg=packages/rivet/node_modules/rivetkit
if [[ $(git hash-object --no-filters "$pkg/src/registry/native-http.ts") != 895b958862056e8678054368a7605df6818632c0 ||
      $(git hash-object --no-filters "$pkg/dist/tsup/mod.js") != 47ddf17ba929acfc662e959eac9166e757cf6fe2 ]]; then
  echo "Expected the RivetKit 3.1.1 source and ESM bundle." >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
tar -cf - node_modules packages/{artifacts,git,releases,rivet,store}/{package.json,src,node_modules} \
  crates/format-napi/{package.json,index.js,index.d.ts,grove-format.node} tsconfig.json package.json \
  repros/11-native-http.patch | tar -xf - -C "$tmp"
cp repros/11-native-http-clones.mjs "$tmp/packages/rivet/clones.mjs"
cd "$tmp"
mkdir -p src/registry
cp "$pkg/src/registry/native-http.ts" original.ts
cp original.ts src/registry/native-http.ts
git apply --no-index --unidiff-zero < repros/11-native-http.patch
cp "$pkg/dist/tsup/mod.js" original.js
cp packages/rivet/src/pumped.ts pumped.ts

export RIVET_ENDPOINT="" RIVETKIT_STORAGE_PATH="$PWD/engine" RIVET_RUN_ENGINE_PORT="${RIVET_RUN_ENGINE_PORT:-39587}" RIVET_RUN_SERVICES=0
export GROVE_TEST_MAX_PUSH_BYTES=134217728 GROVE_TEST_MAX_OBJECTS=250000 GROVE_TEST_MAX_INFLATED_BYTES=8589934592
export RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES=1024 MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=65536 GIT_TERMINAL_PROMPT=0
run() {
  timeout 360 node --max-semi-space-size=4 --expose-gc --import tsx packages/rivet/clones.mjs "$1"
}
run seed
for ((i = 0; i < rounds; i++)); do
  modes=(stock-raw patch-raw stock-reuse patch-reuse)
  if ((i % 2)); then modes=(patch-reuse stock-reuse patch-raw stock-raw); fi
  for mode in "${modes[@]}"; do run "$mode"; done
done
node packages/rivet/clones.mjs table "$rounds"
