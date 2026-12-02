#!/bin/bash
# Starts the media engine and the web server; stops the container when either one exits, so
# Docker's restart policy brings both back together.
set -euo pipefail
DATA="${NOTFLIX_DATA_DIR:-/data}"
export NOTFLIX_DATA_DIR="$DATA"
cd /app

# First start: creates the data folder (settings, keys, setup code). Later starts reuse it.
node scripts/notflix-cli.mjs init
# In a container the server listens on all of the container's interfaces. Who can reach it is
# decided by the published port (compose.yaml), not by this setting.
node scripts/notflix-cli.mjs allow-lan on >/dev/null
node scripts/notflix-cli.mjs set-port 8420 >/dev/null

dotnet /app/engine/Notflix.MediaEngine.dll --data-dir "$DATA" &
engine=$!
node server.mjs --data-dir "$DATA" &
web=$!

stop() { kill -TERM "$engine" "$web" 2>/dev/null || true; }
trap stop TERM INT
set +e
wait -n "$engine" "$web"
code=$?
stop
wait
exit "$code"
