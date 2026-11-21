#!/usr/bin/env bash
# Fuzzes the crate's parsers, each target for a number of seconds (30 unless given).
#
#   crates/format/fuzz/fuzz.sh [pack|ingest|parsers|checks|reach|check|select|all] [seconds]
#
# pack feeds the pack reader packs real git made, changed, and the caller's answers; ingest
# reads the same packs with the reader alone and with Ingest over it, lent and filled in, and
# compares; parsers feeds the other parsers (deltas,
# pkt-lines, commits, tags, trees, zlib) raw bytes, from objects real git made; checks feeds the
# object checks and the request parsers raw bytes, from objects, special files and requests;
# reach drives the walk with answers the bytes choose, from nothing, or gc over a store the bytes
# choose, its verdicts judged by a traversal of that store; check drives a push's check over
# graphs and answers the bytes choose, its verdicts judged by a check written the plain way;
# select drives a fetch's selection and its plan over a store the bytes choose, judged by a
# traversal of that store, or with answers the bytes choose.
# With no target, or `all`, each runs in turn.
#
# Needs cargo-fuzz and the nightly toolchain named below (`rustup toolchain install` it): the
# address sanitizer the fuzzer builds with is nightly-only. A crash is saved under
# artifacts/<target>/; turn it into a test in crates/format/tests before fixing it.
set -euo pipefail
cd "$(dirname "$0")"

TARGET=${1:-all}
SECONDS_TO_RUN=${2:-30}
NIGHTLY=${FUZZ_TOOLCHAIN:-nightly-2026-10-20}

# A repository of the same three versions of one file as fuzz_targets/pack.rs builds, so that
# file can answer for the bases of the thin packs made here; its path in $REPO.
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

# seed_pack <corpus>: the packs both the pack and the ingest targets start from.
seed_pack() {
  local corpus=$1
  mkdir -p "$corpus"
  make_repo

  # seed <name> <second byte, in octal> <git pack-objects arguments>, revisions on stdin.
  local give_every_base=125 no_base=000 another_object=252

  seed() {
    local name=$1 answers=$2
    shift 2
    { printf '\001'; printf "\\$answers"; git -C "$REPO" pack-objects --stdout -q "$@"; } > "$corpus/$name"
  }

  # Whole history: ofs-deltas, then ref-deltas.
  echo main | seed whole-ofs "$no_base" --revs --delta-base-offset
  echo main | seed whole-ref "$no_base" --revs
  # Thin packs, whose bases are in no pack: answered with the base (125 is 01 four times),
  # with "there is none" (000), and with another object (252 is 10 four times).
  printf 'main\n^main~1\n' | seed thin-given "$give_every_base" --revs --thin
  printf 'main\n^main~1\n' | seed thin-none "$no_base" --revs --thin
  printf 'main\n^main~1\n' | seed thin-wrong "$another_object" --revs --thin
  printf 'main~1\n^main~2\n' | seed thin-earlier "$give_every_base" --revs --thin
}

seed_parsers() {
  local corpus=corpus/parsers
  mkdir -p "$corpus"
  make_repo

  # Each object git made, after two bytes: a tree, a commit, a tag and a blob.
  for rev in main^{tree} main^{tree}:dir main main~1 v1 main:big.txt; do
    local kind
    kind=$(git -C "$REPO" cat-file -t "$rev")
    { printf '\000\000'; git -C "$REPO" cat-file "$kind" "$rev"; } > "$corpus/$kind-$(echo "$rev" | tr -c 'a-z0-9' -)"
  done

  # pkt-lines, starting after a 1-byte base: the first byte says where they start.
  printf '\001\000x0014command=ls-refs\n00010009peel\n0000' > "$corpus/pktlines"
}

seed_checks() {
  local corpus=corpus/checks
  mkdir -p "$corpus"
  make_repo

  # Each object git made, as it is: a tree, a commit, a tag.
  for rev in main^{tree} main v1; do
    git -C "$REPO" cat-file "$(git -C "$REPO" cat-file -t "$rev")" "$rev" > "$corpus/$(echo "$rev" | tr -c 'a-z0-9' -)"
  done

  local id
  id=$(git -C "$REPO" rev-parse main)

  printf '[submodule "lib"]\n\tpath = lib\n\turl = https://u@example.com:8080/a/../lib.git\n\tupdate = rebase\n' > "$corpus/gitmodules"
  printf '*.c text\n*.bin binary\n' > "$corpus/gitattributes"
  printf 'refs/heads/main' > "$corpus/ref"
  # A push's command, an ls-refs, a v2 fetch and a v0/v1 fetch, as pkt-lines.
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
