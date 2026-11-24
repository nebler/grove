#!/usr/bin/env bash
set -uo pipefail
USAGE="usage: scripts/bench-page.sh <results directory>"
case "${1:-}" in
  -h|--help)
    echo "$USAGE"
    echo "writes the figures of docs/benchmarks.md and the README's measurements from the results directory's summary.md, a whole run's only;"
    echo "a figure the summary lacks is written as not recorded and named, and the exit is 1; a measured peak above the room check's is named"
    echo "env: PAGE_DOC=docs/benchmarks.md PAGE_README=README.md"
    exit 0 ;;
  '') echo "$USAGE" >&2; exit 2 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd) || exit 1
DOC=${PAGE_DOC:-$HERE/../docs/benchmarks.md}
README=${PAGE_README:-$HERE/../README.md}
S=$1/summary.md
[ -f "$S" ] || { echo "no summary.md in $1" >&2; exit 2; }
grep -qx "Every part ran and every figure is present." "$S" || { echo "$S is of a run that failed or is partial; the page is filled only from a whole run" >&2; exit 1; }
for part in git sessions forks cloudflare; do
  grep -qx "## $part" "$S" || { echo "$S has no $part part; the page needs all four" >&2; exit 1; }
done
DOC_FROM="## The figures"; DOC_TO="The server run, from a checkout, on the machine of docs/perf.md's step 4:"
README_FROM="### Measurements"; README_TO="### Try it"
anchored() { if ! { grep -qxF "$2" "$1" && grep -qxF "$3" "$1"; }; then echo "$1 has no line '$2' followed by '$3'" >&2; exit 1; fi; }
anchored "$DOC" "$DOC_FROM" "$DOC_TO"
anchored "$README" "$README_FROM" "$README_TO"
W=$(mktemp -d "${TMPDIR:-/tmp}/bench-page.XXXXXX") || exit 1
trap 'rm -rf "$W"' EXIT
: > "$W/missing"

awk '
  /^## / { sec = substr($0, 4); next }
  sec != "" && /^Started on / { print sec "\tstarted\t" substr($0, 12); next }
  sec != "" && /^\|/ && !/^\|---/ {
    line = $0; sub(/^\|/, "", line); sub(/\|$/, "", line)
    n = split(line, f, "|"); out = sec
    for (i = 1; i <= n; i++) { gsub(/^ +| +$/, "", f[i]); out = out "\t" f[i] }
    print out
  }' "$S" > "$W/cells" || exit 1

header() { sed -n "s/^- $1: //p" "$S" | head -1; }
get() { awk -F'\t' -v s="$1" -v m="$2" -v c="$3" '$1 == s && $2 == m { print $(c + 2); found = 1; exit } END { exit !found }' "$W/cells"; }
cell() { local v; if v=$(get "$@") && [ -n "$v" ]; then echo "$v"; else echo "$1: $2" >> "$W/missing"; echo "not recorded"; fi; }
named() { awk -F'\t' -v s="$1" -v r="$2" '$1 == s && $2 ~ r { print $2; exit }' "$W/cells"; }
ms_as() { case $1 in *" ms") awk -v v="${1% ms}" -v f="$2" 'BEGIN { printf f, v / 1000 }' ;; *) echo "$1" ;; esac; }
s1() { ms_as "$1" "%.1f s"; }
s2() { case $1 in *" ms") if awk -v v="${1% ms}" 'BEGIN { exit !(v < 10000) }'; then ms_as "$1" "%.2f s"; else s1 "$1"; fi ;; *) echo "$1" ;; esac; }
first() { case $1 in "not recorded") echo "$1" ;; *) echo "${1%% /*} ${1##* }" ;; esac; }
either() { [ -n "$1" ] && echo "$1" || echo "$2"; }

DATE=$(header date); GROVE=$(header grove); REV=${GROVE%% *}; MACHINE=$(header "grove's machine"); CLIENT=$(header client); COMMAND=$(header command)
ROOM=$(header "room estimate")
SOURCES=$(sed -n 's/^- source: //p' "$S" | paste -sd ';' - | sed 's/;/; /g')
for v in DATE REV MACHINE CLIENT COMMAND SOURCES; do [ -n "${!v}" ] || { echo "$S has no $v line" >&2; exit 1; }; done

