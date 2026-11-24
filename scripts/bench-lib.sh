# shellcheck shell=bash
C=${GROVE_CONTAINER:-grove-qs}
P=${GROVE_PORT:-${GROVE_QS_PORT:-8787}}
OP_TIMEOUT=${OP_TIMEOUT:-900}
RUN_ID=$(date +%Y%m%d%H%M%S)$$
export GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

find_cli() {
  local c
  for c in ${CONTAINER_CLI:-docker podman}; do
    if command -v "$c" >/dev/null && "$c" container inspect "$C" >/dev/null 2>&1; then CLI=$c; return 0; fi
  done
  echo "no container named $C is running: start grove with scripts/quickstart.sh up, or set GROVE_CONTAINER (scripts/dev.sh sh sets it)" >&2
  return 1
}

command -v pgrep >/dev/null || { echo "the benchmark scripts need pgrep (procps) to stop the processes they start" >&2; exit 1; }
if [ -n "${EPOCHREALTIME:-}" ]; then
  now() { local t=${EPOCHREALTIME//[.,]/}; echo $(( t / 1000 )); }
else
  command -v perl >/dev/null || { echo "the benchmark scripts need bash 5 or perl for their clock" >&2; exit 1; }
  now() { local v; v=$(perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000') || return 1; num "$v"; }
fi
ms_since() { local n; n=$(now) || return 1; echo $(( n - $1 )); }
pause() { sleep "$1" & wait $!; }
elapsed() { local v; v=$(ms_since "$1") && num "$v" >/dev/null && [ "$v" -gt 0 ] && echo "$v"; }
per_second() { if num "$2" >/dev/null && [ "$2" -gt 0 ]; then echo $(( $1 * 1000 / $2 )); else echo unreadable; fi; }
small_commit() {
  local before after
  before=$(git -C "$1" rev-parse -q --verify HEAD)
  (cd "$1" && echo "perf $2 $(now)" >> perf.txt && git add perf.txt && git commit -qm "perf $2") >/dev/null 2>&1 || return 1
  after=$(git -C "$1" rev-parse -q --verify HEAD) || return 1
  [ "$after" != "$before" ] && echo "$after"
}
tracks() { local v; v=$(git -C "$1" rev-parse -q --verify refs/remotes/origin/main) || return 1; [ "$v" = "$2" ]; }
holds() { local v; v=$(git -C "$1" rev-parse -q --verify HEAD) || return 1; [ "$v" = "$2" ]; }
clones_at_once() {
  local d=$1 url=$2 tip=$3 n=$4 k t failed=0 pids=() codes=()
  t=$(now)
  for ((k = 1; k <= n; k++)); do limited git clone -q "$url" "$d/cc$k" >> "${CLIENT_LOG:-/dev/null}" 2>&1 & pids+=($!); done
  for ((k = 1; k <= n; k++)); do wait "${pids[$((k - 1))]}"; codes+=($?); done
  t=$(ms_since "$t")
  for ((k = 1; k <= n; k++)); do { [ "${codes[$((k - 1))]}" = 0 ] && holds "$d/cc$k" "$tip"; } || failed=$((failed + 1)); done
  echo "ms $t"
  echo "failed $failed"
  [ "$failed" = 0 ]
}
serves() { local v; v=$(git ls-remote "$1" refs/heads/main 2>> "${CLIENT_LOG:-/dev/null}") || return 1; [ "${v%%[[:space:]]*}" = "$2" ]; }

limited() {
  if command -v timeout >/dev/null; then timeout "$OP_TIMEOUT" "$@"; else perl -e 'alarm shift; exec @ARGV or exit 127' "$OP_TIMEOUT" "$@"; fi
}

field() { sed -n "s/.*\"$1\": *\"\{0,1\}\([^\",]*\)\"\{0,1\}.*/\1/p" | head -1; }
pct() { sort -n "$1" | awk -v p="$2" '{ v[NR] = $1 } END { if (NR) print v[int((NR - 1) * p / 100) + 1]; else print "-" }'; }
median_of() {
  awk -F'\t' -v s="$2" -v m="$3" '$1 == s && $2 == m { print $4 }' "$1" | sort -n |
    awk '{ v[NR] = $1 } END { if (NR) print (NR % 2 ? v[(NR + 1) / 2] : (v[NR / 2] + v[NR / 2 + 1]) / 2); else print "" }'
}

whole() {
  local v
  for v in "$@"; do
    case "${!v:-}" in ''|*[!0-9]*|0?*) echo "$v must be a whole number, got '${!v:-}'" >&2; return 2 ;; esac
  done
}
positive() {
  local v
  whole "$@" || return 2
  for v in "$@"; do [ "${!v}" -gt 0 ] || { echo "$v must be at least 1" >&2; return 2; }; done
}
is_count() { case "$1" in ''|*[!0-9]*|0|0?*) return 1 ;; esac; }
fresh_dir() {
  local listing
  if [ -e "$1" ]; then
    listing=$(ls -A "$1") || { echo "$1 cannot be read" >&2; return 2; }
    [ -z "$listing" ] || { echo "$1 exists and is not empty: each run writes a directory of its own" >&2; return 2; }
  fi
  mkdir -p "$1" || { echo "$1 cannot be made" >&2; return 2; }
}
num() { case $1 in ''|*[!0-9]*) return 1 ;; esac; printf '%s\n' "$1"; }
shown() { "$@" 2>/dev/null || echo unreadable; }

inside() { "$CLI" exec "$1" sh -c "$2"; }
api() { "$CLI" exec -w /w/packages/rivet "$C" npx tsx scripts/api.ts "$@" 2>/dev/null | sed '/^level=/d'; }
many() { "$CLI" exec -w /w/packages/rivet "$C" npx tsx scripts/many.ts "$@" 2>/dev/null | sed '/^level=/d'; }
fresh_namespace() {
  local answer
  { answer=$(api "$1" exists) && [ "$answer" = false ]; } || { echo "namespace $1 exists already, or grove's API does not answer: a run uses only namespaces it makes" >&2; return 2; }
  echo "$1" >> "$W/namespaces"
}

start_work() {
  W=$(mktemp -d "${TMPDIR:-/tmp}/grove-bench.XXXXXX") || exit 1
  : > "$W/repos"; : > "$W/namespaces"; : > "$W/unlisted"; : > "$W/finish.txt"; : > "$W/containers"; : > "$W/images"; : > "$W/samplers"; : > "$W/label"
  trap finish EXIT
  trap 'trap "" INT TERM; exit 130' INT
  trap 'trap "" INT TERM; exit 143' TERM
}
own_repo() { echo "$1 $2 $3 ${4:-repo}" >> "$W/repos"; }
own_created() { awk -v ns="$1" -v kind="${2:-repo}" '$1 ~ /^[a-z]+[0-9]+$/ && NF == 4 && $2 != "-" { print ns, $1, $2, kind; fflush() }' >> "$W/repos"; }
own_container() { echo "$1" >> "$W/containers"; }
own_label() { echo "$1" > "$W/label"; }
labelled() {
  local kind=$1 l v found failed=0 list remove
  case $kind in container) list=(ps -a -q); remove=(rm -f) ;; volume) list=(volume ls -q); remove=(volume rm) ;; esac
  l=$(cat "$W/label")
  if ! found=$("$CLI" "${list[@]}" --filter "label=$l" 2>/dev/null); then
    echo "could not list the ${kind}s this run made: $CLI ${list[*]} --filter label=$l" | tee -a "$W/finish.txt" >&2; return 1
  fi
  for v in $found; do
    "$CLI" "${remove[@]}" "$v" >/dev/null 2>&1 || { echo "could not remove $kind $v, which this run made: $CLI ${remove[*]} $v" | tee -a "$W/finish.txt" >&2; failed=1; }
  done
  return "$failed"
}
own_image() { echo "$1" >> "$W/images"; }
token_of() { awk -v ns="$1" -v n="$2" '$1 == ns && $2 == n { print $3; exit }' "$W/repos"; }
url_of() { echo "http://127.0.0.1:$P/$1/$2.git"; }
as_repo() {
  local token; token=$(token_of "$1" "$2")
  [ -n "$token" ] || { echo "no token is recorded for $1/$2" >&2; return 1; }
  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Bearer $token"
}
as_nobody() { unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0; }

