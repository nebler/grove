#!/usr/bin/env bash
set -euo pipefail
CMD=${1:-restart}
case "$CMD" in
  -h|--help)
    echo "usage: GROVE_HOST=root@<server> scripts/dev.sh [restart|logs|sh <cmd>]"
    echo "env: GROVE_CONTAINER=grove GROVE_DIR=/root/grove GROVE_PORT=8787 GROVE_MEMORY=2g GROVE_LOW_MEMORY=0 GROVE_SQLITE_DEFAULTS=0 SELFHOST=0 GROVE_TEST_HOOKS=1"
    echo "test only (docs/benchmarks.md): GROVE_TEST_MAX_PUSH_BYTES GROVE_TEST_MAX_OBJECTS GROVE_TEST_MAX_INFLATED_BYTES"
    echo "restart rsyncs with --delete into GROVE_DIR and replaces GROVE_CONTAINER; sh rsyncs too, and needs both named"
    exit 0 ;;
  restart|logs|sh) ;;
  *) echo "usage: GROVE_HOST=root@<server> scripts/dev.sh [restart|logs|sh <cmd>]" >&2; exit 2 ;;
esac
HOST=${GROVE_HOST:?set GROVE_HOST to the server, as user@host (ssh)}
if [ "$CMD" = sh ] && { [ -z "${GROVE_DIR:-}" ] || [ -z "${GROVE_CONTAINER:-}" ]; }; then
  echo "dev.sh sh syncs with --delete into GROVE_DIR: name it and GROVE_CONTAINER (the main instance: GROVE_CONTAINER=grove GROVE_DIR=/root/grove)" >&2
  exit 2
fi
NAME=${GROVE_CONTAINER:-grove}
DIR=${GROVE_DIR:-/root/grove}
PORT=${GROVE_PORT:-8787}
MEM=${GROVE_MEMORY:-2g}
SQLITE_ENV="-e RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES=1024"
if [ "${GROVE_LOW_MEMORY:-0}" = 1 ]; then
  SQLITE_ENV="$SQLITE_ENV -e RIVETKIT_SQLITE_OPT_PAGER_CACHE_SIZE_KIB=1024 -e RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=32768 -e RIVETKIT_SQLITE_OPT_VFS_STAGING_CACHE_TTL_MS=1000"
fi
[ "${GROVE_SQLITE_DEFAULTS:-0}" = 1 ] && SQLITE_ENV=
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
cd "$(dirname "$0")/.."
rsync -a --delete --exclude node_modules --exclude data --exclude .git --exclude .installed --exclude tools \
  --exclude target --exclude '*.node' --exclude /.cargo-registry ./ "$HOST:$DIR/"
ssh "$HOST" "echo $(git rev-parse --short HEAD)$(git diff --quiet HEAD -- . 2>/dev/null || echo +) > $DIR/.revision"
case "$CMD" in
  restart)
    ssh "$HOST" "cd $DIR && mkdir -p .cargo-registry && podman run --rm --memory $MEM -e RUSTUP_TOOLCHAIN=1.99.1 -v $DIR:/w -v $DIR/.cargo-registry:/usr/local/cargo/registry -w /w $RUST_IMAGE scripts/build-addon.sh --release"
    ssh "$HOST" "cd $DIR && mkdir -p data && \
      ( [ -d node_modules ] && cmp -s pnpm-lock.yaml .installed || (rm -rf node_modules && podman run --rm --memory $MEM -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 -v $DIR:/w -w /w $IMAGE sh -c 'corepack enable && pnpm install --frozen-lockfile' >/dev/null && cp pnpm-lock.yaml .installed) ) && \
      podman rm -f --ignore $NAME >/dev/null && \
      podman run -d --name $NAME --memory $MEM $NET -e MALLOC_ARENA_MAX=2 $SQLITE_ENV $ENVFLAG -e GROVE_TEST_HOOKS=$TEST_HOOKS$TEST_LIMITS ${GROVE_ENV:-} -v $DIR:/w -v $DIR/data:/root/.rivetkit -w /w/packages/rivet $IMAGE npx tsx src/server.ts >/dev/null && \
      for i in \$(seq 1 90); do curl -s -o /dev/null http://127.0.0.1:$PORT/ && podman exec $NAME node -e 'fetch(\"http://127.0.0.1:6420/health\").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' 2>/dev/null && break; sleep 1; done; \
      podman logs $NAME 2>/dev/null | grep -q '^grove: git on .*\\.git\$' || { echo \"$NAME did not come up: its log has no start line (scripts/dev.sh logs)\" >&2; exit 1; }; \
      echo $NAME up $WHERE" ;;
  logs) ssh "$HOST" "podman logs --tail ${2:-50} $NAME" ;;
  sh) shift; ssh "$HOST" "cd $DIR && GROVE_CONTAINER=$NAME GROVE_DIR=$DIR GROVE_PORT=$PORT $*" ;;
esac
