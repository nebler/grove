#!/usr/bin/env bash
# Fuzzes the pack reader for a number of seconds (30 unless given), from packs real git made.
#
#   crates/format/fuzz/fuzz.sh [seconds]
#
# Needs cargo-fuzz and the nightly toolchain named below (`rustup toolchain install` it): the
# address sanitizer the fuzzer builds with is nightly-only. A crash is saved under
# artifacts/pack/; turn it into a test in crates/format/tests before fixing it.
set -euo pipefail
cd "$(dirname "$0")"

SECONDS_TO_RUN=${1:-30}
NIGHTLY=${FUZZ_TOOLCHAIN:-nightly-2026-10-20}
CORPUS=corpus/pack

if [ ! -d "$CORPUS" ]; then
  mkdir -p "$CORPUS"
  REPO=$(mktemp -d)
  trap 'rm -rf "$REPO"' EXIT

  export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
  export GIT_AUTHOR_DATE='1700000000 +0000' GIT_COMMITTER_DATE='1700000000 +0000'
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null

  git -C "$REPO" init -q -b main

  # The same three versions of one file as fuzz_targets/pack.rs builds, so that file can
  # answer for the bases of the thin packs made here.
  for v in 0 1 2; do
    for i in $(seq 0 399); do
      if [ "$v" -gt 0 ] && [ "$i" -eq $((50 * v)) ]; then echo "edited $v"; else echo "line $i"; fi
    done > "$REPO/big.txt"
    git -C "$REPO" add big.txt
    git -C "$REPO" commit -q -m "version $v"
  done

  # seed <name> <second byte, in octal> <git pack-objects arguments>, revisions on stdin.
  seed() {
    local name=$1 answers=$2
    shift 2
    { printf '\000'; printf "\\$answers"; git -C "$REPO" pack-objects --stdout -q "$@"; } > "$CORPUS/$name"
  }

  # Whole history: ofs-deltas, then ref-deltas.
  echo main | seed whole-ofs 000 --revs --delta-base-offset
  echo main | seed whole-ref 000 --revs
  # Thin packs, whose bases are in no pack: answered with the base (125 is 01 four times),
  # with "there is none" (000), and with another object (252 is 10 four times).
  printf 'main\n^main~1\n' | seed thin-given 125 --revs --thin
  printf 'main\n^main~1\n' | seed thin-none 000 --revs --thin
  printf 'main\n^main~1\n' | seed thin-wrong 252 --revs --thin
  printf 'main~1\n^main~2\n' | seed thin-earlier 125 --revs --thin
fi

exec cargo "+$NIGHTLY" fuzz run pack "$CORPUS" -- \
  -max_total_time="$SECONDS_TO_RUN" -max_len=16384 -timeout=5 -rss_limit_mb=1024
