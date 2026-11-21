#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  -h|--help)
    echo "usage: GROVE_HOST=root@<server> scripts/selfhost.sh"
    echo "env: RIVET_ENGINE_VERSION=3.1.1"
    exit 0 ;;
esac
HOST=${GROVE_HOST:?set GROVE_HOST to the server, as user@host (ssh)}
VERSION=${RIVET_ENGINE_VERSION:-3.1.1}
ssh "$HOST" VERSION="$VERSION" 'bash -s' <<'REMOTE'
set -euo pipefail
mkdir -p /root/rivet-cp/log /root/rivet-cp/objects && cd /root/rivet-cp
cat > rivet.json <<JSON
{
	"storage": {
		"log_directory": "/var/lib/rivet/log",
		"auto_provision_partitions": 1,
		"balancing": { "enabled": false },
		"log_shard": { "max_disk_bytes": 1073741824 },
		"cold_store": { "disk_cache_bytes": 536870912 }
	},
	"object_storage": {
		"primary": { "file_system": { "path": "/var/lib/rivet/objects" } }
	},
	"telemetry": { "enabled": false }
}
JSON
umask 077
[ -f token ] || openssl rand -hex 32 > token
printf "RIVET__AUTH__ADMIN_TOKEN=%s\n" "$(cat token)" > engine.env
printf "RIVET_ENDPOINT=http://default:%s@127.0.0.1:6420\n" "$(cat token)" > node.env
podman rm -f rivet-cp >/dev/null 2>&1 || true
podman run -d --name rivet-cp --memory 1g --restart unless-stopped -p 127.0.0.1:6420:6420 \
  --env-file /root/rivet-cp/engine.env \
  -v /root/rivet-cp/rivet.json:/etc/rivet/config.json:ro \
  -v /root/rivet-cp/log:/var/lib/rivet/log -v /root/rivet-cp/objects:/var/lib/rivet/objects \
  "docker.io/rivetdev/engine:$VERSION" >/dev/null
for i in $(seq 1 60); do curl -sf http://127.0.0.1:6420/health >/dev/null && break; sleep 1; done
curl -s http://127.0.0.1:6420/health; echo
curl -s -X PUT "http://127.0.0.1:6420/pools/default?namespace=default" -H "Authorization: Bearer $(cat token)" -H "Content-Type: application/json" -d "{}" >/dev/null
echo "control plane up; pool 'default' ready"
REMOTE
