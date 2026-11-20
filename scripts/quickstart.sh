#!/usr/bin/env bash
# grove on your own machine, with Docker or Podman and nothing else: docs/quickstart.md.
# Usage: scripts/quickstart.sh up | api <target> <action> [JSON args...] | logs | down
# One container, from the image node:22-bookworm-slim. It holds the repository's committed files
# (git archive HEAD), installs them with pnpm and runs packages/rivet/src/server.ts. Without
# RIVET_ENDPOINT, RivetKit starts its own Rivet engine (3.1.1, from npm) inside the container.
# Nothing is written to the checkout and no port but git's is published; `down` removes it all.
# The committed files hold no Node addon (a build, never committed) and the image no Rust, so grove
# here runs the TypeScript format layer, the default's fallback (packages/store/src/format/switch.ts),
# and `up` says so from grove's start line. The Rust, the default where the addon is built, runs
# from a checkout after scripts/build-addon.sh (docs/development.md).
# GROVE_QS_PORT (default 8787) is the port on 127.0.0.1; CONTAINER_CLI picks docker or podman.
set -euo pipefail
NAME=grove-qs
PORT=${GROVE_QS_PORT:-8787}
IMAGE=docker.io/library/node:22-bookworm-slim
CLI=${CONTAINER_CLI:-$(command -v docker >/dev/null && echo docker || echo podman)}
cd "$(dirname "$0")/.."

case "${1:-}" in
  up)
    if "$CLI" container inspect "$NAME" >/dev/null 2>&1; then
      echo "$NAME already exists; run scripts/quickstart.sh down first" >&2
      exit 1
    fi
    "$CLI" create --name "$NAME" -p "127.0.0.1:$PORT:8787" \
      -e GROVE_LISTEN=0.0.0.0 -e "GROVE_PUBLIC_URL=http://127.0.0.1:$PORT" -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
      -w /w "$IMAGE" sh -c 'corepack enable && pnpm install --frozen-lockfile --reporter=silent && cd packages/rivet && exec npx tsx src/server.ts' >/dev/null
    git archive --prefix=w/ HEAD | "$CLI" cp - "$NAME:/"
    "$CLI" start "$NAME" >/dev/null
    echo "installing and starting..."
    # Up when the front door answers and the engine is healthy.
    for _ in $(seq 1 300); do
      if "$CLI" exec "$NAME" node -e 'Promise.all([fetch("http://127.0.0.1:8787/"), fetch("http://127.0.0.1:6420/health")]).then(([, e]) => process.exit(e.ok ? 0 : 1), () => process.exit(1))' 2>/dev/null; then
        echo "grove is up: git on http://127.0.0.1:$PORT/<namespace>/<repo>.git"
        FORMAT=$("$CLI" logs "$NAME" 2>/dev/null | sed -n 's/^grove: git on .*\.git, format //p' | tail -1)
        echo "format ${FORMAT:-unknown}"
        case "$FORMAT" in
          ts*) echo "(the quickstart runs the TypeScript format layer; for the Rust, run grove from a checkout after scripts/build-addon.sh: docs/development.md)" ;;
        esac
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
  down) "$CLI" rm -f "$NAME" >/dev/null 2>&1 || true; echo "$NAME removed" ;;
  *) echo "usage: scripts/quickstart.sh up | api <target> <action> [args...] | logs | down" >&2; exit 2 ;;
esac
