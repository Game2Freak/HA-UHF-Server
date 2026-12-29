#!/usr/bin/env bash
# Run on a Docker host with internet access. No images are pushed anywhere.
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
container="uhf-ha-smoke-$$"
cleanup() {
  docker logs "$container" 2>/dev/null || true
  docker rm -f "$container" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p "$work/data" "$work/media"
cat > "$work/data/options.json" <<'JSON'
{"server_password":"smoke-test-only-password","monitor_token":"smoke-test-only-token-12345","scan_interval":60}
JSON
docker build --pull -t uhf-ha:smoke ./uhf_server
docker run --rm --entrypoint /usr/local/bin/uhf-ha-mkvmerge uhf-ha:smoke --version
docker run -d --name "$container" --init -v "$work/data:/data" -v "$work/media:/media" -p 127.0.0.1:18000:8000 -p 127.0.0.1:18099:8099 uhf-ha:smoke
for attempt in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:18099/health >/dev/null; then break; fi
  sleep 2
done
curl -fsS http://127.0.0.1:18099/health
curl -fsS -H 'X-UHF-Monitor-Token: smoke-test-only-token-12345' http://127.0.0.1:18099/api/status | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["status"] == "online" and d["disk_ok"] and d["scan_ok"] and d["recording_folders"] == 0; print(d["uhf_version"])'
test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18099/api/status)" = 401
test -d "$work/data/uhf"
test -d "$work/media/uhf"
docker stop -t 55 "$container"

