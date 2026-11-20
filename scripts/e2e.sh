#!/usr/bin/env bash
# End-to-end proof, with the real git CLI against grove. Runs on the server where grove runs.
# Usage: scripts/e2e.sh        (BIG=1 also pushes and clones expressjs/express)
# The instance: GROVE_CONTAINER (grove), GROVE_PORT (8787, the front door).
set -uo pipefail
C=${GROVE_CONTAINER:-grove}
P=${GROVE_PORT:-8787}
W=$(mktemp -d /tmp/grove-e2e.XXXX)
# The work dir holds clones of express (hundreds of MB): removed however the run ends.
trap 'cd / && rm -rf "$W"' EXIT
R=r$RANDOM
# A namespace per run, so listing it shows only this run's repos.
NS=e2e-$R
PASS=0; FAIL=0
# Under both, the requests this run sends that the TypeScript and the Rust read differently, on
# purpose (rows of docs/development.md's table): the last check expects exactly these, counted
# in grove's log from this run's start.
ON_PURPOSE=0; RUN_START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
export GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
api() { podman exec -e TIMES=${TIMES:-1} -e B64=${B64:-0} -w /w/packages/rivet $C npx tsx scripts/api.ts "$@" 2>/dev/null | grep -v '^level='; }
# grove's log lines (logfmt): the last one with msg="$1" in the last 30 s, and a field of it.
logline() { podman logs --since 30s $C 2>&1 | grep "msg=\"$1\"" | tail -1; }
logfield() { sed -n "s/.* $1=\([^ ]*\).*/\1/p"; }
field() { sed -n "s/.*\"$1\": *\"\{0,1\}\([^\",]*\)\"\{0,1\}.*/\1/p" | head -1; }
url() { echo "http://x:$1@127.0.0.1:$P/$NS/$2.git"; }
ok() { echo "PASS  $1"; PASS=$((PASS+1)); }
bad() { echo "FAIL  $1"; FAIL=$((FAIL+1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
hostile() { podman exec -w /w/packages/rivet $C npx tsx scripts/hostile.ts "$@"; }
# post <token> <repo> <service> <body file> [curl args]: one git request, sent as curl sends it.
post() { curl -s --max-time 300 -H "content-type: application/x-git-$3-request" "${@:5}" --data-binary @"$4" "$(url $1 $2)/git-$3"; }
# Up: the front door answers and the engine inside the container is healthy (its port may not be on the host).
wait_up() {
  for _ in $(seq 1 90); do
    curl -s -o /dev/null "http://127.0.0.1:$P/" && podman exec $C node -e 'fetch("http://127.0.0.1:6420/health").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' 2>/dev/null && break
    sleep 1
  done
  sleep 2
}
# What ran where: dev.sh writes the synced commit to .revision. The format layer is the one in
# force, from grove's start line ("format rust (the default)", "format ts: the addon is not
# built"): with GROVE_FORMAT unset it depends on whether the addon loaded. FORMAT is its mode.
# Read from the container's last start on: an earlier start's line would name another layer.
STARTED=$(podman inspect -f '{{.State.StartedAt.Format "2006-01-02T15:04:05Z07:00"}}' $C) || { echo "no container $C: start grove with scripts/dev.sh" >&2; exit 2; }
SHOWN=$(podman logs --since "$STARTED" $C 2>/dev/null | sed -n 's/^grove: git on .*\.git, format //p' | tail -1)
FORMAT=${SHOWN%%[ :]*}
case "$FORMAT" in
  ts|rust|both) ;;
  *) echo "grove's start line names no format layer: restart it with scripts/dev.sh" >&2; exit 2 ;;
esac
echo "grove $(cat "$(dirname "$0")/../.revision" 2>/dev/null || echo "(unknown commit)"), format $SHOWN, on $(uname -srm), $(date -u +%Y-%m-%dT%H:%MZ)"
cd "$W"

echo "== create"
OUT=$(api $NS create $R '{"description":"e2e"}')
T=$(echo "$OUT" | field token)
check "create returns a remote and a token" '[ -n "$T" ] && echo "$OUT" | grep -q "/$NS/$R.git"'
OUT=$(api $NS create $R)
check "create again: ALREADY_EXISTS" 'echo "$OUT" | grep -q ALREADY_EXISTS'
OUT=$(api $NS create "Bad Name!")
check "bad name: INVALID_REPO_NAME" 'echo "$OUT" | grep -q INVALID_REPO_NAME'

echo "== push a repo with dirs, a binary, an executable, a symlink, a branch and tags"
git init -q -b main src && cd src
mkdir -p a/b/c && echo hello > README.md && echo deep > a/b/c/deep.txt
head -c 300000 /dev/urandom > blob.bin && printf '#!/bin/sh\necho hi\n' > run.sh && chmod +x run.sh && ln -s README.md link
git add -A && git commit -qm "first"
for i in 1 2 3; do echo "line $i" >> README.md; git commit -qam "change $i"; done
git tag v1 && git tag -a v1-annotated -m "annotated tag" && git tag -a v1-of-v1 -m "a tag of a tag" v1-annotated
git checkout -qb feature && echo f > feature.txt && git add -A && git commit -qm feature && git checkout -q main
git push -q "$(url $T $R)" main feature --tags 2>&1 | tail -2
check "push main, feature and tags" '[ "$(git ls-remote "$(url $T $R)" | wc -l)" -ge 5 ]'
check "ls-remote equals local refs (incl. HEAD)" 'diff <(git ls-remote "$(url $T $R)" | grep -v "\^{}" | sort) <( (echo "$(git rev-parse main)	HEAD"; git show-ref | awk "{print \$1\"\t\"\$2}") | sort) >/dev/null'
check "ls-remote peels a tag of a tag to its commit, as git's own server does" '[ "$(git ls-remote . | grep -c "\^{}")" = 2 ] && diff <(git ls-remote "$(url $T $R)" | grep "\^{}" | sort) <(git ls-remote . | grep "\^{}" | sort) >/dev/null'
check "an old client (protocol v0) sees the peeled tag and tag of a tag too" 'diff <(git -c protocol.version=0 ls-remote --tags "$(url $T $R)" | sort) <(git ls-remote --tags . | sort) >/dev/null && [ "$(git -c protocol.version=0 ls-remote --tags "$(url $T $R)" | grep -c "\^{}")" = 2 ]'
cd "$W"

echo "== clone"
git clone -q "$(url $T $R)" c1 2>&1 | tail -2
check "clone: HEAD equals pushed main" '[ "$(git -C c1 rev-parse HEAD)" = "$(git -C src rev-parse main)" ]'
check "clone: files identical (binary, symlink, exec bit)" 'diff -r --no-dereference -x .git src c1 >/dev/null && [ -x c1/run.sh ] && [ -L c1/link ]'
check "clone: git fsck --full --strict" 'git -C c1 fsck --full --strict >/dev/null 2>&1'
check "clone: annotated tag intact" '[ "$(git -C c1 cat-file -t v1-annotated)" = tag ]'

git -c protocol.version=0 clone -q "$(url $T $R)" c0 2>&1 | tail -2
check "an old client (protocol v0/v1) can clone too" '[ "$(git -C c0 rev-parse HEAD)" = "$(git -C src rev-parse main)" ] && git -C c0 fsck --full --strict >/dev/null 2>&1'
hostile v0-fetch "$(git -C src rev-parse main)" > v0.req; post $T $R upload-pack v0.req -o v0.out
git init -q --bare v0r
check "a v0 client that asks for no side-band gets the raw pack after NAK, and it indexes" 'head -c 12 v0.out | cmp -s - <(printf "0008NAK\nPACK") && tail -c +9 v0.out | git -C v0r index-pack --stdin >/dev/null 2>&1'

echo "== a push from a shallow clone, and a ref name that isn't UTF-8"
SH=$R-shallow; SHT=$(api $NS create $SH | field token)
(cd src && git push -q "$(url $SHT $SH)" main 2>&1 | tail -1)
# grove serves no shallow clone: the clone is made from the local source, and pushed to grove.
git clone -q --depth 1 "file://$PWD/src" shallow 2>&1 | tail -1
(cd shallow && echo s > shallow.txt && git add -A && git commit -qm "from a shallow clone")
git -C shallow push "$(url $SHT $SH)" HEAD:refs/heads/from-shallow > shallow.log 2>&1
# Sent: git names the remote it pushed to ("To ..."), or the HTTP status it was refused with.
SHALLOW_SENT=no; [ -s shallow/.git/shallow ] && grep -q "^To \|RPC failed" shallow.log && SHALLOW_SENT=yes
check "a shallow clone of the source, a commit on it, and its push sent to grove" '[ $SHALLOW_SENT = yes ]'
# The client names the commit its history is cut at in a shallow line before its command. The
# TypeScript reads that line as a command and refuses the push (400); the Rust reads it as git's
# receive-pack does, and the store's walk finds the history whole.
case $FORMAT in
  # The refs are listed first, and must be: an absence a failed listing would also pass.
  ts) check "a push from a shallow clone (ts): refused as a protocol error, nothing moves" 'grep -q "400" shallow.log && git ls-remote "$(url $SHT $SH)" > shallow-refs.txt && ! grep -q refs/heads/from-shallow shallow-refs.txt' ;;
  *) if [ $SHALLOW_SENT = yes ]; then ON_PURPOSE=$((ON_PURPOSE + 1)); fi
     git clone -q "$(url $SHT $SH)" shallow-full 2>&1 | tail -1; git -C shallow-full fetch -q origin from-shallow 2>/dev/null
     check "a push from a shallow clone ($FORMAT): taken, and a full clone of it passes git fsck --strict" '[ "$(git ls-remote "$(url $SHT $SH)" refs/heads/from-shallow | cut -f1)" = "$(git -C shallow rev-parse HEAD)" ] && git -C shallow-full fsck --full --strict >/dev/null 2>&1 && [ "$(git -C shallow-full rev-parse FETCH_HEAD)" = "$(git -C shallow rev-parse HEAD)" ]' ;;
esac
# git takes a ref name of any bytes git's check allows; the store keys refs by string. The
# TypeScript decodes 0xff as U+FFFD and makes that ref; the Rust refuses the ref with a reason.
(cd src && git push "$(url $SHT $SH)" "main:refs/heads/$(printf '\377')" > ../ff.log 2>&1)
# Bytes, not characters: in a UTF-8 locale grep's . matches no byte ff.
FF=$(printf '\377'); FFFD=$(printf '\357\277\275')
case $FORMAT in
  ts) check "a push of a ref named with the byte ff (ts): made, as refs/heads/U+FFFD" 'git ls-remote "$(url $SHT $SH)" | grep -q "refs/heads/$FFFD"' ;;
  *) if grep -q "^To " ff.log; then ON_PURPOSE=$((ON_PURPOSE + 1)); fi
     check "a push of a ref named with the byte ff ($FORMAT): refused for that ref, as a name that is not UTF-8, and no ref holds ff or U+FFFD" 'LC_ALL=C grep -aq "remote rejected.*ref name is not UTF-8" ff.log && git ls-remote "$(url $SHT $SH)" > ff-refs.txt && ! LC_ALL=C grep -aq "$FF\|$FFFD" ff-refs.txt' ;;
esac

echo "== deltas: a pushed delta is sent back as a delta"
DR=$R-delta; OUT=$(api $NS create $DR); DT=$(echo "$OUT" | field token)
git init -q -b main dsrc && (cd dsrc && seq 1 20000 > big.txt && git add -A && git commit -qm v1 && for i in 2 3 4 5; do sed -i "${i}000s/.*/edit $i/" big.txt && git commit -qam v$i; done && git push -q "$(url $DT $DR)" main 2>&1 | tail -1)
git clone -q "$(url $DT $DR)" dclone 2>&1 | tail -1
SENT=$(logline "fetch planned"); echo "   server: $SENT"
check "a file edited 4 times is cloned as deltas, and passes fsck" '[ "$(echo "$SENT" | logfield deltas)" -ge 4 ] && git -C dclone fsck --full --strict >/dev/null 2>&1 && cmp -s dsrc/big.txt dclone/big.txt'

