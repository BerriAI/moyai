import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { startGateway } from "../scripts/local/gateway.mjs"
import { LocalSandboxes } from "../scripts/local/sandboxes.mjs"

test("a runner does not inherit the server's keys", async t => {
  const home = mkdtempSync(join(tmpdir(), "moyai-env-"))
  const runner = join(home, "runner.mjs")
  // Stands in for the runner and answers with the environment every agent would inherit.
  writeFileSync(runner, `import { createServer } from "node:http"
const server = createServer((req, res) => res.end(JSON.stringify(process.env)))
server.listen(process.env.PORT, "127.0.0.1", () => process.send({ type: "moyai:listening", port: server.address().port }))`)
  const secrets = { LITELLM_API_KEY: "sk-gateway", MOYAI_SESSION_SECRET: "session", DATABASE_URL: "postgresql://user:pass@db/moyai", MOYAI_A2A_SECRET: "a2a", MOYAI_SETTING_ADDED_LATER: "unknown", SLACK_SIGNING_SECRET: "slack" }
  const before = { ...process.env }
  Object.assign(process.env, secrets, { MOYAI_INTERNAL_URL: "http://127.0.0.1:1", MOYAI_COMPUTER_ENABLED: "false", MY_OWN_SETTING: "kept" })
  const sandboxes = new LocalSandboxes(runner, home)
  t.after(async () => {
    await sandboxes.close()
    process.env = before
    rmSync(home, { recursive: true, force: true })
  })
  const { endpoint } = await sandboxes.allocate("one")
  const env = await (await fetch(endpoint)).json()
  assert.deepEqual(Object.keys(secrets).filter(name => name in env), [])
  // Agents still work with the settings and tools of the person running them.
  assert.equal(env.MY_OWN_SETTING, "kept")
  assert.equal(env.MOYAI_INTERNAL_URL, "http://127.0.0.1:1")
  assert.equal(env.MOYAI_COMPUTER_ENABLED, "false")
})

test("the model relay forwards model calls only", async t => {
  const seen = []
  const provider = createServer((req, res) => { seen.push(req.url); res.end("{}") }).listen(0, "127.0.0.1")
  await once(provider, "listening")
  const url = `http://127.0.0.1:${provider.address().port}`
  const relay = await startGateway({ ANTHROPIC_API_KEY: "a", ANTHROPIC_BASE_URL: url, OPENAI_API_KEY: "o", OPENAI_BASE_URL: `${url}/v1` })
  t.after(() => { relay.close(); provider.close() })
  const post = path => fetch(relay.base + path, { method: "POST", headers: { authorization: `Bearer ${relay.key}` }, body: "{}" }).then(response => response.status)
  for (const path of ["/files", "/fine_tuning/jobs", "/messages/batches", "/organization/admin_api_keys", "/messages/%2e%2e/files"]) assert.equal(await post(path), 404, path)
  assert.deepEqual(seen, [])
  for (const path of ["/messages?beta=true", "/messages/count_tokens", "/responses", "/chat/completions"]) assert.equal(await post(path), 200, path)
  assert.deepEqual(seen, ["/v1/messages?beta=true", "/v1/messages/count_tokens", "/v1/responses", "/v1/chat/completions"])
})