CF_IDLE=$(either "$(named cloudflare '^clone, after [0-9]+ s idle$')" "clone, after 45 s idle")
GIT_IDLE=$(either "$(named git '^clone, after [0-9]+ s idle$')" "clone, after 45 s idle")
GIT_CONC=$(either "$(named git '^[0-9]+ clones at once: total$')" "10 clones at once: total")
GIT_CONC_PEAK=$(either "$(named git '^[0-9]+ clones at once: container anon peak')" "10 clones at once: container anon peak")
CF_CONC_PEAK=$(named cloudflare '^[0-9]+ clones at once: container anon peak')
PUSH_PEAK_CF=$(either "$(named cloudflare '^push, whole repository: container anon peak')" "push, whole repository: container anon peak")
PUSH_PEAK_GIT=$(either "$(named git '^push, whole repository: container anon peak')" "push, whole repository: container anon peak")
SESS_PEAK=$(either "$(named sessions '^container anon peak')" "container anon peak")
FORK_RATE=$(either "$(named forks '^forks, [0-9]+ at once')" "forks, 8 at once, the client's start included")
FORK_CALL=$(either "$(named forks "^a fork's call, [0-9]+ at once")" "a fork's call, 8 at once: p50 / slowest")
idle_s=${CF_IDLE#clone, after }; idle_s=${idle_s% idle}
conc_n=${GIT_CONC%% *}; fork_n=${FORK_RATE#forks, }; fork_n=${fork_n%% *}

started() { local v; v=$(get "$1" started 1) && [ -n "$v" ] && echo "$v"; }
start_figure() {
  local v pattern="$2 ([0-9]+ MiB|missing)"
  if v=$(started "$1") && [[ $v =~ $pattern ]]; then echo "${BASH_REMATCH[1]}"; else echo "$1: $2 at the start" >> "$W/missing"; echo "not recorded"; fi
}

cf_anon_start=$(start_figure cloudflare "container anon")
cf_grove_start=$(start_figure cloudflare "grove process RSS")
cf_engine_start=$(start_figure cloudflare "engine process RSS")
cf_peak=$(cell cloudflare "$PUSH_PEAK_CF" 2)
cf_grove_after=$(cell cloudflare "5 s after a push: grove process RSS" 2)
cf_engine_after=$(cell cloudflare "5 s after a push: engine process RSS" 2)
forks_rate=$(cell forks "$FORK_RATE" 1)
forks_rate=$(printf '%s\n' "$forks_rate" | sed -n 's/.*= \([0-9][0-9]*\) a second$/\1/p'); [ -n "$forks_rate" ] || { echo "forks: $FORK_RATE" >> "$W/missing"; forks_rate="not recorded"; }
fork_call=$(first "$(cell forks "$FORK_CALL" 1)")
session_push=$(cell sessions "a session's small push, p50 / p99" 1)

how_parts() {
  local part line any=0
  for part in git sessions forks cloudflare; do started "$part" >/dev/null && any=1; done
  if [ "$any" = 1 ]; then
    echo "- How each part started:"
    for part in git sessions forks cloudflare; do
      line=$(started "$part") || { line="not recorded"; echo "$part: how it started" >> "$W/missing"; }
      echo "  - $part: ${line}"
    done
  else
    echo "- How the parts started: not recorded in this summary, which bench.sh before \`33b9379\` did not write. They ran one after"
    echo "  another in one grove instance, in the order git, sessions, forks, cloudflare, so each part's memory figures include"
    echo "  what the parts before it left: workerd's are not its push's own."
  fi
}
all_fresh() { local p v; for p in git sessions forks cloudflare; do v=$(started "$p") && [[ $v == "a fresh instance"* ]] || return 1; done; }
own_memory() {
  local v
  if ! v=$(started cloudflare); then echo "The parts shared one grove instance in this run, so workerd's memory includes what the earlier parts left."
  elif [[ $v == "a fresh instance"* ]] && all_fresh; then echo "Each part started on a fresh instance."
  elif [[ $v == "a fresh instance"* ]]; then echo "workerd's part started on a fresh instance."
  else echo "workerd's part started on $v."; fi
}
mib_of() { local v=${1% MiB}; [ "$v MiB" = "$1" ] && [[ $v =~ ^[0-9]+(\.[0-9]+)?$ ]] && echo "$v"; }
above() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a > b) }'; }
against_cloudflare() {
  local m how bytes
  if m=$(mib_of "$cf_peak"); then
    bytes=$(awk -v m="$m" 'BEGIN { printf "%.0f", m * 1048576 }')
    if ! above 400000000 "$bytes"; then how="far above"; elif above "$bytes" 40000000; then how="above"; else how="not above"; fi
    echo "- **Against Cloudflare's 40 MB.** grove's memory is $how Cloudflare's published figure: its container anon peak during workerd's push was"
    echo "  $cf_peak, and 5 s after the push grove's process held $cf_grove_after and the engine's $cf_engine_after; Cloudflare published a 40 MB"
    echo "  peak whose scope it has not said. The two are given as they are, not as a ratio."
  else
    echo "- **Against Cloudflare's 40 MB.** grove's container anon peak during workerd's push is not recorded in this run."
  fi
}

{
  echo
  echo "Every grove and plain-git figure below comes from one run of \`scripts/bench.sh\`, written from its"
  echo "\`summary.md\` by \`scripts/bench-page.sh <results directory>\`; none is copied by hand."
  echo
  echo "- Run: $DATE, grove at \`$REV\`. grove's machine: $MACHINE. Client: $CLIENT."
  echo "- Sources pushed: $SOURCES."
  echo "- Command: \`$COMMAND\`."
  echo "- The room check's estimate for it: $(either "$ROOM" "not recorded in this summary")."
  how_parts
  echo
  echo "| | grove | plain git | Cloudflare Artifacts, published [cf] |"
  echo "|---|---|---|---|"
  echo "| workerd: push, whole repository | $(s1 "$(cell cloudflare "push, whole repository" 2)") | $(s1 "$(cell cloudflare "push, whole repository" 3)") | 27 s |"
  echo "| workerd: clone, awake | $(s1 "$(cell cloudflare "clone, awake" 2)") | $(s1 "$(cell cloudflare "clone, awake" 3)") | 8 s |"
  echo "| workerd: clone after $idle_s idle | $(s1 "$(cell cloudflare "$CF_IDLE" 2)") | no such state | |"
  echo "| workerd: container anon at the part's start | $cf_anon_start | | |"
  echo "| workerd: container anon peak during the push | $cf_peak | $(cell cloudflare "$PUSH_PEAK_CF" 3) | 40 MB peak, of what is not published |"
  echo "| workerd: grove process RSS at the part's start / 5 s after the push | $cf_grove_start / $cf_grove_after | | |"
  echo "| workerd: engine process RSS at the part's start / 5 s after the push | $cf_engine_start / $cf_engine_after | | |"
  echo "| express: push, whole repository | $(cell git "push, whole repository" 2) | $(cell git "push, whole repository" 3) | |"
  echo "| express: clone, awake / after ${GIT_IDLE#clone, after } | $(cell git "clone, awake" 2) / $(cell git "$GIT_IDLE" 2) | $(cell git "clone, awake" 3) | |"
  echo "| express: $conc_n clones at once | $(cell git "$GIT_CONC" 2) | $(cell git "$GIT_CONC" 3) | |"
  echo "| express: $conc_n clones at once, container anon peak | $(cell git "$GIT_CONC_PEAK" 2) | $(cell git "$GIT_CONC_PEAK" 3) | |"
  echo "| express: push of one small commit / fetch of it | $(cell git "push, one small commit" 2) / $(cell git "fetch, one new commit" 2) | $(cell git "push, one small commit" 3) / $(cell git "fetch, one new commit" 3) | |"
  echo "| express: ls-remote | $(cell git "ls-remote" 2) | $(cell git "ls-remote" 3) | |"
  echo "| express: fork, the server's own time | $(cell git "fork (server's forkMs)" 2) | no equivalent | |"
  echo "| a session's small push, p50 / p99 | $session_push | | |"
  echo "| forks a second, $fork_n at once / a fork's call, p50 | $forks_rate / $fork_call | | |"
  echo
  echo "- Medians, of the runs each \`table.md\` counts: express's whole push $(cell git "push, whole repository" 1), its awake clone $(cell git "clone, awake" 1), its idle clone $(cell git "$GIT_IDLE" 1), its $conc_n clones at once $(cell git "$GIT_CONC" 1); workerd's push $(cell cloudflare "push, whole repository" 1), its awake clone $(cell cloudflare "clone, awake" 1), its idle clone $(cell cloudflare "$CF_IDLE" 1)."
  echo "- **Memory, by what was measured.** *Container anon*: the anonymous memory in the container's cgroup (grove's process and its"
  echo "  engine, or lighttpd and git); its peak is the largest of samples taken every 100 ms, so a spike shorter than that can be missed,"
  echo "  and file-backed memory and page cache are not in it. *Process RSS*: the resident set of grove's Node process, or of the"
  echo "  engine's process, read once at the part's start and once 5 s after the push."
  against_cloudflare
  echo "- **[cf]**: from Dillon Mulroy's talk at Cloudflare Connect, 2026-10-22, as reported to this project; neither the talk's method"
  echo "  nor the commit of workerd it pushed is published, and the figures were not measured here."
  echo
} > "$W/doc"

{
  echo
  echo "One run of \`scripts/bench.sh\` on one server (grove's machine: $MACHINE), client and servers on the same machine: $DATE,"
  echo "grove at \`$REV\`. $(own_memory)"
  echo "Medians; workerd's push is $(cell cloudflare "push, whole repository" 1) run. Written from the run's \`summary.md\` by \`scripts/bench-page.sh\`."
  echo
  echo "| Operation | grove | Plain git |"
  echo "|---|---|---|"
  echo "| express: whole-repository push | $(s2 "$(cell git "push, whole repository" 2)") | $(s2 "$(cell git "push, whole repository" 3)") |"
  echo "| express: clone, awake / after ${GIT_IDLE#clone, after } | $(s2 "$(cell git "clone, awake" 2)") / $(s2 "$(cell git "$GIT_IDLE" 2)") | $(s2 "$(cell git "clone, awake" 3)") |"
  echo "| express: $conc_n clones at once | $(s2 "$(cell git "$GIT_CONC" 2)") | $(s2 "$(cell git "$GIT_CONC" 3)") |"
  echo "| workerd: push | $(s1 "$(cell cloudflare "push, whole repository" 2)") | $(s1 "$(cell cloudflare "push, whole repository" 3)") |"
  echo "| workerd: clone, awake / after $idle_s idle | $(s1 "$(cell cloudflare "clone, awake" 2)") / $(s1 "$(cell cloudflare "$CF_IDLE" 2)") | $(s1 "$(cell cloudflare "clone, awake" 3)") |"
  echo "| workerd: container anon peak during the push | $cf_peak | $(cell cloudflare "$PUSH_PEAK_CF" 3) |"
  echo "| A session's small push, p50 | $(first "$session_push") | |"
  echo "| Forks a second, $fork_n at once | $forks_rate | |"
  echo
  echo "workerd's figures need three limits raised for a test run. Cloudflare published 27 s for workerd's push, 8 s for its clone and"
  echo "a 40 MB memory peak of unpublished scope. [docs/benchmarks.md](docs/benchmarks.md) gives the whole table, how each part started,"
  echo "what each figure measures, and the command."
  echo
} > "$W/readme"

replaced() {
  local file=$1 from=$2 to=$3 body=$4
  awk -v from="$from" -v to="$to" -v body="$body" '
    BEGIN { while ((getline l < body) > 0) b = b l "\n" }
    !skip && $0 == from { print; printf "%s", b; skip = 1; next }
    skip && $0 == to { skip = 0 }
    !skip { print }' "$file" > "$W/out" && mv "$W/out" "$file"
}
replaced "$DOC" "$DOC_FROM" "$DOC_TO" "$W/doc" || { echo "could not write $DOC" >&2; exit 1; }
replaced "$README" "$README_FROM" "$README_TO" "$W/readme" || { echo "could not write $README" >&2; exit 1; }
echo "wrote $DOC and $README from $S ($DATE, $REV)"

peak_note() {
  local part=$1 name=$2 v m constant
  v=$(get "$part" "$3" "$4") && m=$(mib_of "$v") || return 0
  constant=$(grep -o "$name=[0-9]*" "$HERE/bench-lib.sh" | head -1 | cut -d= -f2)
  [ -n "$constant" ] && above "$m" "$constant" && echo "note: $part's $3 was $m MiB, above the room check's $name=$constant (scripts/bench-lib.sh)" >&2
  return 0
}
peak_note git PEAK_EXPRESS "$PUSH_PEAK_GIT" 2
peak_note git PEAK_EXPRESS "$GIT_CONC_PEAK" 2
peak_note sessions PEAK_SESSIONS "$SESS_PEAK" 1
peak_note cloudflare PEAK_WORKERD "$PUSH_PEAK_CF" 2
[ -z "$CF_CONC_PEAK" ] || peak_note cloudflare PEAK_WORKERD "$CF_CONC_PEAK" 2

if [ -s "$W/missing" ]; then
  echo "not recorded in $S, written as such: $(sort -u "$W/missing" | paste -sd ';' - | sed 's/;/; /g')" >&2
  exit 1
fi
