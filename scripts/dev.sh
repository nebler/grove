#!/usr/bin/env bash
# Syncs the code to the VPS and (re)starts grove there in a Podman container.
# Usage: scripts/dev.sh [restart|logs|sh <cmd>]
set -euo pipefail
HOST=${GROVE_HOST:-root@178.105.167.141}
# SELFHOST=1: join the self-hosted control plane (rivet-cp, see scripts/selfhost.sh) instead of starting an engine.
SELFHOST=${SELFHOST:-0}
ENVFLAG=; WHERE="with its own engine"
if [ "$SELFHOST" = 1 ]; then ENVFLAG="--env-file /root/rivet-cp/node.env"; WHERE="on the self-hosted control plane"; fi
DIR=/root/grove
cd "$(dirname "$0")/.."
rsync -a --delete --exclude node_modules --exclude data --exclude .git --exclude .installed ./ "$HOST:$DIR/"
case "${1:-restart}" in
  restart)
    ssh "$HOST" "cd $DIR && mkdir -p data && \
      ( [ -d node_modules ] && cmp -s package.json .installed || (podman run --rm -v $DIR:/w -w /w docker.io/library/node:22-bookworm-slim npm install --no-audit --no-fund >/dev/null && cp package.json .installed) ) && \
      podman rm -f grove >/dev/null 2>&1; \
      podman run -d --name grove --memory 2g --network host -e MALLOC_ARENA_MAX=2 $ENVFLAG -v $DIR:/w -v $DIR/data:/root/.rivetkit -w /w docker.io/library/node:22-bookworm-slim npx tsx src/server.ts >/dev/null && \
      for i in \$(seq 1 60); do curl -sf http://127.0.0.1:6420/health >/dev/null && curl -s -o /dev/null http://127.0.0.1:8787/ && break; sleep 1; done; echo grove up $WHERE" ;;
  logs) ssh "$HOST" "podman logs --tail ${2:-50} grove" ;;
  sh) shift; ssh "$HOST" "cd $DIR && $*" ;;
esac
