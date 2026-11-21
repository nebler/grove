#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

TARGET=${1:-all}
SECONDS_TO_RUN=${2:-30}
NIGHTLY=${FUZZ_TOOLCHAIN:-nightly-2026-10-20}

make_repo() {
  REPO=$(mktemp -d)
  trap 'rm -rf "$REPO"' EXIT

  export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
  export GIT_AUTHOR_DATE='1700000000 +0000' GIT_COMMITTER_DATE='1700000000 +0000'
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null

  git -C "$REPO" init -q -b main
  mkdir -p "$REPO/dir"

  for v in 0 1 2; do
    for i in $(seq 0 399); do
      if [ "$v" -gt 0 ] && [ "$i" -eq $((50 * v)) ]; then echo "edited $v"; else echo "line $i"; fi
    done > "$REPO/big.txt"
    echo "small $v" > "$REPO/dir/small.txt"
    git -C "$REPO" add big.txt dir
    git -C "$REPO" commit -q -m "version $v"
  done

  git -C "$REPO" tag -a v1 -m "a tag"
}

seed_pack() {
  local corpus=$1
  mkdir -p "$corpus"
  make_repo

  local give_every_base=125 no_base=000 another_object=252

  seed() {
    local name=$1 answers=$2
    shift 2
    { printf '\001'; printf "\\$answers"; git -C "$REPO" pack-objects --stdout -q "$@"; } > "$corpus/$name"
  }

  echo main | seed whole-ofs "$no_base" --revs --delta-base-offset
  echo main | seed whole-ref "$no_base" --revs
  printf 'main\n^main~1\n' | seed thin-given "$give_every_base" --revs --thin
  printf 'main\n^main~1\n' | seed thin-none "$no_base" --revs --thin
  printf 'main\n^main~1\n' | seed thin-wrong "$another_object" --revs --thin
  printf 'main~1\n^main~2\n' | seed thin-earlier "$give_every_base" --revs --thin
}

seed_parsers() {
  local corpus=corpus/parsers
  mkdir -p "$corpus"
  make_repo

  for rev in main^{tree} main^{tree}:dir main main~1 v1 main:big.txt; do
    local kind
    kind=$(git -C "$REPO" cat-file -t "$rev")
    { printf '\000\000'; git -C "$REPO" cat-file "$kind" "$rev"; } > "$corpus/$kind-$(echo "$rev" | tr -c 'a-z0-9' -)"
  done

  printf '\001\000x0014command=ls-refs\n00010009peel\n0000' > "$corpus/pktlines"
}

seed_checks() {
  local corpus=corpus/checks
  mkdir -p "$corpus"
  make_repo

  for rev in main^{tree} main v1; do
    git -C "$REPO" cat-file "$(git -C "$REPO" cat-file -t "$rev")" "$rev" > "$corpus/$(echo "$rev" | tr -c 'a-z0-9' -)"
  done

  local id
  id=$(git -C "$REPO" rev-parse main)

  printf '[submodule "lib"]\n\tpath = lib\n\turl = https://u@example.com:8080/a/../lib.git\n\tupdate = rebase\n' > "$corpus/gitmodules"
  printf '*.c text\n*.bin binary\n' > "$corpus/gitattributes"
  printf 'refs/heads/main' > "$corpus/ref"
  printf '%04x%s %s refs/heads/main\0report-status\n0000' 116 "$id" "$id" > "$corpus/push"
  printf '0014command=ls-refs\n00010009peel\n001aref-prefix refs/heads\n0000' > "$corpus/ls-refs"
  printf '0012command=fetch\n0001%04xwant %s\n0009done\n0000' 50 "$id" > "$corpus/fetch"
  printf '%04xwant %s ofs-delta side-band-64k\n00000009done\n' 74 "$id" > "$corpus/fetch-v1"
}

run() {
  local target=$1
  local corpus=corpus/$target

  if [ ! -d "$corpus" ]; then
    case $target in
      pack | ingest) seed_pack "$corpus" ;;
      parsers) seed_parsers ;;
      checks) seed_checks ;;
      reach | check | select) mkdir -p "$corpus" ;;
    esac
  fi

  cargo "+$NIGHTLY" fuzz run "$target" "$corpus" -- \
    -max_total_time="$SECONDS_TO_RUN" -max_len=16384 -timeout=5 -rss_limit_mb=1024
}

case $TARGET in
  all) for t in pack ingest parsers checks reach check select; do run "$t"; done ;;
  pack | ingest | parsers | checks | reach | check | select) run "$TARGET" ;;
  *) echo "fuzz.sh: no target $TARGET (pack, ingest, parsers, checks, reach, check, select or all)" >&2; exit 2 ;;
esac