echo "== file API"
OUT=$(api $NS/$R read main a/b/c/deep.txt)
check "read a nested file" 'echo "$OUT" | grep -q "deep"'
OUT=$(api $NS/$R log main '{"limit":3}')
check "log matches git log" '[ "$(echo "$OUT" | field oid)" = "$(git -C src rev-parse main)" ] && echo "$OUT" | grep -q "change 3"'
HEAD=$(git -C src rev-parse main)
OUT=$(api $NS/$R commit "{\"expect\":\"$HEAD\",\"changes\":{\"notes/agent.md\":\"written by an agent\\n\",\"README.md\":null},\"message\":\"agent edit\",\"author\":{\"name\":\"agent\",\"email\":\"agent@grove\"}}")
AC=$(echo "$OUT" | field commit)
check "commit through the API" '[ ${#AC} -eq 40 ]'
git -C c1 pull --ff-only > pull.log 2>&1
check "git pull gets the API commit (fast-forward)" '[ "$(git -C c1 rev-parse HEAD)" = "$AC" ]'
check "pull negotiated: no \"no common commits\" warning" '! grep -q "no common commits" pull.log'
SENT=$(logline "fetch planned")
echo "   server: $SENT"
check "pull sent only the new commit's objects (<= 6)" '[ "$(echo "$SENT" | logfield objects)" -le 6 ]'
# After the v2 pull's line is read: a v0 pull has no negotiation, and plans the whole history.
git -C c0 -c protocol.version=0 pull -q --ff-only > pull0.log 2>&1
check "an old client's pull (protocol v0) gets it too, and fscks" '[ "$(git -C c0 rev-parse HEAD)" = "$AC" ] && git -C c0 fsck --full --strict >/dev/null 2>&1'
check "API commit: new file there, deleted file gone, others kept" '[ "$(cat c1/notes/agent.md)" = "written by an agent" ] && [ ! -e c1/README.md ] && [ -L c1/link ] && [ -x c1/run.sh ] && cmp -s c1/blob.bin src/blob.bin'
check "API commit passes git fsck --strict" 'git -C c1 fsck --full --strict >/dev/null 2>&1'
OUT=$(api $NS/$R commit "{\"expect\":\"$HEAD\",\"changes\":{\"x\":\"y\"},\"message\":\"stale\"}")
check "commit with a stale expect: conflict" 'echo "$OUT" | grep -q conflict'
AC2=$(git -C c1 rev-parse HEAD~1)
OUT=$(api $NS/$R stat main notes/agent.md); OUT2=$(api $NS/$R diff "$AC2" "$AC")
check "stat a file; diff two commits" 'echo "$OUT" | grep -q "\"size\": 20" && echo "$OUT2" | grep -q "\"path\": \"README.md\"" && echo "$OUT2" | grep -q deleted && echo "$OUT2" | grep -q "\"path\": \"notes/agent.md\""'
OUT=$(api $NS/$R updateRefs "[{\"name\":\"refs/heads/from-api\",\"expect\":null,\"to\":\"$AC\"}]")
check "a branch made through updateRefs is there for git" '[ "$(git ls-remote "$(url $T $R)" refs/heads/from-api | cut -f1)" = "$AC" ]'
OUT=$(api $NS/$R updateRefs "[{\"name\":\"refs/heads/from-api\",\"expect\":\"$HEAD\",\"to\":null}]")
check "updateRefs with a stale expect moves nothing" 'echo "$OUT" | grep -q "stale info" && git ls-remote "$(url $T $R)" | grep -q refs/heads/from-api'
OUT=$(api $NS/$R commit '{"changes":{"a/b":"a file where a directory was\n"},"message":"a file over a directory"}'); FD=$(echo "$OUT" | field commit)
OUT2=$(api $NS/$R commit '{"changes":{"x":"1","x/y":"2"},"message":"a file and a directory at once"}')
git -C c1 pull -q --ff-only 2>/dev/null
check "a file written over a directory replaces it, and git fsck --strict passes" '[ "$(git -C c1 rev-parse HEAD)" = "$FD" ] && [ -f c1/a/b ] && git -C c1 fsck --full --strict >/dev/null 2>&1'
check "a path and one under it in one commit: INVALID_INPUT, nothing moves" 'echo "$OUT2" | grep -q INVALID_INPUT && [ "$(git ls-remote "$(url $T $R)" refs/heads/main | cut -f1)" = "$FD" ]'
OUT=$(api $NS/$R commit '{"changes":{"x":"y"},"message":"m","author":{"name":"x\ngpgsig y","email":"e"}}'); OUT2=$(api $NS/$R commit '{"changes":{"x":5},"message":"m"}')
check "an author with a newline, and a content that is a number: INVALID_INPUT, nothing moves" 'echo "$OUT" | grep -q INVALID_INPUT && echo "$OUT2" | grep -q INVALID_INPUT && [ "$(git ls-remote "$(url $T $R)" refs/heads/main | cut -f1)" = "$FD" ]'

echo "== a file name that isn't UTF-8 survives a commit of another file"
NU=$R-bytes; NUT=$(api $NS create $NU | field token); FF=$(printf '\377')
git init -q -b main nsrc && (cd nsrc && echo raw > "$FF" && echo a > a && git add -A && git commit -qm bytes && git push -q "$(url $NUT $NU)" main 2>&1 | tail -1)
api $NS/$NU commit '{"changes":{"other":"b"},"message":"another file"}' >/dev/null
git clone -q "$(url $NUT $NU)" nclone 2>&1 | tail -1
check "the name's byte (ff) and content are as pushed, and the commit passes git fsck --strict" '[ "$(git -C nclone ls-tree -z --name-only HEAD | tr -cd "\0" | wc -c)" = 3 ] && [ "$(cat "nclone/$FF")" = raw ] && git -C nclone fsck --full --strict >/dev/null 2>&1'

echo "== incremental push (thin pack against objects the server has)"
cd c1 && echo more >> notes/agent.md && git commit -qam "human edit" && git push -q origin main 2>&1 | tail -2; cd "$W"
OUT=$(api $NS/$R read main notes/agent.md)
check "incremental push lands; API reads it" 'echo "$OUT" | grep -q more'

echo "== two pushes race on one branch"
git clone -q "$(url $T $R)" ra; git clone -q "$(url $T $R)" rb
(cd ra && echo a > race && git add race && git commit -qm A) ; (cd rb && echo b > race && git add race && git commit -qm B)
(cd ra && git push origin main >../ra.log 2>&1; echo $? > ../ra.rc) & (cd rb && git push origin main >../rb.log 2>&1; echo $? > ../rb.rc) & wait
check "the loser was refused by the server's compare-and-set" 'grep -q "stale info (ref moved)" ra.log rb.log'
check "exactly one push wins" '[ $(( $(cat ra.rc) + $(cat rb.rc) )) -ne 0 ] && { [ "$(cat ra.rc)" = 0 ] || [ "$(cat rb.rc)" = 0 ]; }'
WIN=$( [ "$(cat ra.rc)" = 0 ] && git -C ra rev-parse HEAD || git -C rb rev-parse HEAD )
check "the branch is the winner's commit" '[ "$(git ls-remote "$(url $T $R)" refs/heads/main | cut -f1)" = "$WIN" ]'

echo "== fork"
MAIN=$(git ls-remote "$(url $T $R)" refs/heads/main | cut -f1)
START=$(date +%s%N)
OUT=$(api $NS fork $R $R-fork '{"defaultBranchOnly":true,"description":"agent try"}')
FT=$(echo "$OUT" | field token)
echo "   Rivet fork: $(echo "$OUT" | field forkMs) ms"
check "fork returns a token" '[ -n "$FT" ]'
git clone -q "$(url $FT $R-fork)" f1 2>&1 | tail -2
check "fork has the source's main" '[ "$(git -C f1 rev-parse HEAD)" = "$MAIN" ]'
check "defaultBranchOnly: fork has no feature branch" 'git ls-remote "$(url $FT $R-fork)" > absent-refs.txt && ! grep -q feature absent-refs.txt'
OUT=$(api $NS/$R-fork readCommit $MAIN)
check "defaultBranchOnly: the kept branch's commit reads by id at once" 'echo "$OUT" | grep -q "\"oid\": \"$MAIN\""'
check "source still has its feature branch" 'git ls-remote "$(url $T $R)" | grep -q refs/heads/feature'
FEAT=$(git ls-remote "$(url $T $R)" refs/heads/feature | cut -f1); OUT=$(api $NS/$R-fork readCommit $FEAT)
hostile v2-fetch $FEAT > fw.req; post $FT $R-fork upload-pack fw.req -H "git-protocol: version=2" > fw.out
check "defaultBranchOnly: the dropped branch's commit can't be read by id or fetched from the fork" '[ "$OUT" = null ] && grep -aq "ERR upload-pack: not our ref $FEAT" fw.out'
OUT=$(api $NS/$R-fork updateRefs "[{\"name\":\"refs/heads/back\",\"expect\":null,\"to\":\"$FEAT\"}]")
check "defaultBranchOnly: the fork was made without it, so updateRefs to it is refused (missing), no branch" 'echo "$OUT" | grep -q "missing commit $FEAT" && git ls-remote "$(url $FT $R-fork)" > absent-refs.txt && ! grep -q refs/heads/back absent-refs.txt'
cd f1 && echo "fork only" > forked.txt && git add -A && git commit -qm "in the fork" && git push -q origin main 2>&1 | tail -2; cd "$W"
check "push to the fork moves the fork" '[ "$(git ls-remote "$(url $FT $R-fork)" refs/heads/main | cut -f1)" = "$(git -C f1 rev-parse HEAD)" ]'
check "the source is unchanged" '[ "$(git ls-remote "$(url $T $R)" refs/heads/main | cut -f1)" = "$MAIN" ]'
OUT=$(api $NS/$R-fork info)
check "fork's info shows its fork chain" 'echo "$OUT" | grep -q forkChain && echo "$OUT" | grep -q "\"$(api $NS get $R | field id)\""'
OUT=$(api $NS fork $R $R-fork)
check "fork onto a taken name: ALREADY_EXISTS" 'echo "$OUT" | grep -q ALREADY_EXISTS'
OUT=$(api $NS fork $R $R-ro '{"readOnly":true}')
RT=$(echo "$OUT" | field token)
git clone -q "$(url $RT $R-ro)" ro 2>&1 | tail -1
(cd ro && echo x > x && git add x && git commit -qm x && git push -q origin main >../ro.log 2>&1); RC=$?
check "readOnly fork: clone works, push refused with 403" '[ -d ro/.git ] && [ $RC -ne 0 ] && grep -q 403 ro.log'
DFT=$(api $NS fork $R $R-def | field token); AFT=$(api $NS fork $R $R-all '{"defaultBranchOnly":false}' | field token)
check "a fork keeps only the default branch unless told otherwise (Cloudflare's default)" 'git ls-remote "$(url $DFT $R-def)" > absent-refs.txt && ! grep -q feature absent-refs.txt && git ls-remote "$(url $AFT $R-all)" | grep -q refs/heads/feature'
ROC=$R-rocreate; ROT=$(api $NS create $ROC '{"readOnly":true}' | field token); OUT=$(api $NS/$ROC commit '{"changes":{"x":"y"},"message":"x"}')
(git init -q -b main roc && cd roc && echo x > x && git add x && git commit -qm x && git push -q "$(url $ROT $ROC)" main > ../roc.log 2>&1); RC=$?
check "a repo created read-only refuses the file API's commit and a push (403)" 'echo "$OUT" | grep -q read_only && [ $RC -ne 0 ] && grep -q 403 roc.log'

echo "== a fetch's want/have walk (the Rust's under rust and both): an incremental fetch, and a want no ref reaches"
# Each check makes its own repository. The first fetch's have is the clone's tip, now 30 commits
# below main and a merge: the walk reads down from the refs to find it (the acknowledgment), and
# then finds the want among the refs.
WK=$R-walk; WKT=$(api $NS create $WK | field token)
git init -q -b main wsrc && (cd wsrc && for i in $(seq 1 20); do echo "$i" > n.txt; git add n.txt; git commit -qm "c$i"; done)
git -C wsrc push -q "$(url $WKT $WK)" main 2>&1 | tail -1
git clone -q "$(url $WKT $WK)" wclone 2>&1 | tail -1
(cd wsrc && git checkout -qb side main~5 && echo s > s.txt && git add s.txt && git commit -qm side && git checkout -q main \
  && for i in $(seq 21 50); do echo "$i" > n.txt; git add n.txt; git commit -qm "c$i"; done && git merge -q --no-ff -m merge side)
