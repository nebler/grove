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

if [ -n "${EPOCHREALTIME:-}" ]; then
  now() { local t=${EPOCHREALTIME//[.,]/}; echo $(( t / 1000 )); }
else
  now() { perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000'; }
fi
ms_since() { echo $(( $(now) - $1 )); }
pause() { sleep "$1" & wait $!; }
small_commit() {
  local before after
  before=$(git -C "$1" rev-parse -q --verify HEAD)
  (cd "$1" && echo "perf $2 $(now)" >> perf.txt && git add perf.txt && git commit -qm "perf $2") >/dev/null 2>&1 || return 1
  after=$(git -C "$1" rev-parse -q --verify HEAD) || return 1
  [ "$after" != "$before" ] && echo "$after"
}
tracks() { [ "$(git -C "$1" rev-parse -q --verify refs/remotes/origin/main)" = "$2" ]; }
holds() { [ "$(git -C "$1" rev-parse -q --verify HEAD)" = "$2" ]; }
serves() { [ "$(git ls-remote "$1" refs/heads/main 2>/dev/null | cut -f1)" = "$2" ]; }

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
  if [ -e "$1" ] && [ -n "$(ls -A "$1" 2>/dev/null)" ]; then echo "$1 exists and is not empty: each run writes a directory of its own" >&2; return 2; fi
  mkdir -p "$1"
}

inside() { "$CLI" exec "$1" sh -c "$2"; }
api() { "$CLI" exec -w /w/packages/rivet "$C" npx tsx scripts/api.ts "$@" 2>/dev/null | sed '/^level=/d'; }
many() { "$CLI" exec -w /w/packages/rivet "$C" npx tsx scripts/many.ts "$@" 2>/dev/null | sed '/^level=/d'; }
fresh_namespace() {
  [ "$(api "$1" exists)" = false ] || { echo "namespace $1 exists already, or grove's API does not answer: a run uses only namespaces it makes" >&2; return 2; }
  echo "$1" >> "$W/namespaces"
}

start_work() {
  W=$(mktemp -d "${TMPDIR:-/tmp}/grove-bench.XXXXXX") || exit 1
  : > "$W/repos"; : > "$W/namespaces"; : > "$W/unlisted"; : > "$W/containers"; : > "$W/images"; : > "$W/samplers"
  trap finish EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}
own_repo() { echo "$1 $2 $3 ${4:-repo}" >> "$W/repos"; }
own_created() { awk -v ns="$1" -v kind="${2:-repo}" '$1 ~ /^[a-z]+[0-9]+$/ && NF == 4 && $2 != "-" { print ns, $1, $2, kind; fflush() }' >> "$W/repos"; }
own_container() { echo "$1" >> "$W/containers"; }
own_image() { echo "$1" >> "$W/images"; }
token_of() { awk -v ns="$1" -v n="$2" '$1 == ns && $2 == n { print $3; exit }' "$W/repos"; }
url_of() { echo "http://127.0.0.1:$P/$1/$2.git"; }
as_repo() {
  local token; token=$(token_of "$1" "$2")
  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Bearer $token"
}
as_nobody() { unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0; }

delete_repos() {
  local ns=$1 asked confirmed
  grep . > "$W/asked"
  asked=$(grep -c . "$W/asked")
  [ "$asked" != 0 ] || { echo 0; return 0; }
  limited "$CLI" exec -i -w /w/packages/rivet "$C" npx tsx scripts/many.ts delete "$ns" 8 < "$W/asked" 2>/dev/null | sed '/^level=/d' > "$W/answers"
  awk 'FILENAME == ARGV[1] { a[$1] = 1; next } $2 == "deleted" && ($1 in a) { print $1 }' "$W/asked" "$W/answers" | sort -u > "$W/deleted"
  confirmed=$(grep -c . "$W/deleted")
  awk -v ns="$ns" 'FILENAME == ARGV[1] { d[$1] = 1; next } !($1 == ns && ($2 in d))' "$W/deleted" "$W/repos" > "$W/repos.left" && mv "$W/repos.left" "$W/repos"
  echo $(( asked - confirmed ))
}
listed() { limited "$CLI" exec -w /w/packages/rivet "$C" npx tsx scripts/many.ts list "$1" 2>/dev/null | sed '/^level=/d'; }
reconcile() {
  local ns=$1
  case "$(api "$ns" exists)" in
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
  echo $(( $(grep -c . "$W/repos") + $(grep -c . "$W/unlisted") ))
}

sampler_start() {
  local tries=0
  SAMPLER_C=$1; SAMPLER_MARK=/tmp/grove-bench-sampling-$RUN_ID-$RANDOM
  "$CLI" exec "$1" sh -c 'touch "$1"; n=0; while [ -e "$1" ] && [ $n -lt 36000 ]; do
    awk "/^anon / { print int(\$2 / 1048576) }" /sys/fs/cgroup/memory.stat; sleep 0.1; n=$((n + 1)); done' sampler "$SAMPLER_MARK" > "$2" &
  SAMPLER_PID=$!
  echo "$SAMPLER_C $SAMPLER_MARK $SAMPLER_PID" >> "$W/samplers"
  while [ ! -s "$2" ] && [ $tries -lt 100 ]; do sleep 0.1; tries=$((tries + 1)); done
}
peak_of() { sort -n "$1" | tail -1; }
sampler_stop() {
  "$CLI" exec "$SAMPLER_C" rm -f "$SAMPLER_MARK"
  wait "$SAMPLER_PID" 2>/dev/null
  awk -v p="$SAMPLER_PID" '$3 != p' "$W/samplers" > "$W/samplers.left"
  mv "$W/samplers.left" "$W/samplers"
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
  while read -r c m p; do "$CLI" exec "$c" rm -f "$m" >/dev/null 2>&1; kill "$p" 2>/dev/null; done < "$W/samplers"
  for p in $(jobs -p); do
    for c in $(frozen_tree "$p"); do kill "$c" 2>/dev/null; kill -CONT "$c" 2>/dev/null; done
  done
  wait 2>/dev/null
  if [ -s "$W/repos" ] || [ -s "$W/namespaces" ]; then
    left=$(delete_owned)
    if [ -s "$W/repos" ]; then
      echo "could not delete $(grep -c . "$W/repos") repositories this run made: $(awk '{ print $1 "/" $2 }' "$W/repos" | paste -sd ' ' -)" >&2
    fi
    [ ! -s "$W/unlisted" ] || echo "could not list what is left in namespaces $(paste -sd ' ' "$W/unlisted"), which this run made" >&2
    [ "$left" = 0 ] || [ "$status" != 0 ] || status=1
  fi
  while read -r c; do "$CLI" rm -f "$c" >/dev/null 2>&1 || { echo "could not remove container $c, which this run made: $CLI rm -f $c" >&2; [ "$status" != 0 ] || status=1; }; done < "$W/containers"
  while read -r c; do "$CLI" rmi -f "$c" >/dev/null 2>&1 || { echo "could not remove image $c, which this run made: $CLI rmi -f $c" >&2; [ "$status" != 0 ] || status=1; }; done < "$W/images"
  if declare -F on_finish >/dev/null; then on_finish "$status" || [ "$status" != 0 ] || status=1; fi
  cd / && rm -rf "$W"
  exit "$status"
}

grove_disk() { inside "$C" 'df -Pk /root/.rivetkit | awk "NR == 2 { print int(\$2 / 1024), int(\$4 / 1024) }"'; }
here_disk() { df -Pk "$(existing "$1")" | awk 'NR == 2 { print int($2 / 1024), int($4 / 1024) }'; }
existing() { local d=$1; while [ ! -e "$d" ]; do d=$(dirname "$d"); done; echo "$d"; }
here_free() { here_disk "$1" | cut -d' ' -f2; }
mem_available() { inside "$C" 'awk "/^MemAvailable/ { print int(\$2 / 1024) }" /proc/meminfo'; }
mem_max() { inside "$C" 'm=$(cat /sys/fs/cgroup/memory.max); [ "$m" = max ] && echo max || echo $((m / 1048576))'; }
sizes() {
  local dir=$1 branch=$2 pack=$3 tree=$4
  if [ -n "$dir" ] && [ -d "$dir" ]; then
    pack=$(git -C "$dir" count-objects -v | awk '/^(size|size-pack):/ { k += $2 } END { print int(k / 1024) + 1 }')
    tree=$(git -C "$dir" ls-tree -r -l "$branch" | awk '$4 ~ /^[0-9]+$/ { b += $4 } END { print int(b / 1048576) + 1 }')
  fi
  echo "$pack $tree"
}
export PEAK_EXPRESS=531 PEAK_WORKERD=970 PEAK_SESSIONS=1091 PEAK_PLAIN_GIT=21 PEAK_MANY=1284 MANY_KIB=2500 SESSION_KIB=373 FORK_KIB=133
clone_mib() { echo $(( $2 + $1 * 217 / 100 + 1 )); }
pushed_mib() { echo $(( $1 * (283 + 78) / 100 + 1 )); }
room() {
  local dir=$1 here=$2 grove=$3 peak=$4 extra=$5 h g f anon host max problems=
  h=$(here_disk "$dir"); g=$(grove_disk)
  [[ $h =~ ^[0-9]+\ [0-9]+$ ]] || { printf "not enough room:\n  could not read the free disk in %s\n" "$(existing "$dir")" >&2; return 1; }
  [[ $g =~ ^[0-9]+\ [0-9]+$ ]] || { printf "not enough room:\n  could not read the free disk beside grove's data\n" >&2; return 1; }
  if [ "${h% *}" = "${g% *}" ] && [ $(( ${h#* } - ${g#* } )) -le $(( ${h% *} / 100 )) ] && [ $(( ${g#* } - ${h#* } )) -le $(( ${h% *} / 100 )) ]; then
    f=${h#* }; [ "$f" -ge $((here + grove)) ] || problems="$problems\n  $((here + grove)) MiB of disk needed on the one filesystem here and beside grove's data, $f free"
  else
    f=${h#* }; [ "${f:-0}" -ge "$here" ] || problems="$problems\n  $here MiB of disk needed in $(existing "$dir"), ${f:-?} free"
    f=${g#* }; [ "${f:-0}" -ge "$grove" ] || problems="$problems\n  $grove MiB of disk needed beside grove's data, ${f:-?} free"
  fi
  anon=$(anon_mib "$C"); is_count "$anon" || anon=0
  host=$(( (peak > anon ? peak - anon : 0) + extra ))
  f=$(mem_available); [ "${f:-0}" -ge "$host" ] || problems="$problems\n  $host MiB of memory needed on grove's machine, ${f:-?} available"
  max=$(mem_max); [ "$max" = max ] || [ "${max:-0}" -ge "$peak" ] || problems="$problems\n  $peak MiB of memory needed in grove's container at its peak, its limit is ${max:-?}"
  [ -z "$problems" ] || { printf "not enough room:%b\n" "$problems" >&2; return 1; }
}

anon_mib() { inside "$1" 'awk "/^anon / { print int(\$2 / 1048576) }" /sys/fs/cgroup/memory.stat'; }
cpu_ms() { inside "$1" 'awk "/^usage_usec/ { print int(\$2 / 1000) }" /sys/fs/cgroup/cpu.stat'; }
rss_of() {
  inside "$C" "for p in /proc/[0-9]*; do
    [ \"\${p#/proc/}\" = \"\$\$\" ] && continue
    case \"\$(tr '\\0' ' ' < \$p/cmdline 2>/dev/null)\" in $1) awk '/^VmRSS/ { print int(\$2 / 1024) }' \$p/status; exit ;; esac
  done"
}
grove_rss() { rss_of '*preflight*src/server.ts*'; }
engine_rss() { rss_of '*rivet-engine*'; }
data_kib() { inside "$C" 'du -sb /root/.rivetkit | awk "{ print int(\$1 / 1024) }"'; }
kib_now() { local v; v=$(data_kib); case $v in ''|*[!0-9]*) echo "" ;; *) echo "$v" ;; esac; }
grown() { local v; v=$(kib_now); if [ -n "$1" ] && [ -n "$v" ]; then echo $(( v - $1 )); fi; }
load() { inside "$C" 'cut -d" " -f1-3 /proc/loadavg'; }
machine() {
  inside "$C" 'echo "$(nproc) cpus $(uname -m), $(awk "/^MemTotal/ { print int(\$2 / 1024) }" /proc/meminfo) MiB, container limit $(cat /sys/fs/cgroup/memory.max)"'
}
state() {
  echo "container anon $(anon_mib "$C") MiB, grove process RSS $(grove_rss) MiB, engine process RSS $(engine_rss) MiB, data dir $(k=$(kib_now); echo "${k:+$((k / 1024))}") MiB"
}