count_lines() { local n; n=$(grep -c . "$1"); [ $? -le 1 ] && num "$n"; }
delete_repos() {
  local ns=$1 asked confirmed
  grep . > "$W/asked"
  asked=$(count_lines "$W/asked") || return 1
  [ "$asked" != 0 ] || { echo 0; return 0; }
  limited "$CLI" exec -i -w /w/packages/rivet "$C" npx tsx scripts/many.ts delete "$ns" 8 < "$W/asked" 2>/dev/null | sed '/^level=/d' > "$W/answers"
  awk 'FILENAME == ARGV[1] { a[$1] = 1; next } $2 == "deleted" && ($1 in a) { print $1 }' "$W/asked" "$W/answers" | sort -u > "$W/deleted"
  confirmed=$(count_lines "$W/deleted") || return 1
  awk -v ns="$ns" 'FILENAME == ARGV[1] { d[$1] = 1; next } !($1 == ns && ($2 in d))' "$W/deleted" "$W/repos" > "$W/repos.left" && mv "$W/repos.left" "$W/repos"
  echo $(( asked - confirmed ))
}
listed() { limited "$CLI" exec -w /w/packages/rivet "$C" npx tsx scripts/many.ts list "$1" 2>/dev/null | sed '/^level=/d'; }
reconcile() {
  local ns=$1 answer
  answer=$(api "$ns" exists) || answer=unreadable
  case "$answer" in
    false) return 0 ;;
    true) ;;
    *) echo "$ns" >> "$W/unlisted"; return 1 ;;
  esac
  listed "$ns" > "$W/listed" || { echo "$ns" >> "$W/unlisted"; return 1; }
  grep '^f' "$W/listed" | delete_repos "$ns" >/dev/null
  grep -v '^f' "$W/listed" | delete_repos "$ns" >/dev/null
  listed "$ns" > "$W/listed" || { echo "$ns" >> "$W/unlisted"; return 1; }
  { awk -v ns="$ns" '$1 != ns' "$W/repos"; awk -v ns="$ns" '{ print ns, $1, "-", "repo" }' "$W/listed"; } > "$W/repos.left" && mv "$W/repos.left" "$W/repos"
}
delete_owned() {
  local ns nss kind
  : > "$W/unlisted"
  for kind in fork repo; do
    nss=$(awk -v k="$kind" '$4 == k { print $1 }' "$W/repos" | sort -u)
    for ns in $nss; do
      awk -v ns="$ns" -v k="$kind" '$1 == ns && $4 == k { print $2 }' "$W/repos" | delete_repos "$ns" >/dev/null
    done
  done
  nss=$(sort -u "$W/namespaces")
  for ns in $nss; do reconcile "$ns"; done
  if [ ! -s "$W/repos" ] && [ ! -s "$W/unlisted" ]; then : > "$W/namespaces"; fi
  local r u
  { r=$(count_lines "$W/repos") && u=$(count_lines "$W/unlisted"); } || { echo 1; return; }
  echo $(( r + u ))
}

