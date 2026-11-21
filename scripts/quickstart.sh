#!/usr/bin/env bash
# grove on your own machine, with Docker or Podman and nothing else: docs/quickstart.md.
# Usage: scripts/quickstart.sh up | api <target> <action> [JSON args...] | logs | down
# Builds the Rust Node addon with cargo inside rust:1.99.1-slim-bookworm (matching the container's
# Debian bookworm glibc and architecture), copies it into a node:22-bookworm-slim container with
# the repository's committed files (git archive HEAD), installs with pnpm and runs
# packages/rivet/src/server.ts. Without RIVET_ENDPOINT, RivetKit starts its own Rivet engine
# (3.1.1, from npm) inside the container. Nothing is written to the checkout and no port but git's
# is published; `down` removes it all.
# GROVE_QS_PORT (default 8787) is the port on 127.0.0.1; CONTAINER_CLI picks docker or podman.
set -euo pipefail
NAME=grove-qs
BUILDER=$NAME-build
PORT=${GROVE_QS_PORT:-8787}
IMAGE=docker.io/library/node:22-bookworm-slim
RUST_IMAGE=${GROVE_QS_RUST_IMAGE:-docker.io/library/rust:1.99.1-slim-bookworm}
CLI=${CONTAINER_CLI:-$(command -v docker >/dev/null && echo docker || echo podman)}
cd "$(dirname "$0")/.."

case "${1:-}" in
  -h|--help)
    echo "usage: scripts/quickstart.sh up | api <target> <action> [args...] | logs | down"
    echo "env: GROVE_QS_PORT=8787 GROVE_QS_RUST_IMAGE CONTAINER_CLI"
    exit 0 ;;
  up)
    if "$CLI" container inspect "$NAME" >/dev/null 2>&1; then
      echo "$NAME already exists; run scripts/quickstart.sh down first" >&2
      exit 1
    fi
    "$CLI" rm -f "$BUILDER" >/dev/null 2>&1 || true
    trap '"$CLI" rm -f "$BUILDER" >/dev/null 2>&1 || true' EXIT
    echo "building the Node addon with cargo..."
    "$CLI" create --name "$BUILDER" -e RUSTUP_TOOLCHAIN=1.99.1 -w /w "$RUST_IMAGE" \
      sh -c 'command -v cargo >/dev/null 2>&1 || { echo "quickstart.sh: cargo is missing; cannot build the Node addon" >&2; exit 1; }; scripts/build-addon.sh --release' >/dev/null
    git archive --prefix=w/ HEAD | "$CLI" cp - "$BUILDER:/"
    "$CLI" start -a "$BUILDER"
    "$CLI" create --name "$NAME" -p "127.0.0.1:$PORT:8787" \
      -e GROVE_LISTEN=0.0.0.0 -e "GROVE_PUBLIC_URL=http://127.0.0.1:$PORT" -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
      -w /w "$IMAGE" sh -c 'corepack enable && pnpm install --frozen-lockfile --reporter=silent && cd packages/rivet && exec npx tsx src/server.ts' >/dev/null
    git archive --prefix=w/ HEAD | "$CLI" cp - "$NAME:/"
    "$CLI" cp "$BUILDER:/w/crates/format-napi/grove-format.node" - | "$CLI" cp - "$NAME:/w/crates/format-napi/"
    "$CLI" rm -f "$BUILDER" >/dev/null 2>&1 || true
    trap - EXIT
    "$CLI" start "$NAME" >/dev/null
    echo "installing and starting..."
    # Up when the front door answers and the engine is healthy.
    for _ in $(seq 1 300); do
      if "$CLI" exec "$NAME" node -e 'Promise.all([fetch("http://127.0.0.1:8787/"), fetch("http://127.0.0.1:6420/health")]).then(([, e]) => process.exit(e.ok ? 0 : 1), () => process.exit(1))' 2>/dev/null; then
        echo "grove is up: git on http://127.0.0.1:$PORT/<namespace>/<repo>.git"
        exit 0
      fi
      if [ "$("$CLI" container inspect -f '{{.State.Running}}' "$NAME")" != true ]; then
        echo "$NAME stopped; its last lines:" >&2
        "$CLI" logs --tail 30 "$NAME" >&2
        exit 1
      fi
      sleep 1
    done
    echo "$NAME did not come up in 5 minutes; see scripts/quickstart.sh logs" >&2
    exit 1 ;;
  api) shift; exec "$CLI" exec -w /w/packages/rivet "$NAME" npx tsx scripts/api.ts "$@" ;;
  logs) exec "$CLI" logs --tail 50 "$NAME" ;;
  down) "$CLI" rm -f "$NAME" "$BUILDER" >/dev/null 2>&1 || true; echo "$NAME removed" ;;
  *) echo "usage: scripts/quickstart.sh up | api <target> <action> [args...] | logs | down" >&2; exit 2 ;;
esac
