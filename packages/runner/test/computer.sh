#!/bin/sh
set -eu

# Playwright's Docker seccomp profile permits Chromium's unprivileged sandbox.
profile=$(mktemp)
trap 'rm -f "$profile"' EXIT
curl --fail --silent --show-error \
  https://raw.githubusercontent.com/microsoft/playwright/ae935a43d9e376e4759548f6b3c6905c7b282333/utils/docker/seccomp_profile.json \
  -o "$profile"
if [ "$(git hash-object "$profile")" != fddc05fb520affb145404e6f6f647ca96af8087d ]; then
  echo "Unexpected Playwright seccomp profile" >&2
  exit 1
fi

image=$(docker build --quiet --target commit .)
docker run --rm --init --network none --shm-size=512m \
  --env HOME=/workspace \
  --security-opt "seccomp=$profile" \
  --mount "type=bind,src=$PWD/packages/runner/test,dst=/app/packages/runner/test,readonly" \
  "$image" node --test packages/runner/test/computer.mjs