sampler_start() {
  local tries=0
  SAMPLER_C=$1; SAMPLER_FILE=$2; SAMPLER_MARK=/tmp/grove-bench-sampling-$RUN_ID-$RANDOM
  "$CLI" exec "$1" sh -c 'touch "$1" || exit 1; n=0; while [ -e "$1" ]; do
    awk "/^anon / { printf \"%.0f\\n\", int(\$2 / 1048576); f = 1 } END { exit !f }" /sys/fs/cgroup/memory.stat || exit 1
    sleep 0.1; n=$((n + 1)); [ $n -lt 36000 ] || exit 3; done' sampler "$SAMPLER_MARK" > "$2" &
  SAMPLER_PID=$!
  echo "$SAMPLER_C $SAMPLER_MARK $SAMPLER_PID" >> "$W/samplers"
  while [ ! -s "$2" ] && [ $tries -lt 100 ]; do sleep 0.1; tries=$((tries + 1)); done
}
peak_of() { sort -n "$1" | tail -1; }
sampler_stop() {
  local stopped=0 code
  "$CLI" exec "$SAMPLER_C" rm -f "$SAMPLER_MARK" || stopped=1
  [ "$stopped" = 0 ] || kill "$SAMPLER_PID" 2>/dev/null
  wait "$SAMPLER_PID" 2>/dev/null; code=$?
  awk -v p="$SAMPLER_PID" '$3 != p' "$W/samplers" > "$W/samplers.left" && mv "$W/samplers.left" "$W/samplers"
  if [ "$stopped" != 0 ] || [ "$code" != 0 ]; then
    echo "the memory sampler in $SAMPLER_C failed (exit $code); its samples are discarded" >&2
    : > "$SAMPLER_FILE"
    return 1
  fi
}