git -C wsrc push -q "$(url $WKT $WK)" main 2>&1 | tail -1
GIT_TRACE_PACKET="$W/wfetch.trace" git -C wclone fetch -q origin 2>&1 | tail -1
check "an incremental fetch after 31 new commits and a merge: its have acknowledged, only what is new sent, and it fscks" '[ "$(git -C wclone rev-parse origin/main)" = "$(git -C wsrc rev-parse main)" ] && grep -aq "ACK $(git -C wclone rev-parse main)" "$W/wfetch.trace" && [ "$(logline "fetch planned" | logfield objects)" -le 100 ] && git -C wclone fsck --full --strict >/dev/null 2>&1'
GN=$R-gone; GNT=$(api $NS create $GN | field token)
git init -q -b main gsrc && (cd gsrc && for i in 1 2 3; do echo "$i" > n.txt; git add n.txt; git commit -qm "c$i"; done && git checkout -qb gone && echo g > g.txt && git add g.txt && git commit -qm gone)
git -C gsrc push -q "$(url $GNT $GN)" main gone 2>&1 | tail -1; git -C gsrc push -q "$(url $GNT $GN)" --delete gone 2>&1 | tail -1
GONE=$(git -C gsrc rev-parse gone)
hostile v2-fetch $GONE > gone.req; post $GNT $GN upload-pack gone.req -H "git-protocol: version=2" > gone.out
check "a fetch whose want is a deleted branch's commit: the walk goes through the whole history and refuses it, not our ref" 'grep -aq "ERR upload-pack: not our ref $GONE" gone.out && git ls-remote "$(url $GNT $GN)" > gone-refs.txt && grep -q refs/heads/main gone-refs.txt && ! grep -q refs/heads/gone gone-refs.txt'

echo "== fork past Rivet's depth of 16: a clone"
# forks16 <repo> <prefix>: Rivet forks <prefix>1 .. <prefix>16, each of the one before.
forks16() { local i; api $NS fork $1 ${2}1 >/dev/null; for i in $(seq 2 16); do api $NS fork $2$((i-1)) $2$i >/dev/null; done; }
CH=$R-ch; OUT=$(api $NS create ${CH}0); CHT=$(echo "$OUT" | field token)
git init -q -b main chain && (cd chain && seq 1 5000 > f && git add f && git commit -qm c1 && echo x >> f && git commit -qam c2 && git tag -a v1 -m v1 && git checkout -qb side && echo s > s && git add s && git commit -qm side \
  && git checkout -q main && git push -q "$(url $CHT ${CH}0)" main side v1 2>&1 | tail -1)
# The tip is the file API's commit, so the clone carries objects grove made as well as git's.
CHEAD=$(api $NS/${CH}0 commit '{"changes":{"api.txt":"made by the file API\n"},"message":"api"}' | field commit)
MODES=""; CLONED=0
for i in $(seq 1 18); do
  OUT=$(api $NS fork $CH$((i-1)) $CH$i '{"defaultBranchOnly":false}'); MODES="$MODES $(echo "$OUT" | field mode)"; CK=$(echo "$OUT" | field token); [ $i = 17 ] && CLONE_MS=$(echo "$OUT" | field forkMs)
  git clone -q "$(url $CK $CH$i)" chain$i 2>/dev/null && [ "$(git -C chain$i rev-parse HEAD)" = "$CHEAD" ] && git -C chain$i fsck --full --strict >/dev/null 2>&1 && CLONED=$((CLONED+1))
done
echo "   modes:$MODES; the clone: $CLONE_MS ms"
check "a fork chain 18 deep: 1-16 Rivet forks, 17 a clone, 18 a fork of the clone" '[ "$(echo $MODES)" = "$(echo $(printf "fork %.0s" $(seq 16)) clone fork)" ]'
check "all 18 clone the source's HEAD (a file-API commit) and pass git fsck --strict" '[ ${#CHEAD} = 40 ] && [ $CLONED = 18 ]'
CK16=$(api $NS createToken ${CH}16 read 3600 | field plaintext); CK17=$(api $NS createToken ${CH}17 read 3600 | field plaintext)
check "the clone has the source's refs (a branch, an annotated tag) and history, commit for commit" 'diff <(git ls-remote "$(url $CK16 ${CH}16)") <(git ls-remote "$(url $CK17 ${CH}17)") >/dev/null && [ "$(git ls-remote "$(url $CK17 ${CH}17)" | wc -l)" = 5 ] \
  && git -C chain17 fetch -q origin side && diff <(git -C chain16 rev-list --all) <(git -C chain17 rev-list --all) >/dev/null'
OUT=$(api $NS fork ${CH}16 ${CH}-one)
check "a clone keeps only the default branch unless told otherwise, as a fork does" '[ "$(echo "$OUT" | field mode)" = clone ] && git ls-remote "$(url $(echo "$OUT" | field token) ${CH}-one)" > absent-refs.txt && ! grep -q side absent-refs.txt'

echo "== tokens"
check "no token: refused with 401" '! git ls-remote "http://127.0.0.1:$P/$NS/$R.git" >nt.log 2>&1 && [ "$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$P/$NS/$R.git/info/refs?service=git-upload-pack")" = 401 ]'
check "wrong token: refused" '! git ls-remote "$(url art_v1_wrong $R)" >/dev/null 2>&1'
GHOST=ghost-$R; CODE=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$P/$GHOST/x.git/info/refs?service=git-upload-pack")
check "an anonymous request for a namespace nobody made: 404, and no namespace is made" '[ "$CODE" = 404 ] && [ "$(api $GHOST exists)" = false ]'
BODY=$(curl -s -w " %{http_code}" "http://127.0.0.1:$P/$NS/x.git.git/info/refs?service=git-upload-pack")
check "a repo name git can't have (x.git): 400 with the name's error, not a 502" 'echo "$BODY" | grep -q " 400$" && ! echo "$BODY" | grep -qi rivet'
CODE=$(curl -s -o /dev/null -w "%{http_code}" "$(url $T $R)/info/refs?service=git-upload-pack&rvt-namespace=other&rvt-token=x")
check "the client's own rvt- parameters don't reach the gateway: the request still answers 200" '[ "$CODE" = 200 ]'
check "a fork's token does not open the source" '! git ls-remote "$(url $FT $R)" >/dev/null 2>&1'
OUT=$(api $NS createToken $R read 3600); RD=$(echo "$OUT" | field plaintext); RID=$(echo "$OUT" | field id)
git clone -q "$(url $RD $R)" rd 2>&1 | tail -1
(cd rd && echo y > y && git add y && git commit -qm y && git push -q origin main >../rd.log 2>&1); RC=$?
check "read token: clone works, push refused with 403" '[ -d rd/.git ] && [ $RC -ne 0 ] && grep -q 403 rd.log'
api $NS revokeToken $R $RID >/dev/null
check "revoked token: refused" '! git ls-remote "$(url $RD $R)" >/dev/null 2>&1'
OUT=$(api $NS createToken $R write 5)
check "ttl below 60 s: INVALID_TTL" 'echo "$OUT" | grep -q INVALID_TTL'

echo "== events: a watcher sees the API commit and a git push"
watch() { podman exec -w /w/packages/rivet $C npx tsx scripts/watch.ts $NS/$R-fork 1 > $1 2>&1; }
watch ev.log & WP=$!
sleep 4
api $NS/$R-fork commit '{"changes":{"ev.txt":"x"},"message":"for the watcher"}' >/dev/null
wait $WP
check "branchMoved event received with the new commit" 'grep -q "branchMoved" ev.log && grep -q "$(git ls-remote "$(url $FT $R-fork)" refs/heads/main | cut -f1)" ev.log'
watch ev2.log & WP=$!
sleep 4
(cd f1 && git pull -q origin main && echo pushed > pushed.txt && git add -A && git commit -qm "for the watcher, by git" && git push -q origin main 2>&1 | tail -1)
wait $WP
check "branchMoved event received for a git push" 'grep -q "\"from\":\"$(git -C f1 rev-parse HEAD~1)\"" ev2.log && grep -q "$(git -C f1 rev-parse HEAD)" ev2.log'
OUT=$(api $NS get $R-fork)
check "get shows when a push last moved the repo" 'echo "$OUT" | grep -q "\"lastPushAt\": \"20"'
GOT=$(echo "$OUT" | field lastPushAt); LISTED=$(api $NS list '{"limit":200}' | tr -d '\n ' | grep -o "\"name\":\"$R-fork\"[^}]*" | sed -n 's/.*"lastPushAt":"\([^"]*\)".*/\1/p')
check "list gives the same lastPushAt as get" '[ -n "$GOT" ] && [ "$GOT" = "$LISTED" ]'

echo "== crash: the server is SIGKILLed in the middle of a push"
CR=$R-crash; OUT=$(api $NS create $CR); CT=$(echo "$OUT" | field token)
git init -q -b main crash && (cd crash && echo base > base && git add -A && git commit -qm base && git push -q "$(url $CT $CR)" main)
BASE=$(git -C crash rev-parse HEAD)
# 60 MB: under the 64 MiB push limit, over several 8 MiB object batches.
(cd crash && for i in $(seq 1 300); do head -c 200000 /dev/urandom > f$i; done && git add -A && git commit -qm big)
api $NS/$CR armPause >/dev/null
(cd crash && git push -q "$(url $CT $CR)" main >../crash.log 2>&1) & PP=$!
for i in $(seq 1 300); do podman logs --since 60s $C 2>&1 | grep -q 'msg="PAUSED after a batch"' && break; sleep 0.1; done
check "the push stopped at the hook (objects written, refs not yet)" 'podman logs --since 60s $C 2>&1 | grep -q "msg=\"PAUSED after a batch\""'
podman kill -s KILL $C >/dev/null; wait $PP; PRC=$?
podman start $C >/dev/null; wait_up
check "the killed push failed for the client" '[ $PRC -ne 0 ]'
OUT=$(api $NS/$CR info)
echo "   after restart: $(echo "$OUT" | field objects) objects stored (the push's first batch stayed, unreferenced)"
check "after restart the branch is where it was before the push" '[ "$(git ls-remote "$(url $CT $CR)" refs/heads/main | cut -f1)" = "$BASE" ]'
git clone -q "$(url $CT $CR)" crash-clone 2>&1 | tail -1
check "after restart a clone passes git fsck --strict" 'git -C crash-clone fsck --full --strict >/dev/null 2>&1 && [ "$(git -C crash-clone rev-parse HEAD)" = "$BASE" ]'
check "the repo woke with an unfinished push and scheduled a gc" 'echo "$OUT" | grep -q "\"gcAt\": [0-9]"'
OUT=$(api $NS/$CR gc); echo "   gc: $(echo "$OUT" | tr -d '\n ')"
OUT=$(api $NS/$CR info)
check "gc removed the killed push's objects (3 left: base's commit, tree, blob)" '[ "$(echo "$OUT" | field objects)" = 3 ]'
git clone -q "$(url $CT $CR)" crash-gc 2>&1 | tail -1
check "after gc the repo clones and passes git fsck --strict" 'git -C crash-gc fsck --full --strict >/dev/null 2>&1 && [ "$(git -C crash-gc rev-parse HEAD)" = "$BASE" ]'
(cd crash && git push -q "$(url $CT $CR)" main 2>&1 | tail -1)
check "the same push, retried, succeeds" '[ "$(git ls-remote "$(url $CT $CR)" refs/heads/main | cut -f1)" = "$(git -C crash rev-parse HEAD)" ]'

# Liveness: clones keep the lock shared, yet gc gets its turn. The clones fetch main, which gc keeps,
# so whether gc waits for a fetch is not shown here: gc.test.ts and reads.test.ts show that.
echo "== gc while clones keep coming: it waits its turn, then runs whole"
GR=$R-busy; OUT=$(api $NS create $GR); GT=$(echo "$OUT" | field token)
git init -q -b main busy && (cd busy && echo a > a && git add -A && git commit -qm a && git checkout -qb gone && echo g > g && git add -A && git commit -qm gone \
  && git push -q "$(url $GT $GR)" main gone 2>&1 | tail -1 && git push -q "$(url $GT $GR)" :gone 2>&1 | tail -1)
( for i in $(seq 1 40); do git clone -q "$(url $GT $GR)" busy-c$i 2>/dev/null & if (( i % 4 == 0 )); then wait; fi; done; wait ) & BP=$!
sleep 1
OUT=$(api $NS/$GR gc); wait $BP; echo "   gc: $(echo "$OUT" | tr -d '\n ')"
check "a gc among 40 clones collects the deleted branch (its commit, tree and blob)" 'echo "$OUT" | grep -q "\"deleted\": 3"'
check "every one of the 40 clones is whole" '[ "$(ls -d busy-c* | wc -l)" = 40 ] && for d in busy-c*; do git -C $d fsck --full --strict >/dev/null 2>&1 || echo bad; done | (! grep -q bad)'

