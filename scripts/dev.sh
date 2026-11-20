#!/usr/bin/env bash
# Syncs the code to the VPS and (re)starts grove there in a Podman container.
# Usage: GROVE_HOST=root@<server> scripts/dev.sh [restart|logs|sh <cmd>]
# A second, isolated instance: GROVE_CONTAINER=grove-hard GROVE_DIR=/root/grove-hard GROVE_PORT=8788.
# Any container other than `grove` gets its own network namespace (its engine's ports stay inside)
# and publishes only the front door, on 127.0.0.1:$GROVE_PORT.
set -euo pipefail
HOST=${GROVE_HOST:?set GROVE_HOST to the server, as user@host (ssh)}
NAME=${GROVE_CONTAINER:-grove}
DIR=${GROVE_DIR:-/root/grove}
PORT=${GROVE_PORT:-8787}
MEM=${GROVE_MEMORY:-2g}
# RivetKit's native SQLite caches pages per awake actor: a VFS page cache of up to 131,072 pages
# by default, and the pager's caches. A clone reads a repo's whole database through them, so 30
# awake repos held ~900 MB in grove's process. A 1,024-page VFS cache brings that to ~600 MB at
# no cost in clone time; GROVE_LOW_MEMORY=1 also shrinks the pager's caches (~400 MB), but the
# clones after a push are 2-3x slower (docs/perf.md, "tried, not kept"). Undocumented RivetKit 3.1.1 settings (names from its
# native module, pinned with RivetKit 3.1.1); a repo actor warns at start if RivetKit ignores the
# page cache's (packages/rivet/src/sqlite-settings.ts). GROVE_SQLITE_DEFAULTS=1 leaves RivetKit's own (README, "Memory").
SQLITE_ENV="-e RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES=1024"
if [ "${GROVE_LOW_MEMORY:-0}" = 1 ]; then
  SQLITE_ENV="$SQLITE_ENV -e RIVETKIT_SQLITE_OPT_PAGER_CACHE_SIZE_KIB=1024 -e RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=32768 -e RIVETKIT_SQLITE_OPT_VFS_STAGING_CACHE_TTL_MS=1000"
fi
[ "${GROVE_SQLITE_DEFAULTS:-0}" = 1 ] && SQLITE_ENV=
# SELFHOST=1: join the self-hosted control plane (rivet-cp, see scripts/selfhost.sh) instead of starting an engine.
SELFHOST=${SELFHOST:-0}
ENVFLAG=; WHERE="with its own engine"
if [ "$SELFHOST" = 1 ]; then ENVFLAG="--env-file /root/rivet-cp/node.env"; WHERE="on the self-hosted control plane"; fi
if [ "$NAME" = grove ]; then
  NET="--network host"
else
  NET="-p 127.0.0.1:$PORT:8787 -e GROVE_LISTEN=0.0.0.0 -e GROVE_PUBLIC_URL=http://127.0.0.1:$PORT"
fi
IMAGE=docker.io/library/node:22-bookworm-slim
# GROVE_FORMAT: which format layer grove runs (packages/store/src/format/switch.ts): unset, the
# Rust (the default), or ts, rust or both. Unless it is ts, the Node addon is built on the server
# first, with scripts/build-addon.sh in a Rust container: the server has no Rust and grove's
# container no cargo. A build that fails stops this script, and so does a grove that came up on
# the TypeScript with GROVE_FORMAT unset (the addon was built, so it is not there for grove), or
# did not come up: unset deploys the Rust or fails. The last line says the format layer in force,
# from grove's start line.
# The image is Debian bookworm, as grove's is, so the addon links against the glibc it loads with;
# its Rust is rust-toolchain.toml's. RUSTUP_TOOLCHAIN makes rustup use the image's toolchain as it
# is, rather than fetch the file's wasm targets and components on every run. Cargo's registry
# (.cargo-registry) and target directory stay on the server between runs, so a rebuild is quick.
FORMAT=${GROVE_FORMAT:-}
case "$FORMAT" in
  ''|ts|rust|both) ;;
  *) echo "GROVE_FORMAT is \"$FORMAT\": it must be rust (the default, where the addon is built), ts or both" >&2; exit 2 ;;
esac
RUST_IMAGE=docker.io/library/rust:1.99.1-slim-bookworm
# The crash tests (scripts/e2e.sh) pause a push with test hooks; an instance not run for them sets 0.
TEST_HOOKS=${GROVE_TEST_HOOKS:-1}
cd "$(dirname "$0")/.."
# Never Rust's builds or the addon this machine built (another OS's): the server builds its own,
# and --delete leaves what is excluded, so its build and cargo's registry stay between runs.
rsync -a --delete --exclude node_modules --exclude data --exclude .git --exclude .installed --exclude tools \
  --exclude target --exclude '*.node' --exclude /.cargo-registry ./ "$HOST:$DIR/"
# The commit synced, for e2e.sh's first line ("+" if the working tree differs from it).
ssh "$HOST" "echo $(git rev-parse --short HEAD)$(git diff --quiet HEAD -- . 2>/dev/null || echo +) > $DIR/.revision"
case "${1:-restart}" in
  restart)
    # Built before grove is stopped: if the build fails, set -e ends this script and the running
    # grove is left as it was.
    if [ "$FORMAT" != ts ]; then
      ssh "$HOST" "cd $DIR && mkdir -p .cargo-registry && podman run --rm -e RUSTUP_TOOLCHAIN=1.99.1 -v $DIR:/w -v $DIR/.cargo-registry:/usr/local/cargo/registry -w /w $RUST_IMAGE scripts/build-addon.sh --release"
    fi
    ssh "$HOST" "cd $DIR && mkdir -p data && \
      ( [ -d node_modules ] && cmp -s pnpm-lock.yaml .installed || (rm -rf node_modules && podman run --rm -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 -v $DIR:/w -w /w $IMAGE sh -c 'corepack enable && pnpm install --frozen-lockfile' >/dev/null && cp pnpm-lock.yaml .installed) ) && \
      podman rm -f $NAME >/dev/null 2>&1; \
      podman run -d --name $NAME --memory $MEM $NET -e MALLOC_ARENA_MAX=2 $SQLITE_ENV $ENVFLAG -e GROVE_TEST_HOOKS=$TEST_HOOKS -e GROVE_FORMAT=$FORMAT ${GROVE_ENV:-} -v $DIR:/w -v $DIR/data:/root/.rivetkit -w /w/packages/rivet $IMAGE npx tsx src/server.ts >/dev/null && \
      for i in \$(seq 1 90); do curl -s -o /dev/null http://127.0.0.1:$PORT/ && podman exec $NAME node -e 'fetch(\"http://127.0.0.1:6420/health\").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' 2>/dev/null && break; sleep 1; done; \
      shown=\$(podman logs $NAME 2>/dev/null | sed -n 's/^grove: git on .*\\.git, format //p' | tail -1); \
      [ -n \"\$shown\" ] || { echo \"$NAME did not come up: its log has no start line (scripts/dev.sh logs)\" >&2; exit 1; }; \
      case \"$FORMAT:\$shown\" in :ts*) echo \"$NAME runs the TypeScript though the addon was built: format \$shown\" >&2; exit 1 ;; esac; \
      echo $NAME up $WHERE, format \$shown" ;;
  logs) ssh "$HOST" "podman logs --tail ${2:-50} $NAME" ;;
  sh) shift; ssh "$HOST" "cd $DIR && GROVE_CONTAINER=$NAME GROVE_DIR=$DIR GROVE_PORT=$PORT $*" ;;
esac
