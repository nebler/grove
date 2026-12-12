#!/usr/bin/env bash
set -euo pipefail
CMD=${1:-restart}
case "$CMD" in
  -h|--help)
    echo "usage: GROVE_HOST=root@<server> scripts/dev.sh [restart|logs|sh <cmd>|build|start]"
    echo "env: GROVE_CONTAINER=grove GROVE_DIR=/root/grove GROVE_PORT=8787 GROVE_MEMORY=2g GROVE_REQUEST_MEMORY_MIB=1152 GROVE_LOW_MEMORY=0 GROVE_SQLITE_DEFAULTS=0 GROVE_ENGINE_DEFAULTS=0 SELFHOST=0 GROVE_TEST_HOOKS=1"
    echo "test only (docs/benchmarks.md): GROVE_TEST_MAX_PUSH_BYTES GROVE_TEST_MAX_OBJECTS GROVE_TEST_MAX_INFLATED_BYTES"
    echo "GROVE_LOW_MEMORY=pager caps only the process pager cache at 48 MiB. 1 uses the smaller 32 MiB profile. GROVE_SQLITE_DEFAULTS=1 leaves SQLite settings alone."
    echo "GROVE_LOW_MEMORY=engine opts larger Linux hosts into two allocator arenas for the embedded engine. GROVE_ENGINE_DEFAULTS=1 takes precedence."
    echo "restart rsyncs with --delete into GROVE_DIR and replaces GROVE_CONTAINER; sh rsyncs too, and needs both named"
    echo "build rsyncs, builds the addon and installs, and starts nothing"
    echo "start syncs nothing: it creates GROVE_CONTAINER on the named volume GROVE_DATA_VOLUME, starts it, waits for it and prints its id;"
    echo "  it removes nothing, so a container of that name already there is a refusal; GROVE_CIDFILE gets the id as soon as it exists;"
    echo "  GROVE_LABEL (key=value) labels the container, so a caller can find it even when it was made but its id never reached it;"
    echo "  GROVE_HOST=local runs it on this machine"
    exit 0 ;;
  restart|logs|sh|build|start) ;;
  *) echo "usage: GROVE_HOST=root@<server> scripts/dev.sh [restart|logs|sh <cmd>|build|start]" >&2; exit 2 ;;
esac
HOST=${GROVE_HOST:?set GROVE_HOST to the server, as user@host (ssh)}
if [ "$CMD" = sh ] && { [ -z "${GROVE_DIR:-}" ] || [ -z "${GROVE_CONTAINER:-}" ]; }; then
  echo "dev.sh sh syncs with --delete into GROVE_DIR: name it and GROVE_CONTAINER (the main instance: GROVE_CONTAINER=grove GROVE_DIR=/root/grove)" >&2
  exit 2
fi
if [ "$CMD" = start ]; then
  { [ -n "${GROVE_DIR:-}" ] && [ -n "${GROVE_CONTAINER:-}" ]; } || { echo "dev.sh start needs GROVE_DIR and GROVE_CONTAINER named" >&2; exit 2; }
  [ "$GROVE_CONTAINER" != grove ] && [ "$(printf '%s' "$GROVE_DIR" | tr -s /)" != /root/grove ] && [ "$(printf '%s' "$GROVE_DIR" | tr -s /)" != /root/grove/ ] ||
    { echo "dev.sh start runs a benchmark's instance; grove and /root/grove are the main instance's" >&2; exit 2; }
fi
NAME=${GROVE_CONTAINER:-grove}
DIR=${GROVE_DIR:-/root/grove}
PORT=${GROVE_PORT:-8787}
MEM=${GROVE_MEMORY:-2g}
REQUEST_MIB=${GROVE_REQUEST_MEMORY_MIB:-1152}
[[ $REQUEST_MIB =~ ^[0-9]+$ ]] || { echo "GROVE_REQUEST_MEMORY_MIB must be a whole number of MiB" >&2; exit 2; }
SQLITE_ENV="-e RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES=1024"
if [ "${GROVE_LOW_MEMORY:-0}" = pager ]; then
  SQLITE_ENV="$SQLITE_ENV -e RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=49152"
elif [ "${GROVE_LOW_MEMORY:-0}" = 1 ]; then
  SQLITE_ENV="$SQLITE_ENV -e RIVETKIT_SQLITE_OPT_PAGER_CACHE_SIZE_KIB=1024 -e RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=32768 -e RIVETKIT_SQLITE_OPT_VFS_STAGING_CACHE_TTL_MS=1000"
fi
[ "${GROVE_SQLITE_DEFAULTS:-0}" = 1 ] && SQLITE_ENV=
NODE_MEMORY_ENV="-e MALLOC_MMAP_THRESHOLD_=65536"
NODE_FLAGS="--max-semi-space-size=4"
if [ "${GROVE_NODE_DEFAULTS:-0}" = 1 ]; then NODE_MEMORY_ENV=; NODE_FLAGS=; fi
ENGINE_ENV=
if [ "${GROVE_ENGINE_DEFAULTS:-0}" = 1 ]; then
  ENGINE_ENV=" -e GROVE_ENGINE_DEFAULTS=1"
elif [ "${GROVE_LOW_MEMORY:-0}" = engine ]; then
  ENGINE_ENV=" -e GROVE_LOW_MEMORY=engine"
fi
SELFHOST=${SELFHOST:-0}
ENVFLAG=; WHERE="with its own engine"
if [ "$SELFHOST" = 1 ]; then ENVFLAG="--env-file /root/rivet-cp/node.env"; WHERE="on the self-hosted control plane"; fi
if [ "$NAME" = grove ]; then
  NET="--network host"