# gc's marking (format/marked.ts, through the Rust under rust or both, as the first
# line says): what only a tag reaches, or only a subdirectory, survives a gc that deletes a branch.
echo "== gc keeps what only a tag or a subdirectory reaches"
KR=$R-keep; OUT=$(api $NS create $KR); KT=$(echo "$OUT" | field token)
git init -q -b main keep && (cd keep && mkdir -p deep/er && echo only > deep/er/only && echo a > a && git add -A && git commit -qm a \
  && git checkout -qb tagged && echo t > tagged.txt && git add -A && git commit -qm tagged && git tag -a keep -m keep && git checkout -q main \
  && git tag -a a-tree -m a-tree "$(git mktree </dev/null)" && git tag -a a-blob -m a-blob "$(echo only-a-tag | git hash-object -w --stdin)" \
  && git checkout -qb gone && echo g > g && git add -A && git commit -qm gone && git checkout -q main \
  && git push -q "$(url $KT $KR)" main tagged gone keep a-tree a-blob 2>&1 | tail -1 && git push -q "$(url $KT $KR)" :tagged :gone 2>&1 | tail -1)
git clone -q "$(url $KT $KR)" keep-before 2>&1 | tail -1
OUT=$(api $NS/$KR gc); echo "   gc: $(echo "$OUT" | tr -d '\n ')"
check "gc deletes the deleted branch's commit, tree and file, and nothing a tag reaches" 'echo "$OUT" | grep -q "\"deleted\": 3"'
git clone -q "$(url $KT $KR)" keep-after 2>&1 | tail -1
check "after gc, a commit only a tag reaches, and its file, are whole" '[ "$(git -C keep-after rev-parse keep^{commit})" = "$(git -C keep rev-parse tagged)" ] && [ "$(git -C keep-after cat-file blob keep^{commit}:tagged.txt)" = t ]'
check "after gc, a tag of a tree and a tag of a blob keep their objects" '[ "$(git -C keep-after cat-file -t a-tree^{})" = tree ] && [ "$(git -C keep-after cat-file blob a-blob^{})" = only-a-tag ]'
check "after gc, a file only a subdirectory names is there" '[ "$(git -C keep-after cat-file blob main:deep/er/only)" = only ]'
check "after gc, a clone passes git fsck --full --strict" 'git -C keep-after fsck --full --strict >/dev/null 2>&1'
check "after gc, the deleted branches are absent from a listing that holds main" 'git ls-remote "$(url $KT $KR)" > keep-refs.txt && grep -q refs/heads/main keep-refs.txt && ! grep -q -e refs/heads/gone -e refs/heads/tagged keep-refs.txt'
(cd keep && echo b > b && git add -A && git commit -qm b && git push -q "$(url $KT $KR)" main 2>&1 | tail -1)
git -C keep-before fetch -q origin 2>&1 | tail -1
check "a fetch after the gc, into a clone made before it, brings the new commit and still fscks" '[ "$(git -C keep-before rev-parse origin/main)" = "$(git -C keep rev-parse main)" ] && git -C keep-before fsck --full --strict >/dev/null 2>&1'

echo "== Cloudflare's limits and error codes"
LR=$R-lim; OUT=$(api $NS create $LR); LT=$(echo "$OUT" | field token)
git init -q -b main lim && (cd lim && echo a > a && git add a && git commit -qm a && git push -q "$(url $LT $LR)" main)
(cd lim && git checkout -qb big && head -c 34000000 /dev/urandom > big.bin && git add big.bin && git commit -qm big && git push "$(url $LT $LR)" big >../lim-file.log 2>&1); RC=$?
check "a file over 32 MiB: push refused with git's unpack error, no branch" '[ $RC -ne 0 ] && grep -q "per file" lim-file.log && git ls-remote "$(url $LT $LR)" > absent-refs.txt && ! grep -q refs/heads/big absent-refs.txt'
(cd lim && git checkout -q main && git checkout -qb huge && for i in 1 2 3; do head -c 25000000 /dev/urandom > h$i.bin; done && git add h?.bin && git commit -qm huge && git push "$(url $LT $LR)" huge >../lim-push.log 2>&1); RC=$?
check "a push over 64 MiB: refused with git's unpack error, no branch" '[ $RC -ne 0 ] && grep -q "over the limit of 64 MiB" lim-push.log && git ls-remote "$(url $LT $LR)" > absent-refs.txt && ! grep -q refs/heads/huge absent-refs.txt'
(cd lim && git checkout -q main && awk 'BEGIN { for (i = 1; i <= 50000; i++) { s = i "\n"; printf "blob\nmark :%d\ndata %d\n%s\n", i, length(s), s }
  printf "commit refs/heads/many\ncommitter t <t@t> 0 +0000\ndata 5\nmany\n\n"; for (i = 1; i <= 50000; i++) printf "M 100644 :%d f%d\n", i, i }' | git fast-import --quiet && git push "$(url $LT $LR)" many >../lim-many.log 2>&1); RC=$?
check "a push of 50,002 objects: refused with git's unpack error, no branch" '[ $RC -ne 0 ] && grep -q "over the limit of 50000" lim-many.log && git ls-remote "$(url $LT $LR)" > absent-refs.txt && ! grep -q refs/heads/many absent-refs.txt'
check "after the refused pushes the repo still clones and fscks" 'git clone -q "$(url $LT $LR)" lim-clone 2>/dev/null && git -C lim-clone fsck --full --strict >/dev/null 2>&1 && [ "$(git -C lim-clone rev-parse HEAD)" = "$(git -C lim rev-parse main)" ]'
OUT=$(api $NS create "$(printf "a%.0s" $(seq 64))"); OUT2=$(api $NS create .hidden)
check "names: 64 characters or a leading dot: INVALID_REPO_NAME (10101)" 'echo "$OUT" | grep -q "INVALID_REPO_NAME.*10101" && echo "$OUT2" | grep -q INVALID_REPO_NAME'
UC=My.Repo_$R; OUT=$(api $NS create $UC); UT=$(echo "$OUT" | field token)
check "names: letters of either case, digits, . _ - are accepted and git works" '[ -n "$UT" ] && git ls-remote "$(url $UT $UC)" >/dev/null 2>&1'
E1=$(api $NS create $R); E2=$(api $NS get nothing-here); E3=$(api $NS createToken $R write 5); E4=$(api $NS create $R-x '{"setDefaultBranch":"bad..name"}'); E5=$(api $NS create $R-y '{"colour":"red"}')
check "numeric codes: ALREADY_EXISTS 10201, NOT_FOUND 10200, INVALID_TTL 10103, INVALID_INPUT 10100" 'echo "$E1" | grep -q "ALREADY_EXISTS.*10201" && echo "$E2" | grep -q "NOT_FOUND.*10200" && echo "$E3" | grep -q "INVALID_TTL.*10103" && echo "$E4" | grep -q "INVALID_INPUT.*10100" && echo "$E5" | grep -q "INVALID_INPUT.*10100"'
OUT=$(TIMES=2 api $NS fork $R $R-twice)
check "two forks onto one name at once: one wins, the other FORK_IN_PROGRESS (10303)" '[ "$(echo "$OUT" | grep -c "\"token\"")" = 1 ] && echo "$OUT" | grep -q "FORK_IN_PROGRESS.*10303"'

echo "== hostile input: bounded in memory, refused before it is trusted"
# The grove process's peak memory (VmHWM) in MiB: a high-water mark, so it shows what a request cost at its worst.
hwm() { podman exec $C sh -c 'for p in /proc/[0-9]*; do [ "$p" = /proc/$$ ] && continue; case "$(tr "\0" " " < $p/cmdline 2>/dev/null)" in *preflight.cjs*) awk "/VmHWM/{print int(\$2/1024)}" $p/status; break;; esac; done'; }
STARTED=$(podman inspect -f '{{.State.StartedAt}}' $C); H0=$(hwm)
hostile bomb 3 > bomb.req; post $LT $LR receive-pack bomb.req > bomb.out; WHY=$(logline "push refused")
check "a blob whose header says 1 byte and whose stream makes 3 GiB: refused unread, the pusher told only that, the reason in the log" 'grep -aq "unpack the pack could not be stored" bomb.out && echo "$WHY" | grep -q "zlib stream makes more than the 1 bytes" && git ls-remote "$(url $LT $LR)" > absent-refs.txt && ! grep -q refs/heads/bomb absent-refs.txt'
hostile bases 10 > bases.req; post $LT $LR receive-pack bases.req > bases.out
check "10 delta bases of 30 MiB (300 MiB to hold at once) from a 300 KiB pack: refused at 256 MiB" 'grep -aq "unpack the pack.s delta bases need over 256 MiB held at once" bases.out'
hostile bases 100 > bases.req; post $LT $LR receive-pack bases.req > bases.out
# In the meter's words in every mode: the Rust's reader counts against what the meter has left.
check "100 of them (3 GB of objects from a 3 MiB pack): refused before resolving, at 1 GiB inflated in all" 'grep -aq "unpack the request inflates to over 1024 MiB" bases.out'
ZR=$R-thin; ZT=$(api $NS create $ZR | field token)
hostile zeros 20 0 > z0.req; post $ZT $ZR receive-pack z0.req > z0.out; hostile zeros 20 20 > z1.req; post $ZT $ZR receive-pack z1.req > z1.out; rm -f z?.req
hostile thin 40 > thin.req; post $ZT $ZR receive-pack thin.req > thin.out
check "40 thin deltas of 2 bytes on 32 MiB blobs the repo has ($(wc -c < thin.req) bytes): refused at 1 GiB inflated, each base charged before it is read" 'grep -aq "ok refs/heads/zeros0" z0.out && grep -aq "ok refs/heads/zeros20" z1.out && grep -aq "unpack the request inflates to over 1024 MiB" thin.out'
hostile empty-lines 64 > el.req; post $LT $LR receive-pack el.req -H "content-encoding: gzip" > el.out
check "64 MiB of empty pkt-lines gzipped to $(( $(wc -c < el.req) >> 10 )) KiB: refused at 1 MiB of ref updates, as they are read" 'grep -aq "unpack ref updates over 1024 KiB" el.out'
hostile empty-lines 8 > ef.req; post $LT $LR upload-pack ef.req -H "content-encoding: gzip" -H "git-protocol: version=2" > ef.out
check "a fetch of 8 MiB of empty pkt-lines: refused at 1,048,576 lines, as they are read" 'grep -aq "ERR upload-pack: over 1048576 pkt-lines" ef.out'
RQ=$(api $NS createToken $LR read 3600 | field plaintext)
hostile gzip-fetch 3 > gz.req
check "a fetch body that gunzips to 3 GiB, sent with a read token: 413" '[ "$(post $RQ $LR upload-pack gz.req -o /dev/null -w "%{http_code}" -H "content-encoding: gzip" -H "git-protocol: version=2")" = 413 ]'
echo "not gzip" > nogz.req
check "a body that isn't gzip: 400, for a fetch and a push" '[ "$(post $RQ $LR upload-pack nogz.req -o /dev/null -w "%{http_code}" -H "content-encoding: gzip")" = 400 ] && [ "$(post $LT $LR receive-pack nogz.req -o /dev/null -w "%{http_code}" -H "content-encoding: gzip")" = 400 ]'
# 700 MiB for one reader, the TypeScript's or the Rust's: chosen in commit fe78952
# (2026-11-17), which cites no run. The 13 runs e2e-result.txt has recorded since grew by 153 to
# 252 MiB: the first (commit 29dd732, 2026-11-17) by 252, from 377 MiB before the hostile requests
# to 629 after, the last (at a9f8032, commit 6029945, 2026-11-18) by 177, from 390 to 567; the
# bound leaves room above them. A Mac cannot reproduce
# it: crates/format-napi/scripts/hostile-memory.ts sends the same requests to a fresh process
# through Repository.receive, which grows by more (about 1,018 MiB under ts), so only its ratios
# between the modes carry over. Under both, the two read each request in turn, and the switch
# keeps every base the Rust's reading was given until the TypeScript's has read them too, and
# inflates each body the Rust hands on to compare it. On macOS (2026-11-19, three runs a mode, run
# twice) a process's peak grew by 1,017 to 1,019 MiB under ts, 728 to 889 under rust and 1,797 to
# 1,950 under both: at most 1.92 times the larger of the other two (1,950 / 1,017), and up to 2.3
# times in earlier runs. So under both the bound is 700 times 2.4: 1,680.
case $FORMAT in both) BOUND=1680 ;; *) BOUND=700 ;; esac
H1=$(hwm); echo "   grove's peak memory under $FORMAT: $H0 MiB before, $H1 MiB after, bound $BOUND MiB"
check "the server stayed up, and its peak memory grew by under $BOUND MiB ($FORMAT)" '[ "$(podman inspect -f "{{.State.StartedAt}}" $C)" = "$STARTED" ] && [ $(( H1 - H0 )) -lt $BOUND ]'
hostile dangling > dg.req; post $LT $LR receive-pack dg.req > dg.out
check "a branch at a commit whose tree is missing: refused, no branch" 'grep -aq "ng refs/heads/dangling missing tree 1111" dg.out && git ls-remote "$(url $LT $LR)" > absent-refs.txt && ! grep -q refs/heads/dangling absent-refs.txt'
hostile on-dangling > od.req; post $LT $LR receive-pack od.req > od.out
check "a whole commit whose parent is that refused one: refused too (the parent stayed in quarantine)" 'grep -aq "ng refs/heads/on-dangling missing tree 1111" od.out && git ls-remote "$(url $LT $LR)" > absent-refs.txt && ! grep -q on-dangling absent-refs.txt'
hostile blob-branch > bb.req; post $LT $LR receive-pack bb.req > bb.out
check "a branch at a blob: refused" 'grep -aq "ng refs/heads/blobby .* is a blob, not a commit" bb.out && git ls-remote "$(url $LT $LR)" > absent-refs.txt && ! grep -q blobby absent-refs.txt'
LMAIN=$(git -C lim rev-parse main)
hostile double-tree "$(git -C lim rev-parse main^{tree})" > dt.req; post $LT $LR receive-pack dt.req > dt.out
check "a commit with two tree lines (git reads the first, a missing one): refused as malformed, no branch" 'grep -aq "ng refs/heads/double commit .*: missing author line" dt.out && git ls-remote "$(url $LT $LR)" > absent-refs.txt && ! grep -q refs/heads/double absent-refs.txt'
DQ=$(grep -ao "commit [0-9a-f]\{40\}" dt.out | head -1 | cut -d" " -f2); hostile v2-fetch "$DQ" > dq.req; post $RQ $LR upload-pack dq.req -H "git-protocol: version=2" > dq.out
check "the refused commit can't be fetched by id, or read through the file API" 'grep -aq "ERR upload-pack: not our ref $DQ" dq.out && [ "$(api $NS/$LR readCommit $DQ)" = null ]'
hostile forward 8000 > fw8.req; post $LT $LR receive-pack fw8.req > fw8.out; FWD=$(logline "push stored" | logfield ms)
hostile reversed 8000 > rv.req; post $LT $LR receive-pack rv.req > rv.out; STORED=$(logline "push stored"); REV=$(echo "$STORED" | logfield ms)
echo "   8,000 ref-deltas stored: $FWD ms in pack order, $REV ms last first (storing 8,001 rows is most of either)"
check "8,000 ref-deltas sent last first: resolved in linear time (as fast as in order, within 1.5x)" 'grep -aq "ok refs/tags/reversed" rv.out && [ "$(echo "$STORED" | logfield objects)" = 8001 ] && [ $(( REV * 2 )) -lt $(( FWD * 3 )) ]'
for ref in refs/heads/a.lock/b refs/heads/x..y; do hostile refname $ref $LMAIN > rn.req; post $LT $LR receive-pack rn.req >> rn.out; done
(cd lim && git push "$(url $LT $LR)" main:refs/heads/main/child > ../rn-git.log 2>&1)
check "ref names git refuses (a.lock/b, x..y), and a branch under an existing one (main/child): refused" '[ "$(grep -ac "invalid ref name" rn.out)" = 2 ] && grep -q "conflicts with refs/heads/main" rn-git.log && git ls-remote "$(url $LT $LR)" > absent-refs.txt && ! grep -q "a.lock\|main/child" absent-refs.txt'
hostile junk $LMAIN > jk.req; post $LT $LR receive-pack jk.req > jk.out; WHY=$(logline "push refused")
check "a pack with bytes after its last entry: refused, as git's index-pack does, no branch; the reason in the log" 'grep -aq "unpack the pack could not be stored" jk.out && echo "$WHY" | grep -q "pack has junk at the end" && git ls-remote "$(url $LT $LR)" > absent-refs.txt && ! grep -q refs/heads/junk absent-refs.txt'
hostile bad-pkt > bp.req; post $RQ $LR upload-pack bp.req -H "git-protocol: version=2" > bp.out
check "a pkt-line length of 00zz: git's ERR, not read as a flush" 'grep -aq "ERR upload-pack: bad pkt-line length" bp.out'
hostile extra-blob $LMAIN > xb.req; post $LT $LR receive-pack xb.req > xb.out; OUT=$(api $NS/$LR info)
check "a push that lands but brings an object no ref reaches schedules a gc" 'grep -aq "ok refs/heads/extra" xb.out && echo "$OUT" | grep -q "\"gcAt\": [0-9]"'
check "after the hostile pushes the repo still clones and fscks" 'rm -rf lim-clone && git clone -q "$(url $LT $LR)" lim-clone 2>/dev/null && git -C lim-clone fsck --full --strict >/dev/null 2>&1'
rm -f bomb.req bases.req gz.req rv.req fw8.req

