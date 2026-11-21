#!/usr/bin/env bash
# The agent demo: fork a grove repo N times, let N coding agents each try the same task in their
# own fork, score every fork from a fresh clone, keep the best, delete the rest.
#
# grove runs on the server (Rivet actors); the agents run here, with the Claude Code login this
# machine already has (no API keys). Git and the API reach grove through an SSH tunnel:
#   ssh -f -N -L 18787:127.0.0.1:8787 root@<server>
# Usage: examples/agent-demo/run.sh [N]
set -uo pipefail
case "${1:-}" in
  -h|--help)
    echo "usage: GROVE_HOST=root@<server> examples/agent-demo/run.sh [N]"
    echo "requires an SSH tunnel: ssh -f -N -L 18787:127.0.0.1:8787 root@<server>"
    echo "env: GROVE_LOCAL=http://127.0.0.1:18787 AGENT_MODEL=haiku AGENT_SECONDS=300"
    exit 0 ;;
esac
N=${1:-3}
HOST=${GROVE_HOST:?set GROVE_HOST to the server, as user@host (ssh)}
LOCAL=${GROVE_LOCAL:-http://127.0.0.1:18787}
MODEL=${AGENT_MODEL:-haiku}
LIMIT=${AGENT_SECONDS:-300}
NS=agent-demo
RUN=$(date +%m%d-%H%M%S)
SEED=seed-$RUN
HERE=$(cd "$(dirname "$0")" && pwd)
W=$(mktemp -d /tmp/grove-agents.XXXX)
export GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME=demo GIT_AUTHOR_EMAIL=demo@grove GIT_COMMITTER_NAME=demo GIT_COMMITTER_EMAIL=demo@grove

say() { printf '%s  %s\n' "$(date +%H:%M:%S)" "$*"; }
# One call to the grove API on the server, from inside grove's container.
api() { ssh "$HOST" "podman exec -w /w/packages/rivet grove npx tsx scripts/api.ts $(printf '%q ' "$@")" 2>/dev/null | grep -v '^level='; }
json() { python3 -c 'import sys,json; d=json.load(sys.stdin); print(d.get(sys.argv[1], ""))' "$1"; }
# The remote as this machine reaches it through the tunnel, with a token for git.
remote() { echo "$1" | sed "s#^http://127.0.0.1:8787#$LOCAL#; s#://#://x:$2@#"; }
# Runs a command for at most $1 seconds (macOS has no `timeout`).
limit() { perl -e 'alarm shift; exec @ARGV' "$@"; }

curl -s -o /dev/null "$LOCAL/" || { echo "no tunnel to grove at $LOCAL; start one with: ssh -f -N -L 18787:127.0.0.1:8787 $HOST" >&2; exit 1; }
say "run $RUN: $N agents ($MODEL), namespace $NS"

# 1. The seed repo: a small module with a failing test suite.
OUT=$(api $NS create "$SEED" '{"description":"agent demo seed"}')
SEED_REMOTE=$(echo "$OUT" | json remote); SEED_TOKEN=$(echo "$OUT" | json token)
[ -n "$SEED_TOKEN" ] || { echo "create failed: $OUT"; exit 1; }
git init -q -b main "$W/seed" && cp "$HERE/seed/"*.py "$W/seed/" && (cd "$W/seed" && git add -A && git commit -qm "seed: two functions to implement, tests failing")
git -C "$W/seed" push -q "$(remote "$SEED_REMOTE" "$SEED_TOKEN")" main
BASE=$(git -C "$W/seed" rev-parse HEAD)
say "seed $NS/$SEED pushed at ${BASE:0:8}: $(cd "$W/seed" && python3 -m unittest 2>&1 | tail -1)"

# 2. N forks (Rivet actor forks).
for i in $(seq 1 "$N"); do
  OUT=$(api $NS fork "$SEED" "$SEED-try$i" '{"description":"agent try"}')
  echo "$OUT" | json remote > "$W/remote$i"; echo "$OUT" | json token > "$W/token$i"
  say "fork $NS/$SEED-try$i in $(echo "$OUT" | json forkMs) ms"
done

# 3. Each agent works in its own clone of its own fork, all at once.
STYLES=("Make the smallest change that passes." "Be thorough: handle every edge case in the docstrings." "Write clear, idiomatic code.")
TASK='Implement top_words and reading_time in textstats.py so that `python3 -m unittest` passes. Read the docstrings and tests first. Only edit textstats.py. Run the tests before you finish.'
for i in $(seq 1 "$N"); do
  (
    d="$W/agent$i"
    git clone -q "$(remote "$(cat "$W/remote$i")" "$(cat "$W/token$i")")" "$d"
    start=$(date +%s)
    (cd "$d" && limit "$LIMIT" claude -p "$TASK ${STYLES[$(( (i - 1) % 3 ))]}" --model "$MODEL" \
      --permission-mode acceptEdits --allowedTools "Read" "Edit" "Write" "Bash(python3 -m unittest*)" > "$W/agent$i.log" 2>&1)
    echo $(( $(date +%s) - start )) > "$W/time$i"
    (cd "$d" && git add -A && git commit -qm "agent $i: implement textstats" && git push -q origin main) >> "$W/agent$i.log" 2>&1
  ) &
done
say "agents working…"
wait
say "agents done"

# 4. Score each fork from a fresh clone: tests passed, then fewest changed lines, then time.
printf '\n%-6s %-34s %-7s %-11s %-6s %s\n' agent fork tests changed time commit
SCORES=()
for i in $(seq 1 "$N"); do
  c="$W/check$i"
  git clone -q "$(remote "$(cat "$W/remote$i")" "$(cat "$W/token$i")")" "$c"
  head=$(git -C "$c" rev-parse HEAD)
  read -r passed ran < <(cd "$c" && limit 60 python3 -c '
import os, unittest
r = unittest.TextTestRunner(stream=open(os.devnull, "w")).run(unittest.defaultTestLoader.discover("."))
print(r.testsRun - len(r.failures) - len(r.errors), r.testsRun)' 2>/dev/null || echo "0 13")
  changed=$(git -C "$c" diff --shortstat "$BASE" HEAD | sed 's/.* \([0-9]*\) insertion.*/\1/; s/^ *$/0/')
  t=$(cat "$W/time$i" 2>/dev/null || echo "$LIMIT")
  [ "$head" = "$BASE" ] && changed=0
  printf '%-6s %-34s %-7s %-11s %-6s %s\n' "$i" "$NS/$SEED-try$i" "$passed/$ran" "+${changed} lines" "${t}s" "${head:0:8}"
  SCORES+=("$passed $(( 100000 - changed )) $(( 100000 - t )) $i")
done
WIN=$(printf '%s\n' "${SCORES[@]}" | sort -k1,1nr -k2,2nr -k3,3nr | head -1 | awk '{print $4}')
WIN_PASS=$(printf '%s\n' "${SCORES[@]}" | sort -k1,1nr | head -1 | awk '{print $1}')

# 5. Keep the winner: the seed's main moves to its commit (a fast-forward), the other forks go.
if [ "${WIN_PASS:-0}" -gt 0 ]; then
  git -C "$W/check$WIN" push -q "$(remote "$SEED_REMOTE" "$SEED_TOKEN")" HEAD:main
  say "winner: agent $WIN; $NS/$SEED main is now $(git -C "$W/check$WIN" rev-parse --short HEAD)"
else
  say "no agent passed a test; nothing kept"
fi
for i in $(seq 1 "$N"); do
  [ "$i" = "$WIN" ] && [ "${WIN_PASS:-0}" -gt 0 ] && continue
  api $NS delete "$SEED-try$i" > /dev/null && say "deleted $NS/$SEED-try$i"
done

# 6. Proof from a fresh clone of the seed.
git clone -q "$(remote "$SEED_REMOTE" "$SEED_TOKEN")" "$W/final"
say "fresh clone of $NS/$SEED: $(cd "$W/final" && python3 -m unittest 2>&1 | tail -1); $(git -C "$W/final" log --oneline | wc -l | tr -d ' ') commits; fsck $(git -C "$W/final" fsck --full --strict >/dev/null 2>&1 && echo ok || echo FAILED)"
rm -rf "$W"