else
  NET="-p 127.0.0.1:$PORT:8787 -e GROVE_LISTEN=0.0.0.0 -e GROVE_PUBLIC_URL=http://127.0.0.1:$PORT"
fi
IMAGE=docker.io/library/node:22-bookworm-slim
RUST_IMAGE=docker.io/library/rust:1.99.1-slim-bookworm
TEST_HOOKS=${GROVE_TEST_HOOKS:-1}
TEST_LIMITS=
for v in GROVE_TEST_MAX_PUSH_BYTES GROVE_TEST_MAX_OBJECTS GROVE_TEST_MAX_INFLATED_BYTES; do
  if [ -n "${!v:-}" ]; then TEST_LIMITS="$TEST_LIMITS -e $v=${!v}"; fi
done
BUILD="cd $DIR && mkdir -p .cargo-registry && podman run --rm --memory $MEM -e RUSTUP_TOOLCHAIN=1.99.1 -v $DIR:/w -v $DIR/.cargo-registry:/usr/local/cargo/registry -w /w $RUST_IMAGE scripts/build-addon.sh --release"
INSTALL="( [ -d node_modules ] && cmp -s pnpm-lock.yaml .installed || (rm -rf node_modules && podman run --rm --memory $MEM -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 -v $DIR:/w -w /w $IMAGE sh -c 'corepack enable && pnpm install --frozen-lockfile' >/dev/null && cp pnpm-lock.yaml .installed) )"
RUNS="--name $NAME --memory $MEM $NET -e GROVE_REQUEST_MEMORY_MIB=$REQUEST_MIB -e MALLOC_ARENA_MAX=2 $NODE_MEMORY_ENV $SQLITE_ENV$ENGINE_ENV $ENVFLAG -e GROVE_TEST_HOOKS=$TEST_HOOKS$TEST_LIMITS ${GROVE_ENV:-} -v $DIR:/w"
HEALTH="node -e 'fetch(\"http://127.0.0.1:6420/health\").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))'"
cd "$(dirname "$0")/.."
if [ "$CMD" != start ]; then
  rsync -a --delete --exclude node_modules --exclude data --exclude .git --exclude .installed --exclude tools \
    --exclude target --exclude '*.node' --exclude /.cargo-registry ./ "$HOST:$DIR/"
  ssh "$HOST" "echo $(git rev-parse --short HEAD)$(git diff --quiet HEAD -- . 2>/dev/null || echo +) > $DIR/.revision"
fi
case "$CMD" in
  restart)
    ssh "$HOST" "$BUILD"
    ssh "$HOST" "cd $DIR && mkdir -p data && \
      $INSTALL && \
      podman rm -f --ignore $NAME >/dev/null && \
      podman run -d $RUNS -v $DIR/data:/root/.rivetkit -w /w/packages/rivet $IMAGE node --require tsx/preflight --import tsx $NODE_FLAGS src/server.ts >/dev/null || \
      { echo \"$NAME was not restarted: the install, the removal of the old container or the start failed\" >&2; exit 1; }; \
      for i in \$(seq 1 90); do curl -s -o /dev/null http://127.0.0.1:$PORT/ && podman exec $NAME $HEALTH 2>/dev/null && break; sleep 1; done; \
      podman logs $NAME 2>/dev/null | grep -q '^grove: git on .*\\.git\$' || { echo \"$NAME did not come up: its log has no start line (scripts/dev.sh logs)\" >&2; exit 1; }; \
      echo $NAME up $WHERE" ;;
  build)
    ssh "$HOST" "$BUILD"
    ssh "$HOST" "cd $DIR && $INSTALL" ;;
  start)
    VOLUME=${GROVE_DATA_VOLUME:-}
    [[ $VOLUME =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || { echo "dev.sh start needs GROVE_DATA_VOLUME, the name of a volume (letters, digits, . _ -), got '$VOLUME'" >&2; exit 2; }
    CID=; [ -z "${GROVE_CIDFILE:-}" ] || CID="--cidfile $(printf '%q' "$GROVE_CIDFILE")"
    LABEL=${GROVE_LABEL:-}
    [ -z "$LABEL" ] || [[ $LABEL =~ ^[a-z0-9.-]+=[A-Za-z0-9._-]+$ ]] || { echo "dev.sh start: GROVE_LABEL is key=value in letters, digits, . _ -, got '$LABEL'" >&2; exit 2; }
    [ -z "$LABEL" ] || CID="$CID --label $LABEL"
    START="cd $DIR && id=\$(podman create $CID $RUNS -v $VOLUME:/root/.rivetkit -w /w/packages/rivet $IMAGE node --require tsx/preflight --import tsx $NODE_FLAGS src/server.ts) && echo \$id && { podman start \$id >/dev/null || exit 1; } && \
      for i in \$(seq 1 90); do curl -s -o /dev/null http://127.0.0.1:$PORT/ && podman exec \$id $HEALTH 2>/dev/null && break; sleep 1; done; \
      podman logs \$id 2>/dev/null | grep -q '^grove: git on .*\\.git\$' || { echo \"$NAME did not come up: its log has no start line\" >&2; exit 1; }"
    if [ "$HOST" = local ]; then bash -c "$START"; else ssh "$HOST" "$START"; fi ;;
  logs) ssh "$HOST" "podman logs --tail ${2:-50} $NAME" ;;
  sh) shift; ssh "$HOST" "cd $DIR && GROVE_CONTAINER=$NAME GROVE_DIR=$DIR GROVE_PORT=$PORT $*" ;;
esac