echo "== fetch negotiation: bounded, and acknowledging only what refs reach"
# grove's VmRSS now, and its peak since the last reset_peak (clear_refs 5 resets VmHWM).
grove_pid() { podman exec $C sh -c 'for p in /proc/[0-9]*; do [ "$p" = /proc/$$ ] && continue; case "$(tr "\0" " " < $p/cmdline 2>/dev/null)" in *preflight.cjs*) echo ${p#/proc/}; break;; esac; done'; }
reset_peak() { podman exec $C sh -c "echo 5 > /proc/$(grove_pid)/clear_refs"; podman exec $C awk '/VmRSS/{print int($2/1024)}' /proc/$(grove_pid)/status; }
NG=$R-neg; NGT=$(api $NS create $NG | field token); NGR=$(api $NS createToken $NG read 3600 | field plaintext)
git init -q -b main neg && (cd neg && echo base > base && git add -A && git commit -qm base && git push -q "$(url $NGT $NG)" main && for b in 1 2; do for i in $(seq 1 50); do head -c 1048576 /dev/urandom > big$b-$i; done; git add -A && git commit -qm "big $b" && git push -q "$(url $NGT $NG)" main 2>&1 | tail -1; done)
NMAIN=$(git -C neg rev-parse main); NFIRST=$(git -C neg rev-parse main~2); BLOBS=$(git -C neg ls-tree main | awk '/big/{print $3}' | paste -sd, -)
# 400 distinct ids: the 100 blobs, then 300 ids of nothing; a real commit of main last, past the first 256.
FAKE=$(for i in $(seq 1 300); do printf '%040x\n' $i; done | paste -sd, -)
hostile haves $NMAIN 150000 "$BLOBS,$FAKE" $NFIRST > hv.req
R0=$(reset_peak); NEG0=$R0; post $NGR $NG upload-pack hv.req -H "git-protocol: version=2" > hv.out; P1=$(hwm)
echo "   150,000 haves naming 100 blobs of 1 MiB and 300 ids of nothing ($(( $(wc -c < hv.req) >> 10 )) KiB): grove $R0 MiB before, peak $P1 MiB during"
check "a read token's fetch whose haves name 100 MiB of blobs: nothing acknowledged, and grove's peak grew by under 64 MiB" 'grep -aq "0008NAK" hv.out && ! grep -aq "ACK" hv.out && [ $(( P1 - R0 )) -lt 64 ]'
check "a have past the first 256 is ignored (a real commit of main, sent last: NAK)" 'grep -aq "0008NAK" hv.out'
hostile haves $NMAIN 0 x $NFIRST > hv1.req; R0=$(reset_peak); post $NGR $NG upload-pack hv1.req -H "git-protocol: version=2" -o hv1.out; P1=$(hwm)
echo "   a fetch sending 100 MiB of blobs: grove $R0 MiB before ($NEG0 before the request ahead of it), peak $P1 MiB during (RivetKit holds what it hasn't sent yet)"
# grove reads the pack's objects 8 MiB at a time (it read up to 400 at once before, here all 100 MiB);
# RivetKit 3.1.1's response stream holds what hasn't been sent on yet, up to the whole pack.
# The growth is over the larger of the two readings before: between the two requests the process
# sometimes hands memory back (293 MiB before, where sixteen runs had 361 to 476, with the same
# peak, 482 in a range of 471 to 511), and a peak that only takes that back is no growth.
BASE=$(( R0 > NEG0 ? R0 : NEG0 ))
check "the same commit as the only have: acknowledged, and the 100 MiB pack it gets grows grove's peak by under 160 MiB" 'grep -aq "ACK $NFIRST" hv1.out && [ $(( P1 - BASE )) -lt 160 ]'
GONE=$(api $NS/$NG commit '{"branch":"gone","changes":{"g":"g"},"message":"soon unreachable"}' | field commit); api $NS/$NG updateRefs "[{\"name\":\"refs/heads/gone\",\"expect\":\"$GONE\",\"to\":null}]" >/dev/null
hostile double-tree "$(git -C neg rev-parse main^{tree})" > ndt.req; post $NGT $NG receive-pack ndt.req > ndt.out; NDQ=$(grep -ao "commit [0-9a-f]\{40\}" ndt.out | head -1 | cut -d" " -f2)
hostile haves $NMAIN 0 x $GONE > hg.req; post $NGR $NG upload-pack hg.req -H "git-protocol: version=2" > hg.out
hostile haves $NMAIN 0 x $NDQ > hq.req; post $NGR $NG upload-pack hq.req -H "git-protocol: version=2" > hq.out
check "a have of a deleted branch's commit, or of a refused push's: not acknowledged" '[ -n "$GONE" ] && [ -n "$NDQ" ] && grep -aq "0008NAK" hg.out && grep -aq "0008NAK" hq.out'
rm -f hv.req hv1.out

echo "== a tree naming one subtree twice at every level: 31 trees, 2^30 paths"
DG=$R-dag; DGT=$(api $NS create $DG | field token)
hostile dag 30 > dag.req; post $DGT $DG receive-pack dag.req > dag.out; DAGC=$(git ls-remote "$(url $DGT $DG)" refs/heads/dag | cut -f1)
S=$(date +%s%N)
DC=$(api $NS/$DG commit '{"branch":"dag","changes":{"note.txt":"x"},"message":"an unrelated file"}' | field commit)
OUT=$(api $NS/$DG diff "$DAGC" "$DC")
PC=$(api $NS/$DG commit '{"branch":"plain","changes":{"f":"x"},"message":"plain"}' | field commit); OUT2=$(api $NS/$DG diff "$PC" "$DC")
MS=$(( ($(date +%s%N) - S) / 1000000 )); echo "   a commit and two diffs over it: $MS ms"
check "the push lands: git accepts such trees" 'grep -aq "ok refs/heads/dag" dag.out && git clone -q --bare "$(url $DGT $DG)" dagb 2>/dev/null && git -C dagb fsck --strict >/dev/null 2>&1'
check "a file-API commit beside it rewrites only the root, and its diff is the one file" '[ ${#DC} -eq 40 ] && [ "$(echo "$OUT" | grep -c "\"path\"")" = 1 ] && echo "$OUT" | grep -q "note.txt"'
check "a diff that would list 2^30 paths: INVALID_INPUT at 262,144 entries, at once (all three under 10 s)" 'echo "$OUT2" | grep -q "INVALID_INPUT.*262144" && [ $MS -lt 10000 ]'

