#!/bin/sh
set -eu

export WORKSPACE_DIR="${MOYAI_WORKSPACE_DIR:-/workspace}"
export HOME="$WORKSPACE_DIR"
mkdir -p "$WORKSPACE_DIR"

if [ "$(id -u)" = "0" ]; then
  chown 1000:1000 "$WORKSPACE_DIR"
  if [ "${MOYAI_DOCKER_ENABLED:-0}" = "1" ] && command -v dockerd >/dev/null 2>&1; then
    mkdir -p /var/log /var/run
    dockerd --host=unix:///var/run/docker.sock >/var/log/dockerd.log 2>&1 &
    # Wait briefly so docker socket group permissions can be adjusted for UID 1000.
    tries=0
    while [ "$tries" -lt 20 ] && [ ! -S /var/run/docker.sock ]; do
      tries=$((tries + 1))
      sleep 0.25
    done
    if [ -S /var/run/docker.sock ]; then
      chmod 660 /var/run/docker.sock || true
      chgrp docker /var/run/docker.sock 2>/dev/null || chmod 666 /var/run/docker.sock || true
    fi
  fi
  exec setpriv --reuid=1000 --regid=1000 --init-groups node /app/packages/runner/dist/index.js
fi

exec node /app/packages/runner/dist/index.js
