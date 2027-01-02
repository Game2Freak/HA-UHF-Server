#!/usr/bin/env bash
# Run on a Docker host with internet access. No images are pushed anywhere.
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
container="uhf-ha-smoke-$$"
cleanup() {
  docker logs "$container" 2>/dev/null || true
  docker rm -f "$container" >/dev/null 2>&1 || true
  # The container creates private root-owned directories in this mktemp
  # fixture. GitHub-hosted runners have noninteractive sudo for cleanup.
  # Never change permissions or ownership of production add-on data.
  rm -rf -- "$work" 2>/dev/null || sudo -n rm -rf -- "$work"
}
trap cleanup EXIT
mkdir -p "$work/data" "$work/media"
cat > "$work/data/options.json" <<'JSON'
{"server_password":"smoke-test-only-password","monitor_token":"smoke-test-only-token-12345","scan_interval":60,"plex_export":true}
JSON
docker build --pull -t uhf-ha:smoke ./uhf_server
docker run --rm --entrypoint /usr/local/bin/uhf-ha-mkvmerge uhf-ha:smoke --version
docker run -d --name "$container" --init -v "$work/data:/data" -v "$work/media:/media" -p 127.0.0.1:18000:8000 -p 127.0.0.1:18099:8099 uhf-ha:smoke
wait_ready() {
  for attempt in $(seq 1 60); do
    if curl -fsS -H 'X-UHF-Monitor-Token: smoke-test-only-token-12345' http://127.0.0.1:18099/api/status 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["status"] == "online" and d["disk_ok"] and d["scan_ok"] and d["recording_folders"] == 0 and d["recording_api_status"] == "ok" and d["plex_export_inventory_status"] == "ok" and d["plex_export_reserve_gib"] == 2 and d["plex_export_free_gib"] is not None' 2>/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}
wait_ready
curl -fsS http://127.0.0.1:18099/health
test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18099/api/status)" = 401
# Test the ordinary UHF login and recordings API used by Ingress, metadata
# and Plex export. All credentials are synthetic and container-local.
check_auth() {
python3 - <<'PYSMOKE'
import json
from urllib.request import Request, urlopen
base = "http://127.0.0.1:18000"
def call(route, body=None, token=None):
    headers = {"Accept": "application/json"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    req = Request(base + route, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    with urlopen(req, timeout=15) as response:
        raw = response.read()
        return json.loads(raw) if raw else None
with urlopen(base + "/", timeout=15) as response:
    assert response.status == 200 and response.read(65536)
auth = call("/auth/password-login", {"server_password":"smoke-test-only-password", "device_id":"ha-ci-smoke"})
token = auth["id_token"]
assert isinstance(token,str) and token
try:
    data = call("/dvr/recordings",token=token)
    recordings = data if isinstance(data,list) else data["recordings"]
    assert isinstance(recordings,list) and len(recordings)==0
finally:
    # Logout response need not contain JSON.
    req = Request(base + "/auth/logout", method="POST", headers={"Authorization":"Bearer "+token})
    with urlopen(req,timeout=15) as response:
        assert 200 <= response.status < 300
print("UHF normal login and recordings API passed")
PYSMOKE
}
check_auth

test -d "$work/data/uhf"
test -d "$work/media/uhf"
test -d "$work/media/uhf-plex"
docker exec "$container" test -s /data/uhf/activity-history.json
# Restart with the same persistent app data and media. Verify the wrapper can
# reuse those locations and the configured authentication without a reset.
docker stop -t 55 "$container"
docker start "$container"
wait_ready
check_auth
docker exec "$container" test -s /data/uhf/activity-history.json
docker stop -t 55 "$container"

