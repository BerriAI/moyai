#!/usr/bin/env bash
# Runs in a new image as Moyai's agent user. An image is only published if this passes.
set -euo pipefail
test -f /app/packages/runner/dist/index.js
s=$SECONDS; litellm-sync; echo "litellm-sync: $((SECONDS-s))s"
R=/workspace/repositories/BerriAI/litellm; cd "$(mktemp -d)"
initdb -D pg -U postgres --auth=trust >/dev/null
pg_ctl -D pg -w -l pg.log -o "-c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp" start >/dev/null
createdb -h 127.0.0.1 -U postgres litellm
redis-server --port 6399 --save '' --daemonize yes >/dev/null
trap 'kill $proxy 2>/dev/null || true; pg_ctl -D pg -m immediate stop >/dev/null || true; redis-cli -p 6399 shutdown nosave || true' EXIT
echo 'model_list: [{model_name: fake, litellm_params: {model: openai/fake, api_key: none, mock_response: "it works"}}]' > config.yaml
export DATABASE_URL=postgresql://postgres@127.0.0.1:5432/litellm LITELLM_MASTER_KEY="sk-verify-$RANDOM$RANDOM"
(cd $R && prisma db push --skip-generate --schema=litellm/proxy/schema.prisma) >push.log 2>&1 || { tail -20 push.log; exit 1; }
litellm --config "$PWD/config.yaml" --port 4555 >proxy.log 2>&1 & proxy=$!
for _ in $(seq 180); do curl -sf 127.0.0.1:4555/health/readiness >ready.json && break; kill -0 $proxy || { tail -30 proxy.log; exit 1; }; sleep 1; done
grep -q '"db": *"connected"' ready.json || { cat ready.json; tail -30 proxy.log; exit 1; }
curl -sf 127.0.0.1:4555/v1/chat/completions -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H 'content-type: application/json' \
  -d '{"model":"fake","messages":[{"role":"user","content":"hi"}]}' | grep -q 'it works'
echo "OK: LiteLLM started with its database and answered a request"