echo "== a .gitmodules git refuses (receive.fsckObjects), grove refuses too"
GM=$R-gm; GMT=$(api $NS create $GM | field token)
git init -q -b main gm && (cd gm && printf '[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n' > .gitmodules && echo a > a && git add -A && git commit -qm gm)
git init -q --bare gm-strict.git && git -C gm-strict.git config receive.fsckObjects true
(cd gm && git push -q ../gm-strict.git main > ../gm-git.log 2>&1); GRC=$?
(cd gm && git push -q "$(url $GMT $GM)" main > ../gm-grove.log 2>&1); RC=$?
OUT=$(api $NS/$GM commit '{"changes":{".gitmodules":"[submodule \"x\"]\n\turl = --upload-pack=touch /tmp/pwned\n"},"message":"m"}')
check "a submodule named ../../hooks: git refuses the push (gitmodulesName), grove too; no branch" '[ $GRC -ne 0 ] && grep -q gitmodulesName gm-git.log && [ $RC -ne 0 ] && grep -q "disallowed submodule name" gm-grove.log && git ls-remote "$(url $GMT $GM)" > absent-refs.txt && ! grep -q refs/heads/main absent-refs.txt'
check "a file-API commit of a .gitmodules whose url is an option: INVALID_INPUT, nothing moves" 'echo "$OUT" | grep -q "INVALID_INPUT" && echo "$OUT" | grep -q "disallowed submodule url" && git ls-remote "$(url $GMT $GM)" > absent-refs.txt && ! grep -q refs/heads/main absent-refs.txt'
git init -q -b main gma && (cd gma && mkdir sub && cp ../gm/.gitmodules . && cp .gitmodules sub/.gitattributes && git add -A && git commit -qm "one blob, two names")
git init -q --bare gma-strict.git && git -C gma-strict.git config receive.fsckObjects true
(cd gma && git push -q ../gma-strict.git main > ../gma-git.log 2>&1); GRC=$?
(cd gma && git push -q "$(url $GMT $GM)" main:refs/heads/alias > ../gma-grove.log 2>&1); RC=$?
check "the same blob as .gitmodules and as sub/.gitattributes: git refuses the push (gitmodulesName), grove too; no branch" '[ $GRC -ne 0 ] && grep -q gitmodulesName gma-git.log && [ $RC -ne 0 ] && grep -q "disallowed submodule name" gma-grove.log && git ls-remote "$(url $GMT $GM)" > absent-refs.txt && ! grep -q refs/heads/alias absent-refs.txt'
OUT=$(api $NS/$GM commit '{"branch":"plain","changes":{"notes.txt":"[submodule \"../../hooks\"]\n\tpath = x\n"},"message":"a plain file"}')
OUT2=$(api $NS/$GM commit '{"branch":"plain","changes":{".gitmodules":"[submodule \"../../hooks\"]\n\tpath = x\n"},"message":"the same blob as .gitmodules"}')
check "a blob committed as a plain file, then as .gitmodules: the second commit is refused, the branch stays" '[ -n "$(echo "$OUT" | field commit)" ] && echo "$OUT2" | grep -q "disallowed submodule name" && [ "$(git ls-remote "$(url $GMT $GM)" refs/heads/plain | cut -f1)" = "$(echo "$OUT" | field commit)" ]'
# A .gitmodules git refuses, pushed in two steps: the commit and its tree, then the blob alone.
# The first is refused for the missing blob, and must keep no verdict on it, or the second would
# find the blob judged and land it unread (bedd3fc). Each push is a request of one command and a
# pack of the objects listed, which git pack-objects packs as they are, none of what they name.
GM2=$R-gm2; GM2T=$(api $NS create $GM2 | field token)
git init -q -b main gm2 && (cd gm2 && printf '[submodule "../../hooks"]\n\tpath = x\n\turl = https://example.com/x\n' > .gitmodules && git add -A && git commit -qm gm2)
GM2C=$(git -C gm2 rev-parse HEAD); GM2B=$(git -C gm2 rev-parse HEAD:.gitmodules)
pushreq() { local line="0000000000000000000000000000000000000000 $GM2C refs/heads/$1"; shift; printf '%04x%s\0report-status\n0000' $(( ${#line} + 19 )) "$line"; printf '%s\n' "$@" | git -C gm2 pack-objects --stdout -q; }
pushreq step1 "$GM2C" "$(git -C gm2 rev-parse HEAD^{tree})" > gm2a.req; post $GM2T $GM2 receive-pack gm2a.req > gm2a.out
pushreq step2 "$GM2B" > gm2b.req; post $GM2T $GM2 receive-pack gm2b.req > gm2b.out
check "a .gitmodules pushed in two steps, its tree first: refused for the missing blob, no branch" 'grep -aq "ng refs/heads/step1 missing blob $GM2B" gm2a.out && git ls-remote "$(url $GM2T $GM2)" > absent-refs.txt && ! grep -q refs/heads/step1 absent-refs.txt'
# The TypeScript names the submodule after the problem; the Rust (and both, which tells the Rust's) stops before it.
case $FORMAT in ts) GM2WHY="disallowed submodule name: \.\./\.\./hooks" ;; *) GM2WHY="disallowed submodule name" ;; esac
check "and its blob after, alone: read and refused ($FORMAT's words), no branch" 'grep -aq "ng refs/heads/step2 blob $GM2B: $GM2WHY$" gm2b.out && git ls-remote "$(url $GM2T $GM2)" > absent-refs.txt && ! grep -q refs/heads/step2 absent-refs.txt'
# As [path, content] pairs: RivetKit's CBOR (cbor-x) loses an object key named __proto__ on the way.
OUT=$(api $NS/$GM commit '{"branch":"proto","changes":[["__proto__","hello"]],"message":"a file named __proto__"}'); OUT2=$(api $NS/$GM read proto __proto__)
check "a file named __proto__ through the file API, as a [path, content] pair, is written like any other" '[ -n "$(echo "$OUT" | field commit)" ] && [ "$OUT2" = hello ]'

echo "== Cloudflare's reads (log, readCommit, readTree, readBlob, readFile, info), each against git"
# cfread.py <what> <result.json> <git args>: a read's result against git's own answer, in the repo here.
cat > "$W/cfread.py" <<'PY'
import json, subprocess, sys
what, path, *rest = sys.argv[1:]
got = json.load(open(path))
git = lambda *a: subprocess.run(["git", *a], capture_output=True, check=True).stdout
TYPES = {"40000": "tree", "100644": "blob", "100755": "exec", "120000": "symlink", "160000": "gitlink"}
def commit(oid):
    f = git("log", "-1", "--format=%T%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct", oid).decode().rstrip("\n").split("\0")
    body = git("cat-file", "commit", oid).split(b"\n\n", 1)[1].decode()
    return {"hash": oid, "treeHash": f[0], "message": body[:-1] if body.endswith("\n") else body,
            "author": {"name": f[2], "email": f[3]}, "committer": {"name": f[5], "email": f[6]},
            "parents": f[1].split(), "authoredAt": int(f[4]), "committedAt": int(f[7])}
if what == "commit":
    want = commit(rest[0])
elif what == "log":
    want = [commit(h) for h in git("log", "--first-parent", "--format=%H", *rest).decode().split()]
elif what == "tree":
    want = []
    for line in git("ls-tree", "-z", rest[0]).split(b"\0")[:-1]:
        meta, name = line.split(b"\t", 1)
        mode, _, oid = meta.decode().split()
        mode = mode.lstrip("0")
        want.append({"name": name.decode(), "mode": mode, "hash": oid, "type": TYPES[mode]})
if got != want:
    print("   got:  " + json.dumps(got)[:400] + "\n   want: " + json.dumps(want)[:400])
    sys.exit(1)
PY
cfread() { (cd "$W/cfr" && python3 "$W/cfread.py" "$@"); }
# has <text> <pattern>...: every pattern is in the text.
has() { local t=$1 p; shift; for p in "$@"; do echo "$t" | grep -q "$p" || return 1; done; }
RR=$R-reads; OUT=$(api $NS create $RR); RRT=$(echo "$OUT" | field token)
check "create's result is Cloudflare's: no tokenExpiresAt" '[ -n "$RRT" ] && ! echo "$OUT" | grep -q tokenExpiresAt'
git init -q -b main cfr && cd cfr
# 1,100 commits of history at once, then the rest by hand.
awk 'BEGIN { for (i = 1; i <= 1100; i++) printf "commit refs/heads/main\ncommitter t <t@t> %d +0000\ndata 2\nc\nM 100644 inline n\ndata %d\n%d\n\n", 1700000000 + i, length(i "") + 1, i }' | git fast-import --quiet && git checkout -q -f main
mkdir -p dir/sub && echo inner > dir/sub/f && head -c 5000 /dev/urandom > blob.bin && printf '#!/bin/sh\n' > run.sh && chmod +x run.sh && ln -s dir/sub/f link
printf '<!doctype html><script>alert(1)</script>\n' > page.html && printf '' > empty
git add -A && git update-index --add --cacheinfo 160000,"$(git rev-parse HEAD~5)",module
printf 'every mode\n\nits message ends in two newlines\n\n' > msg
GIT_AUTHOR_NAME="Zoë Ünïcode" GIT_AUTHOR_EMAIL="zoë@例え.jp" GIT_COMMITTER_NAME="Jürgen 测试" GIT_AUTHOR_DATE="1700005000 +0530" git commit -q --cleanup=verbatim -F msg
git checkout -qb team/feature && echo f > dir/feature.txt && git add -A && git commit -qm feature
git checkout -q main && echo m > main.txt && git add -A && git commit -qm "on main" && git merge -q --no-ff team/feature -m "merge team/feature"
git tag -a v2 -m "annotated" && git checkout -qb side main~1 && echo s > side.txt && git add -A && git commit -qm side && git checkout -q main
git push -q "$(url $RRT $RR)" main team/feature side --tags 2>&1 | tail -1
MERGE=$(git rev-parse main); MODES=$(git rev-parse main~2); SIDE=$(git rev-parse side); cd "$W"
api $NS/$RR artifactsLog > l1.json; api $NS/$RR artifactsLog '{"ref":"team/feature","offset":10,"limit":5}' > l2.json; api $NS/$RR artifactsLog '{"limit":5000}' > l3.json
check "log: 50 first parents of HEAD by default, each as git reads it" '[ "$(grep -c "^    \"hash\"" l1.json)" = 50 ] && cfread log "$W/l1.json" -n 50 main'
check "log of a branch named team/feature with offset 10 and limit 5; a limit of 5000 gives 1000" 'cfread log "$W/l2.json" --skip 10 -n 5 team/feature && [ "$(grep -c "^    \"hash\"" l3.json)" = 1000 ] && cfread log "$W/l3.json" -n 1000 main'
OUT=$(api $NS/$RR artifactsLog '{"ref":"v2","limit":1}'); OUT2=$(api $NS/$RR artifactsLog '{"ref":"nothing"}'); OUT3=$(api $NS/$RR artifactsLog "{\"ref\":\"$(printf 'f%.0s' $(seq 40))\"}")
check "log of an annotated tag starts at its commit; a ref or commit that doesn't resolve gives []" 'echo "$OUT" | grep -q "\"hash\": \"$MERGE\"" && [ "$OUT2" = "[]" ] && [ "$OUT3" = "[]" ]'
api $NS/$RR artifactsReadCommit $MERGE > c1.json; api $NS/$RR artifactsReadCommit $MODES > c2.json
check "readCommit of a merge: both parents in order, tree, identities, Unix seconds, message, as git reads them" 'cfread commit "$W/c1.json" $MERGE && grep -q "\"parents\": \[" c1.json'
check "readCommit: Unicode names and emails, a +0530 date, and of a message ending in two newlines only one removed" 'cfread commit "$W/c2.json" $MODES && grep -q "two newlines\\\\n\"" c2.json && grep -q "Zoë Ünïcode" c2.json'
api $NS/$RR artifactsReadTree "$(git -C cfr rev-parse $MODES^{tree})" > t1.json
check "readTree: the entries as git ls-tree lists them, each of the five types, a tree's mode 40000" 'cfread tree "$W/t1.json" $MODES^{tree} && has "$(cat t1.json)" "\"type\": \"tree\"" "\"type\": \"blob\"" "\"type\": \"symlink\"" "\"type\": \"gitlink\"" "\"type\": \"exec\"" "\"mode\": \"40000\""'
BLOB=$(git -C cfr rev-parse $MODES:blob.bin)
check "readBlob: the bytes of a binary blob, as git cat-file gives them" 'B64=1 api $NS/$RR artifactsReadBlob $BLOB | base64 -d | cmp -s - <(git -C cfr cat-file blob $BLOB)'
readfile() { api $NS/$RR artifactsReadFile "{\"ref\":\"$1\",\"path\":\"$2\"}"; }
check "readFile: a nested file on a branch with a / in its name, its bytes and text/plain" 'readfile team/feature dir/feature.txt | grep -q "\"type\": \"text/plain;charset=utf-8\"" && [ "$(readfile team/feature dir/feature.txt | sed -n "s/.*\"bytes\": \"\(.*\)\".*/\1/p" | base64 -d)" = f ]'
check "readFile: binary is application/octet-stream; HTML and an empty file are text/plain; by tag and by commit id" 'readfile v2 blob.bin | grep -q octet-stream && readfile $MERGE page.html | grep -q "text/plain" && readfile main empty | grep -q "text/plain" && [ "$(readfile v2 blob.bin | sed -n "s/.*\"bytes\": \"\(.*\)\".*/\1/p" | base64 -d | cmp - cfr/blob.bin && echo same)" = same ]'
check "readFile: a directory, a submodule, a missing path, a missing ref: null" '[ "$(readfile main dir)" = null ] && [ "$(readfile main module)" = null ] && [ "$(readfile main nope.txt)" = null ] && [ "$(readfile nothing README)" = null ]'
TREE=$(git -C cfr rev-parse $MERGE^{tree}); NONE=$(printf '0%.0s' $(seq 39))1
W1=$(api $NS/$RR artifactsReadCommit $TREE); W2=$(api $NS/$RR artifactsReadTree $MERGE)
check "a missing object: null for readCommit, readTree and readBlob; one of another type: INTERNAL_ERROR (10400) for readCommit and readTree, null for readBlob" '[ "$(api $NS/$RR artifactsReadCommit $NONE)" = null ] && [ "$(api $NS/$RR artifactsReadTree $NONE)" = null ] && [ "$(api $NS/$RR artifactsReadBlob $NONE)" = null ] && [ "$(echo "$W1$W2" | grep -o "INTERNAL_ERROR[^}]*10400" | wc -l)" = 2 ] && [ "$(api $NS/$RR artifactsReadBlob $TREE)" = null ]'
E1=$(api $NS/$RR artifactsReadCommit "$(echo $MERGE | tr a-f A-F)"); E2=$(api $NS/$RR artifactsReadTree abc); E3=$(api $NS/$RR artifactsReadFile '{"ref":"main","path":""}'); E4=$(api $NS/$RR artifactsLog '{"limit":-1}')
check "a malformed hash, an empty path, a negative limit: INVALID_INPUT (10100)" '[ "$(echo "$E1$E2$E3$E4" | grep -o "INVALID_INPUT[^}]*10100" | wc -l)" = 4 ]'
cd cfr && echo refused > refused.txt && git add -A && git commit -qm refused && git push "$(url $RRT $RR)" HEAD:refs/heads/main/child > ../rf.log 2>&1; RF=$(git rev-parse HEAD); RFB=$(git rev-parse HEAD:refused.txt); RFT=$(git rev-parse "HEAD^{tree}"); git reset -q --hard $MERGE; cd "$W"
check "a refused push's commit, tree and blob (stored, in quarantine) stay hidden from readCommit, readTree, readBlob and readFile" 'grep -q "conflicts with refs/heads/main" rf.log && [ "$(api $NS/$RR artifactsReadCommit $RF)" = null ] && [ "$(api $NS/$RR artifactsReadTree $RFT)" = null ] && [ "$(api $NS/$RR artifactsReadBlob $RFB)" = null ] && [ "$(readfile $RF refused.txt)" = null ]'
FRT=$(api $NS fork $RR $RR-fork | field token)
check "a fork that kept only main can't read the dropped branch's commit; its source can" '[ -n "$FRT" ] && [ "$(api $NS/$RR-fork artifactsReadCommit $SIDE)" = null ] && api $NS/$RR artifactsReadCommit $SIDE | grep -q "\"hash\": \"$SIDE\""'
OLD=$(api $NS repoId $RR | tr -d '"'); OUT=$(api $NS info $RR $OLD)
check "info: a fresh lookup with Cloudflare's fields, lastPushAt set by the push" 'has "$OUT" "\"id\":" "\"name\":" "\"description\":" "\"defaultBranch\":" "\"createdAt\":" "\"updatedAt\":" "\"lastPushAt\":" "\"source\":" "\"readOnly\":" "\"remote\":" && echo "$OUT" | grep -q "\"id\": \"$OLD\"" && ! echo "$OUT" | grep -q "\"lastPushAt\": null"'
api $NS delete $RR >/dev/null; RRT=$(api $NS create $RR | field token); NEW=$(api $NS repoId $RR | tr -d '"')
cd cfr && git checkout -q --orphan fresh && git rm -rqf . && echo new > new.txt && git add -A && git commit -qm "the new repo" && git push -q "$(url $RRT $RR)" fresh:main 2>&1 | tail -1; FRESH=$(git rev-parse HEAD); git checkout -q main; cd "$W"
OUT=$(api $NS/$RR@$OLD artifactsReadCommit $FRESH); OUT2=$(api $NS info $RR $OLD); OUT3=$(api $NS/$RR@$NEW artifactsReadCommit $FRESH)
check "a handle read before a delete reaches no repo made later under its name: its reads and its info fail; the new one's work" '[ "$OLD" != "$NEW" ] && echo "$OUT" | grep -q "\"error\"" && ! echo "$OUT" | grep -q "$FRESH\"," && echo "$OUT2" | grep -q NOT_FOUND && echo "$OUT3" | grep -q "\"hash\": \"$FRESH\""'
api $NS delete $RR-fork >/dev/null; rm -rf cfr

echo "== list and delete"
OUT=$(api $NS list)
check "list shows the repo and its forks" 'echo "$OUT" | grep -q "\"$R\"" && echo "$OUT" | grep -q "\"$R-fork\""'
api $NS delete $R-ro >/dev/null
OUT=$(api $NS get $R-ro)
check "deleted repo: NOT_FOUND" 'echo "$OUT" | grep -q NOT_FOUND'
check "deleted repo: git refused" '! git ls-remote "$(url $RT $R-ro)" >/dev/null 2>&1'
NT=$(api $NS fork $R $R-ro | field token)
check "a fork into a deleted repo's name has the source's history; the old token stays refused" '[ -n "$NT" ] && [ "$(git ls-remote "$(url $NT $R-ro)" refs/heads/main | cut -f1)" = "$(git ls-remote "$(url $T $R)" refs/heads/main | cut -f1)" ] && ! git ls-remote "$(url $RT $R-ro)" >/dev/null 2>&1'

if [ "${BIG:-0}" = 1 ]; then
  echo "== a real repository: expressjs/express"
  [ -d /root/grove-work/express ] || git clone -q --bare https://github.com/expressjs/express.git /root/grove-work/express
  OUT=$(api $NS create $R-express); ET=$(echo "$OUT" | field token)
  S=$(date +%s); git -C /root/grove-work/express push -q "$(url $ET $R-express)" master:refs/heads/main 2>&1 | tail -2; echo "   push: $(( $(date +%s) - S )) s"
  S=$(date +%s%N); git clone -q "$(url $ET $R-express)" ex 2>&1 | tail -2; CL=$(( ($(date +%s%N) - S) / 1000000 )); echo "   clone: $CL ms"
  check "express clone under 10 s" '[ $CL -lt 10000 ]'
  SRCPACK=$(du -k /root/grove-work/express/objects/pack/*.pack | awk '{s+=$1} END {print s}'); GOTPACK=$(du -k ex/.git/objects/pack/*.pack | awk '{s+=$1} END {print s}')
  echo "   pack sent: $GOTPACK KiB; the source repo's pack: $SRCPACK KiB"
  check "express: the pack sent is under 1.5x the source repo's pack (deltas reused)" '[ $(( GOTPACK * 2 )) -lt $(( SRCPACK * 3 )) ]'
  check "express: same HEAD, same commit count" '[ "$(git -C ex rev-parse HEAD)" = "$(git -C /root/grove-work/express rev-parse master)" ] && [ "$(git -C ex rev-list --count HEAD)" = "$(git -C /root/grove-work/express rev-list --count master)" ]'
  (cd ex && git commit -q --allow-empty -m one-more && git push -q origin main 2>&1 | tail -1)
  git clone -q --bare /root/grove-work/express exb 2>/dev/null
  git -C exb fetch "$(url $ET $R-express)" main > exf.log 2>&1
  SENT=$(logline "fetch planned"); echo "   server: $SENT"
  check "fetch of one new commit into a full express clone sends 1 object" '[ "$(echo "$SENT" | logfield objects)" = 1 ]'
  CG=$(podman inspect -f "{{.State.CgroupPath}}" $C)
  echo "   container memory: now $(( $(cat /sys/fs/cgroup$CG/memory.current) >> 20 )) MiB, peak since start $(( $(cat /sys/fs/cgroup$CG/memory.peak) >> 20 )) MiB"
  check "express: git fsck --full --strict" 'git -C ex fsck --full --strict >/dev/null 2>&1'
  OUT=$(api $NS/$R-express info); echo "   stored: objects $(( $(echo "$OUT" | field storedBytes) >> 10 )) KiB, the deltas they came as $(( $(echo "$OUT" | field deltaBytes) >> 10 )) KiB beside them"
  OUT=$(api $NS fork $R-express $R-express-fork); echo "   Rivet fork of express: $(echo "$OUT" | field forkMs) ms"
  EFT=$(echo "$OUT" | field token)
  check "express fork has the same main" '[ "$(git ls-remote "$(url $EFT $R-express-fork)" refs/heads/main | cut -f1)" = "$(git -C ex rev-parse HEAD)" ]'
  OUT=$(api $NS/$R-express gc); echo "   gc of express: $(echo "$OUT" | tr -d '\n ')"
  check "gc of express finds every object reachable and deletes none" 'echo "$OUT" | grep -q "\"deleted\": 0"'

  echo "== a fork past Rivet's depth of a large repository: a clone, up to one push's limits"
  forks16 $R-express $R-exd; OUT=$(api $NS fork $R-exd16 $R-exd17); XT=$(echo "$OUT" | field token)
  echo "   clone of express: $(echo "$OUT" | field forkMs) ms"
  git clone -q "$(url $XT $R-exd17)" exd 2>&1 | tail -1
  check "express, 17 forks deep: a clone with the same history, and git fsck --strict passes" '[ "$(echo "$OUT" | field mode)" = clone ] && [ "$(git -C exd rev-parse HEAD)" = "$(git -C ex rev-parse HEAD)" ] && [ "$(git -C exd rev-list --count HEAD)" = "$(git -C ex rev-list --count HEAD)" ] && git -C exd fsck --full --strict >/dev/null 2>&1'
  # cap <repo> <MB>: a repository of two pushes of <MB>/2 MB of random files, which no delta shrinks.
  cap() { local t; t=$(api $NS create $1 | field token); git init -q -b main $1 && (cd $1 && for half in a b; do for i in $(seq 1 $(( $2 * 5 / 2 ))); do head -c 200000 /dev/urandom > $half$i; done; git add -A && git commit -qm $half && git push -q "$(url $t $1)" main 2>&1 | tail -1; done); }
  cap $R-cap60 66; forks16 $R-cap60 $R-c60-; OUT=$(api $NS fork $R-c60-16 $R-c60-17); CT60=$(echo "$OUT" | field token)
  echo "   clone of 66 MB: $(echo "$OUT" | field forkMs) ms; container memory peak since start $(( $(cat /sys/fs/cgroup$(podman inspect -f "{{.State.CgroupPath}}" $C)/memory.peak) >> 20 )) MiB"
  git clone -q "$(url $CT60 $R-c60-17)" c60 2>&1 | tail -1
  check "66 MB (63 MiB) of files that don't compress, 17 forks deep: a clone, whole (git fsck --strict)" '[ "$(echo "$OUT" | field mode)" = clone ] && [ "$(git -C c60 rev-parse HEAD)" = "$(git -C $R-cap60 rev-parse HEAD)" ] && git -C c60 fsck --full --strict >/dev/null 2>&1'
  cap $R-cap70 70; forks16 $R-cap70 $R-c70-; OUT=$(api $NS fork $R-c70-16 $R-c70-17); GOT=$(api $NS get $R-c70-17)
  check "70 MB, 17 forks deep: refused with INVALID_INPUT, over the clone cap of 64 MiB; nothing is left under the name" 'echo "$OUT" | grep -q "INVALID_INPUT.*too large to fork this deep.*over the limit of 64 MiB" && echo "$GOT" | grep -q NOT_FOUND'
  rm -rf $R-cap60 $R-cap70 c60
fi

if [ "${MANY:-0}" = 1 ]; then
  N=${MANY_REPOS:-30}
  echo "== memory: $N repos awake at once, pushed to and cloned in parallel"
  E=/root/grove-work/express
  CG=/sys/fs/cgroup$(podman inspect -f "{{.State.CgroupPath}}" $C)
  # RSS in MiB of the container's process whose command line matches $1 (not this shell's own).
  rss() { podman exec $C sh -c 'for p in /proc/[0-9]*; do [ "$p" = /proc/$$ ] && continue; case "$(tr "\0" " " < $p/cmdline 2>/dev/null)" in *'"$1"'*) awk "/VmRSS/{print int(\$2/1024)}" $p/status; break;; esac; done'; }
  mem() { echo "container anon $(( $(awk '/^anon /{print $2}' $CG/memory.stat) >> 20 )) MiB, grove $(rss preflight.cjs) MiB, engine $(rss rivet-engine) MiB"; }
  echo "   before: $(mem)"
  declare -A MT
  for i in $(seq 1 $N); do MT[$i]=$(api $NS create m$i | field token); done
  par() { local f=$1 i; for i in $(seq 1 $N); do $f $i & if (( i % 6 == 0 )); then wait; fi; done; wait; }
  push1() { git -C $E push -q "$(url ${MT[$1]} m$1)" master~3000:refs/heads/main 2>/dev/null; }
  push2() { git -C $E push -q "$(url ${MT[$1]} m$1)" master~2000:refs/heads/main 2>/dev/null; }
  clone() { rm -rf mc$1; git clone -q --bare "$(url ${MT[$1]} m$1)" mc$1 2>/dev/null; }
  S=$(date +%s); par push1; echo "   $N pushes of 1,279 commits: $(( $(date +%s) - S )) s; $(mem)"
  S=$(date +%s); par push2; echo "   $N pushes of 1,000 more: $(( $(date +%s) - S )) s; $(mem)"
  S=$(date +%s); par clone; echo "   $N clones: $(( $(date +%s) - S )) s; $(mem)"; G1=$(rss preflight.cjs)
  OKC=0; for i in $(seq 1 $N); do [ "$(git -C mc$i rev-parse main 2>/dev/null)" = "$(git -C $E rev-parse master~2000)" ] && OKC=$((OKC+1)); done
  for r in 2 3; do par clone; done; echo "   $N clones twice more: $(mem)"; G3=$(rss preflight.cjs); rm -rf mc*
  sleep 45; echo "   after 45 s idle (repo actors sleep after 30 s): $(mem)"; G4=$(rss preflight.cjs)
  check "$N repos: every clone has the pushed main" '[ $OKC = $N ]'
  check "memory: more clones of the same $N repos don't grow grove (+<10%), and when they sleep it gives back over a third" '[ $(( G3 * 10 )) -lt $(( G1 * 11 )) ] && [ $(( G4 * 3 )) -lt $(( G3 * 2 )) ]'
fi

echo "== releases (grove-releases): an app actor per app, its fork for a remix"
# rel <command> <app> [args]: scripts/releases.ts, one JSON line; jf <field> reads a field of it.
rel() { podman exec -w /w/packages/rivet $C npx tsx scripts/releases.ts "$@" 2>/dev/null | grep -v '^level='; }
jf() { sed -n "s/.*\"$1\":\"\{0,1\}\([^\",}]*\)\"\{0,1\}.*/\1/p" | head -1; }
# The release history marks active, and how many releases it has.
active() { rel history $1 | grep -o '"release":"[0-9a-f]*"[^}]*"active":true' | jf release; }
count() { rel history $1 | grep -o '"release":' | wc -l; }
A=rel-$R
S1=$(rel source $A 'index.ts=export default "v1"' | jf commit)
OUT=$(rel publish $A "artifact v1" $S1); R1=$(echo "$OUT" | jf release); echo "   publish: $(echo "$OUT" | jf ms) ms"
OUT=$(rel load $A); echo "   load: $(echo "$OUT" | jf ms) ms"
check "publish then load: the same release, bytes whose SHA-256 is the artifact's hash" '[ ${#R1} = 40 ] && [ "$(echo "$OUT" | jf release)" = "$R1" ] && echo "$OUT" | grep -q "\"hashOk\":true" && [ "$(echo "$OUT" | jf text)" = "artifact v1" ]'
S2=$(rel source $A 'index.ts=export default "v2"' README.md=hi | jf commit)
R2=$(rel publish $A "artifact v2" $S2 | jf release)
check "a second publish is active and loads; the first stays in history" '[ "$(rel load $A | jf text)" = "artifact v2" ] && [ "$(active $A)" = "$R2" ] && [ "$(count $A)" = 2 ]'
OUT=$(rel rollback $A $R1)
check "rollback: the first release loads again, and history shows it active" 'echo "$OUT" | grep -q "\"ok\":true" && [ "$(rel load $A | jf text)" = "artifact v1" ] && [ "$(active $A)" = "$R1" ] && [ "$(count $A)" = 2 ]'
OUT=$(rel changes $A $R1 $R2)
check "what changed between the two releases: the diff of their sources" '[ "$OUT" = "{\"changes\":[{\"path\":\"README.md\",\"status\":\"added\"},{\"path\":\"index.ts\",\"status\":\"modified\"}]}" ]'
OUT=$(rel remix $A $A-remix); echo "   remix (Rivet's fork of the app's actor): $(echo "$OUT" | jf ms) ms"
OUT=$(rel load $A-remix)
check "the remix loads at once: its source's active release, its bytes" '[ "$(echo "$OUT" | jf release)" = "$R1" ] && [ "$(echo "$OUT" | jf text)" = "artifact v1" ]'
rel publish $A-remix "remix v3" >/dev/null
check "the remix diverges: its publish moves it alone" '[ "$(rel load $A-remix | jf text)" = "remix v3" ] && [ "$(rel load $A | jf text)" = "artifact v1" ] && [ "$(count $A-remix)" = 3 ] && [ "$(count $A)" = 2 ]'
OUT=$(rel remix $A $A-remix)
check "a remix onto an app that exists: refused" 'echo "$OUT" | grep -q "InputError.*exists"'
timeout 90 podman exec -w /w/packages/rivet $C npx tsx scripts/releases.ts watch $A 2 > rel-watch.log 2>/dev/null & WP=$!
for _ in $(seq 1 30); do grep -q "{\"ready\":true}" rel-watch.log && break; sleep 1; done
R4=$(rel publish $A "artifact v4" | jf release); rel rollback $A $R1 >/dev/null; wait $WP
check "a watcher in another process hears a publish and a rollback" '[ "$(grep -c "\"changed\":true,\"ready\":true" rel-watch.log)" = 2 ] && [ ${#R4} = 40 ]'
timeout 90 podman exec -w /w/packages/rivet $C npx tsx scripts/releases.ts watch $A-later 1 > rel-watch2.log 2>/dev/null & WP=$!
for _ in $(seq 1 30); do grep -q "{\"ready\":true}" rel-watch2.log && break; sleep 1; done
rel publish $A-later "first" >/dev/null; wait $WP
check "a watcher on an app nobody published yet hears its first publish" 'grep -q "\"changed\":true,\"ready\":true" rel-watch2.log'
OUT=$(timeout 120 podman exec -w /w/packages/rivet $C npx tsx scripts/releases.ts drop $A-later 2>/dev/null | grep -v '^level=')
echo "   a watcher's connection cut while a publish landed: $OUT"
check "a watcher whose connection drops while active moves hears it once it reconnects, without another move" '[ "$(echo "$OUT" | jf away)" = 0 ] && [ "$(echo "$OUT" | jf afterReconnect)" -ge 1 ] 2>/dev/null'
for v in 5 6 7; do S=$(rel source $A "index.ts=export default \"v$v\"" | jf commit); rel publish $A "artifact v$v" $S >/dev/null; done
rel rollback $A $R2 >/dev/null
OUT=$(rel gc $A); V=$(rel verify $A)
echo "   gc: $OUT; $V"
check "gc after several publishes and a rollback deletes nothing history names: every release's artifact is whole" 'echo "$OUT" | grep -q "\"deleted\":0" && [ "$V" = "{\"releases\":6,\"whole\":6}" ] && [ "$(rel load $A | jf text)" = "artifact v2" ]'
OUT=$(rel publish $A "11 MiB"); OUT2=$(rel publish Bad_App "x"); OUT3=$(rel load Bad_App)
check "an artifact over 10 MiB and a bad app id: refused, nothing stored" 'echo "$OUT" | grep -q "LimitError.*over the limit of 10485760" && echo "$OUT2" | grep -q "InputError.*not an app id" && echo "$OUT3" | grep -q InputError && [ "$(count $A)" = 6 ]'
for n in 1 8; do
  PUBMS=; LOADMS=; OKS=0
  for i in 1 2 3; do
    OUT=$(rel publish $A-mib$n "$n MiB"); PUBMS="$PUBMS $(echo "$OUT" | jf ms)"; H=$(echo "$OUT" | jf sha256)
    OUT=$(rel load $A-mib$n); LOADMS="$LOADMS $(echo "$OUT" | jf ms)"; [ "$(echo "$OUT" | jf sha256)" = "$H" ] && echo "$OUT" | grep -q '"hashOk":true' && OKS=$((OKS+1))
  done
  echo "   $n MiB: publish$PUBMS ms, load$LOADMS ms"
  check "an artifact of $n MiB: published and loaded whole, three times" '[ $OKS = 3 ]'
done
OUT=$(rel publish $A-mib30 "30 MiB")
check "an artifact of 30 MiB: refused (RivetKit's message caps; 10 MiB here)" 'echo "$OUT" | grep -q LimitError'
rel remix $A $A-d1 >/dev/null; for i in $(seq 2 16); do rel remix $A-d$((i-1)) $A-d$i >/dev/null; done
OUT=$(rel remix $A-d16 $A-d17)
check "a remix 17 deep, past Rivet's fork depth: refused, no clone" 'echo "$OUT" | grep -q "LimitError.*fork depth" && [ "$(rel load $A-d16 | jf release)" = "$R2" ] && rel load $A-d17 | grep -q "\"release\":null"'

if [ "${SELFHOST:-0}" = 1 ]; then
  echo "== self-hosted: grove is a node of the rivet-cp control plane"
  RT=$(cat /root/rivet-cp/token)
  check "grove runs no engine of its own" '! podman top $C comm | grep -q rivet-engine'
  check "the control plane lists grove's node as connected" 'curl -s -H "Authorization: Bearer $RT" "http://127.0.0.1:6420/pools/default/nodes?namespace=default" | grep -q "\"connected\":true"'
  check "the control plane refuses calls without its token" '[ "$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:6420/actors?namespace=default&name=repo")" = 401 ]'
  BEFORE=$(git ls-remote "$(url $FT $R-fork)" refs/heads/main | cut -f1)
  podman restart -t 10 rivet-cp >/dev/null
  for i in $(seq 1 120); do git ls-remote "$(url $FT $R-fork)" refs/heads/main >/dev/null 2>&1 && break; sleep 1; done
  echo "   git answered again ${i} s after the control plane restarted"
  check "after a control plane restart the fork's branch is unchanged" '[ -n "$BEFORE" ] && [ "$(git ls-remote "$(url $FT $R-fork)" refs/heads/main | cut -f1)" = "$BEFORE" ]'
  # Traced: this clone has failed when the store stalled for seconds after the restart, and what
  # the server sent in the pack's place is the only clue. The trace holds no token (git redacts).
  GIT_TRACE_PACKET="$W/after-cp.trace" git clone -q "$(url $FT $R-fork)" after-cp 2>&1 | tail -1
  check "after a control plane restart a clone passes git fsck --strict" 'git -C after-cp fsck --full --strict >/dev/null 2>&1 && [ "$(git -C after-cp rev-parse HEAD)" = "$BEFORE" ]'
  if ! git -C after-cp rev-parse HEAD >/dev/null 2>&1; then
    echo "   the clone's last packets:"; grep -v 'pack<\|sideband' "$W/after-cp.trace" | tail -6 | cut -c1-160 | sed 's/^/   /'
    echo "   grove's log since the restart:"; podman logs --since 60s $C 2>&1 | grep 'slow sqlite\|fetch planned\|level=error\|level=warn' | tail -6 | cut -c1-220 | sed 's/^/   /'
  fi
fi

echo "== cleanup: every repo this run made is deleted"
names() { api $NS list '{"limit":200}' | sed -n 's/.*"name": "\([^"]*\)".*/\1/p'; }
for _ in 1 2 3; do for n in $(names); do api $NS delete "$n" >/dev/null; done; done
check "the run's namespace lists no repo after deleting them all" '[ -z "$(names)" ]'

if [ "$FORMAT" = both ]; then
  echo "== format: the TypeScript and the Rust, run side by side"
  # Each difference is a Node warning in grove's log (packages/store/src/format/switch.ts). This
  # run sends some on purpose (ON_PURPOSE, counted above): exactly those, and no other.
  DIFFS=$(podman logs --since "$RUN_START" $C 2>&1 | grep -c GROVE_FORMAT_DIFFERENCE)
  check "grove logged the $ON_PURPOSE differences this run sends on purpose (a push from a shallow clone, a ref name that isn't UTF-8) and no other since the run began ($DIFFS)" '[ "$DIFFS" = "$ON_PURPOSE" ]'
fi

echo
echo "passed $PASS, failed $FAIL"
[ $FAIL -eq 0 ]