frozen_tree() {
  local c
  kill -STOP "$1" 2>/dev/null || return 0
  for c in $(pgrep -P "$1"); do frozen_tree "$c"; done
  echo "$1"
}
finish() {
  local status=$? c m p left
  trap - EXIT
  trap '' INT TERM
  while read -r c m p; do
    "$CLI" exec "$c" rm -f "$m" >/dev/null 2>&1 || echo "could not stop the memory sampler in $c ($m); it stops by itself within an hour" | tee -a "$W/finish.txt" >&2
    kill "$p" 2>/dev/null
  done < "$W/samplers"
  for p in $(jobs -p); do
    for c in $(frozen_tree "$p"); do kill "$c" 2>/dev/null; kill -CONT "$c" 2>/dev/null; done
  done
  wait 2>/dev/null
  if [ -s "$W/repos" ] || [ -s "$W/namespaces" ]; then
    left=$(delete_owned)
    if [ -s "$W/repos" ]; then
      echo "could not delete $(grep -c . "$W/repos") repositories this run made: $(awk '{ print $1 "/" $2 }' "$W/repos" | paste -sd ' ' -)" | tee -a "$W/finish.txt" >&2
    fi
    [ ! -s "$W/unlisted" ] || echo "could not list what is left in namespaces $(paste -sd ' ' "$W/unlisted"), which this run made" | tee -a "$W/finish.txt" >&2
    [ "$left" = 0 ] || [ "$status" != 0 ] || status=1
  fi
  while read -r c; do "$CLI" rm -f "$c" >/dev/null 2>&1 || { echo "could not remove container $c, which this run made: $CLI rm -f $c" | tee -a "$W/finish.txt" >&2; [ "$status" != 0 ] || status=1; }; done < "$W/containers"
  if [ -s "$W/label" ]; then
    labelled container || [ "$status" != 0 ] || status=1
    labelled volume || [ "$status" != 0 ] || status=1
  fi
  while read -r c; do "$CLI" rmi -f "$c" >/dev/null 2>&1 || { echo "could not remove image $c, which this run made: $CLI rmi -f $c" | tee -a "$W/finish.txt" >&2; [ "$status" != 0 ] || status=1; }; done < "$W/images"
  if declare -F on_finish >/dev/null; then on_finish "$status" || [ "$status" != 0 ] || status=1; fi
  if ! { cd / && rm -rf "$W"; }; then echo "could not remove $W, which holds this run's repository tokens: remove it" >&2; [ "$status" != 0 ] || status=1; fi
  exit "$status"
}

