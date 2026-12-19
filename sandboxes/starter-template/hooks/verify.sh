#!/usr/bin/env bash
set -euo pipefail

echo "Verifying Moyai sandbox plugin image..."
node --version
test -f /app/packages/runner/dist/index.js
java -version
mvn -version
echo "OK: sandbox image meets the Moyai runner contract."
