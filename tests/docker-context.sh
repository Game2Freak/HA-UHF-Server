#!/usr/bin/env bash
# Verify the *actual* Docker context, including .dockerignore filtering, without
# downloading or rebuilding the proprietary upstream image.
set -euo pipefail
cd "$(dirname "$0")/.."
# The add-on's local file and vendor COPY instructions are single-line; the
# other COPY commands import from named build stages and are not context files.
local_copies="$(awk '/^COPY[[:space:]]/ && $2 !~ /^--from=/ {print}' uhf_server/Dockerfile)"
test -n "$local_copies"
printf '%s\n' 'FROM scratch' "$local_copies" | docker build --no-cache --file - --tag uhf-ha-context-test uhf_server
docker image rm uhf-ha-context-test