existing() { local d=$1 up; while [ ! -e "$d" ]; do up=$(dirname "$d") && [ "$up" != "$d" ] || return 1; d=$up; done; echo "$d"; }
df_pair() { local v; v=$(printf '%s\n' "$1" | awk 'NR == 2 && $2 ~ /^[0-9]+$/ && $4 ~ /^[0-9]+$/ { printf "%.0f %.0f\n", int($2 / 1024), int($4 / 1024) }'); [[ $v =~ ^[0-9]+\ [0-9]+$ ]] && echo "$v"; }
grove_disk() { local v; v=$(inside "$C" 'df -Pk /root/.rivetkit') || return 1; df_pair "$v"; }
here_disk() { local v; v=$(df -Pk "$(existing "$1")") || return 1; df_pair "$v"; }
here_free() { local v; v=$(here_disk "$1") || return 1; echo "${v#* }"; }
mem_available() { local v; v=$(inside "$C" 'cat /proc/meminfo') || return 1; num "$(printf '%s\n' "$v" | awk '$1 == "MemAvailable:" { printf "%.0f\n", int($2 / 1024) }')"; }
mem_max() {
  local v; v=$(inside "$C" 'cat /sys/fs/cgroup/memory.max') || return 1
  if [ "$v" = max ]; then echo max; else num "$v" >/dev/null && echo $(( v / 1048576 )); fi
}
sizes() {
  local dir=$1 branch=$2 objects listing pack tree
  objects=$(git -C "$dir" count-objects -v) || return 1
  pack=$(printf '%s\n' "$objects" | awk '$1 == "size:" || $1 == "size-pack:" { k += $2; n++ } END { if (n == 2) printf "%.0f\n", int(k / 1024) + 1 }')
  listing=$(git -C "$dir" ls-tree -r -l "$branch") || return 1
  tree=$(printf '%s\n' "$listing" | awk '$4 ~ /^[0-9]+$/ { b += $4 } END { printf "%.0f\n", int(b / 1048576) + 1 }')
  num "$pack" >/dev/null && num "$tree" >/dev/null && echo "$pack $tree"
}
export RUST_IMAGE=docker.io/library/rust:1.99.1-slim-bookworm RUST_IMAGE_MIB=796 NODE_IMAGE=docker.io/library/node:22-bookworm-slim NODE_IMAGE_MIB=251 BUILT_MIB=146 INSTALLED_MIB=341 BUILD_PEAK_MIB=955 INSTALL_PEAK_MIB=1121
export PEAK_EXPRESS=573 PEAK_WORKERD=1004 PEAK_SESSIONS=1091 PEAK_PLAIN_GIT=21 PEAK_MANY=1284 MANY_KIB=2500 SESSION_KIB=373 FORK_KIB=133
clone_mib() { echo $(( $2 + $1 * 217 / 100 + 1 )); }
pushed_mib() { echo $(( $1 * (283 + 78) / 100 + 1 )); }
room() {
  local dir=$1 here=$2 grove=$3 peak=$4 extra=$5 h g f anon avail host max problems=
  h=$(here_disk "$dir") || { printf "not enough room:\n  could not read the free disk in %s\n" "$(existing "$dir")" >&2; return 1; }
  g=$(grove_disk) || { printf "not enough room:\n  could not read the free disk beside grove's data\n" >&2; return 1; }
  anon=$(anon_mib "$C") || { printf "not enough room:\n  could not read the memory grove's container holds\n" >&2; return 1; }
  avail=$(mem_available) || { printf "not enough room:\n  could not read the memory available on grove's machine\n" >&2; return 1; }
  max=$(mem_max) || { printf "not enough room:\n  could not read grove's container's memory limit\n" >&2; return 1; }
  if [ "${h% *}" = "${g% *}" ] && [ $(( ${h#* } - ${g#* } )) -le $(( ${h% *} / 100 )) ] && [ $(( ${g#* } - ${h#* } )) -le $(( ${h% *} / 100 )) ]; then
    f=${h#* }; [ "$f" -ge $((here + grove)) ] || problems="$problems\n  $((here + grove)) MiB of disk needed on the one filesystem of the work trees and grove's data, $f free"
  else
    f=${h#* }; [ "$f" -ge "$here" ] || problems="$problems\n  $here MiB of disk needed for work trees in $(existing "$dir"), $f free"
    f=${g#* }; [ "$f" -ge "$grove" ] || problems="$problems\n  $grove MiB of disk needed beside grove's data, $f free"
  fi
  host=$(( (peak > anon ? peak - anon : 0) + extra ))
  [ "$avail" -ge "$host" ] || problems="$problems\n  $host MiB of memory needed on grove's machine, $avail available"
  [ "$max" = max ] || [ "$max" -ge "$peak" ] || problems="$problems\n  $peak MiB of memory needed in grove's container at its peak, its limit is $max"
  [ -z "$problems" ] || { printf "not enough room:%b\n" "$problems" >&2; return 1; }
}

anon_mib() { local v; v=$(inside "$1" 'cat /sys/fs/cgroup/memory.stat') || return 1; num "$(printf '%s\n' "$v" | awk '$1 == "anon" { printf "%.0f\n", int($2 / 1048576) }')"; }
cpu_ms() { local v; v=$(inside "$1" 'cat /sys/fs/cgroup/cpu.stat') || return 1; num "$(printf '%s\n' "$v" | awk '$1 == "usage_usec" { printf "%.0f\n", int($2 / 1000) }')"; }
rss_of() {
  local v
  v=$(inside "$C" "for p in /proc/[0-9]*; do
    [ \"\${p#/proc/}\" = \"\$\$\" ] && continue
    case \"\$(tr '\\0' ' ' < \$p/cmdline 2>/dev/null)\" in $1) awk '/^VmRSS/ { printf \"%.0f\\n\", int(\$2 / 1024) }' \$p/status; exit ;; esac
  done") || return 1
  num "$v"
}
grove_rss() { rss_of '*preflight*src/server.ts*'; }
engine_rss() { rss_of '*rivet-engine*'; }
data_kib() { local v; v=$(inside "$C" 'du -sb /root/.rivetkit') || return 1; num "$(printf '%s\n' "$v" | awk 'NR == 1 { printf "%.0f\n", int($1 / 1024) }')"; }
kib_now() { data_kib; }
grown() { local v; [ -n "$1" ] && v=$(data_kib) && echo $(( v - $1 )); }
delta() { num "$1" >/dev/null && num "$2" >/dev/null && echo $(( $2 - $1 )); }
load() { local v; v=$(inside "$C" 'cat /proc/loadavg') || return 1; v=$(printf '%s\n' "$v" | awk 'NF >= 3 { print $1, $2, $3 }'); [ -n "$v" ] && echo "$v"; }
machine() {
  local v
  v=$(inside "$C" 'echo "$(nproc) cpus $(uname -m)"; cat /proc/meminfo /sys/fs/cgroup/memory.max') || { echo unreadable; return 0; }
  echo "$(printf '%s\n' "$v" | awk 'NR == 1 { m = $0 } $1 == "MemTotal:" { t = int($2 / 1024) } END { print m ", " t " MiB" }'), container limit $(l=$(shown mem_max); case $l in max) echo none ;; unreadable) echo unreadable ;; *) echo "$l MiB" ;; esac)"
}
state() {
  local k
  k=$(data_kib) && k="$((k / 1024)) MiB" || k=unreadable
  echo "container anon $(shown anon_mib "$C") MiB, grove process RSS $(shown grove_rss) MiB, engine process RSS $(shown engine_rss) MiB, data dir $k"
}
