# shellcheck shell=bash
C=${GROVE_CONTAINER:-grove-qs}
P=${GROVE_PORT:-${GROVE_QS_PORT:-8787}}
OP_TIMEOUT=${OP_TIMEOUT:-900}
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

limited() {
  if command -v timeout >/dev/null; then timeout "$OP_TIMEOUT" "$@"; else perl -e 'alarm shift; exec @ARGV or exit 127' "$OP_TIMEOUT" "$@"; fi
}

field() { sed -n "s/.*\"$1\": *\"\{0,1\}\([^\",]*\)\"\{0,1\}.*/\1/p" | head -1; }

pct() { sort -n "$1" | awk -v p="$2" '{ v[NR] = $1 } END { if (NR) print v[int((NR - 1) * p / 100) + 1]; else print "-" }'; }

median_of() {
  awk -F'\t' -v s="$2" -v m="$3" '$1 == s && $2 == m { print $4 }' "$1" | sort -n |
    awk '{ v[NR] = $1 } END { if (NR) print (NR % 2 ? v[(NR + 1) / 2] : (v[NR / 2] + v[NR / 2 + 1]) / 2); else print "" }'
}

api() { "$CLI" exec -w /w/packages/rivet "$C" npx tsx scripts/api.ts "$@" 2>/dev/null | grep -v '^level='; }
many() { "$CLI" exec -w /w/packages/rivet "$C" npx tsx scripts/many.ts "$@" 2>/dev/null | grep -v '^level='; }
repo_url() { echo "http://x:$3@127.0.0.1:$P/$1/$2.git"; }

inside() { "$CLI" exec "$1" sh -c "$2"; }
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
load() { inside "$C" 'cut -d" " -f1-3 /proc/loadavg'; }
machine() {
  inside "$C" 'echo "$(nproc) cpus $(uname -m), $(awk "/^MemTotal/ { print int(\$2 / 1024) }" /proc/meminfo) MiB, container limit $(cat /sys/fs/cgroup/memory.max)"'
}
state() {
  echo "container anon $(anon_mib "$C") MiB, grove RSS $(grove_rss) MiB, engine RSS $(engine_rss) MiB, data dir $(( $(data_kib) / 1024 )) MiB"
}

sampler_start() {
  local tries=0
  "$CLI" exec "$1" sh -c 'touch /tmp/bench-sampling; n=0; while [ -e /tmp/bench-sampling ] && [ $n -lt 36000 ]; do
    awk "/^anon / { print int(\$2 / 1048576) }" /sys/fs/cgroup/memory.stat; sleep 0.1; n=$((n + 1)); done' > "$2" &
  SAMPLER=$!
  while [ ! -s "$2" ] && [ $tries -lt 100 ]; do sleep 0.1; tries=$((tries + 1)); done
}
sampler_stop() { "$CLI" exec "$1" rm -f /tmp/bench-sampling; wait "$SAMPLER" 2>/dev/null; sort -n "$2" | tail -1; }
