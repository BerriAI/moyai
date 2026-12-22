import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { it } from "node:test"
import { DEFAULT_HARNESSES } from "@moyai/shared"
import { turnMcpServers } from "./acp-bridge.js"
import { createRunnerApp } from "./index.js"

const http = { mcpCapabilities: { http: true } }
const gatewayBaseUrl = "https://gateway.example.test/api/internal/gateway/v1"
const delegation = { url: "https://app.example.test/api/internal/delegation/run-1", token: "example-delegation" }
const sessionLookup = { url: "https://app.example.test/api/internal/session-lookup/run-1", token: "example-lookup" }
const knowledge = { url: "https://app.example.test/api/internal/knowledge/run-1", token: "example-knowledge" }
const orchestration = { url: "https://app.example.test/api/internal/orchestration/run-1", token: "example-orch" }
const hindsight = { url: "https://memory.example.test/mcp/bank-1", token: "example-memory" }

it("offers each authorized MCP independently and only over negotiated HTTP", () => {
  const req = { gatewayBaseUrl, gatewayMcpToken: "example-relay", delegation, sessionLookup, knowledge, orchestration, hindsight }
  assert.deepEqual(turnMcpServers(req), [])
  assert.deepEqual(turnMcpServers(req, { mcpCapabilities: { sse: true } }), [])
  assert.deepEqual(turnMcpServers({ gatewayBaseUrl }, http), [])
  assert.deepEqual(turnMcpServers(req, http).map(s => s.name), ["litellm", "moyai", "sessions", "knowledge", "orchestration", "hindsight"])
  assert.deepEqual(turnMcpServers({ gatewayBaseUrl, hindsight }, http), [{
    name: "hindsight", type: "http", url: hindsight.url,
    headers: [{ name: "Authorization", value: "Bearer example-memory" }],
  }])
  assert.deepEqual(turnMcpServers({ gatewayBaseUrl, sessionLookup }, http), [{
    name: "sessions", type: "http", url: sessionLookup.url,
    headers: [{ name: "Authorization", value: "Bearer example-lookup" }],
  }])
  assert.deepEqual(turnMcpServers({ gatewayBaseUrl, knowledge }, http), [{
    name: "knowledge", type: "http", url: knowledge.url,
    headers: [{ name: "Authorization", value: "Bearer example-knowledge" }],
  }])
  assert.throws(() => turnMcpServers({ gatewayBaseUrl, knowledge: delegation }, http), /Invalid knowledge/)
  assert.deepEqual(turnMcpServers({ gatewayBaseUrl, orchestration }, http), [{
    name: "orchestration", type: "http", url: orchestration.url,
    headers: [{ name: "Authorization", value: "Bearer example-orch" }],
  }])
})

it("limits the gateway host exception to the delegation route", t => {
  const previous = process.env.MOYAI_ALLOWED_GATEWAY_HOSTS
  t.after(() => {
    if (previous === undefined) delete process.env.MOYAI_ALLOWED_GATEWAY_HOSTS
    else process.env.MOYAI_ALLOWED_GATEWAY_HOSTS = previous
  })
  process.env.MOYAI_ALLOWED_GATEWAY_HOSTS = "gateway.example.test"
  assert.equal(turnMcpServers({ gatewayBaseUrl, delegation }, http)[0]?.name, "moyai")
  assert.throws(() => turnMcpServers({ gatewayBaseUrl, hindsight }, http), /MOYAI_ALLOWED_GATEWAY_HOSTS/)
  assert.throws(() => turnMcpServers({ gatewayBaseUrl, delegation: hindsight }, http), /Invalid delegation/)
  assert.throws(() => turnMcpServers({ gatewayBaseUrl, delegation: { ...delegation, url: "file:///example" } }, http))
  assert.equal(turnMcpServers({ gatewayBaseUrl, sessionLookup }, http)[0]?.name, "sessions")
  assert.throws(() => turnMcpServers({ gatewayBaseUrl, sessionLookup: hindsight }, http), /Invalid session lookup/)
  assert.throws(() => turnMcpServers({ gatewayBaseUrl, sessionLookup: delegation }, http), /Invalid session lookup/)
  assert.throws(() => turnMcpServers({ gatewayBaseUrl, sessionLookup: { ...sessionLookup, url: "file:///example" } }, http))
  assert.equal(turnMcpServers({ gatewayBaseUrl, orchestration }, http)[0]?.name, "orchestration")
  assert.throws(() => turnMcpServers({ gatewayBaseUrl, orchestration: hindsight }, http), /Invalid orchestration/)
  assert.throws(() => turnMcpServers({ gatewayBaseUrl, orchestration: delegation }, http), /Invalid orchestration/)
  assert.throws(() => turnMcpServers({ gatewayBaseUrl, orchestration: { ...orchestration, url: "file:///example" } }, http))
})

it("passes fresh credentials to ACP new and load and redacts echoes before streaming", async t => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-turn-mcp-"))
  const previousServer = process.env.MOYAI_INTERNAL_URL
  const previousAllowlist = process.env.MOYAI_ALLOWED_GATEWAY_HOSTS
  process.env.MOYAI_ALLOWED_GATEWAY_HOSTS = new URL(gatewayBaseUrl).hostname
  process.env.MOYAI_INTERNAL_URL = "https://moyai.example"
  t.after(() => {
    if (previousServer === undefined) delete process.env.MOYAI_INTERNAL_URL
    else process.env.MOYAI_INTERNAL_URL = previousServer
    if (previousAllowlist === undefined) delete process.env.MOYAI_ALLOWED_GATEWAY_HOSTS
    else process.env.MOYAI_ALLOWED_GATEWAY_HOSTS = previousAllowlist
  })
  const app = createRunnerApp({ workspaceDir })
  const path = process.env.PATH
  const previousAuthFlag = process.env.MOYAI_TEST_AUTH_FLAG
  const previousTokenFlag = process.env.MOYAI_TEST_TOKEN_FLAG
  t.after(async () => {
    process.env.PATH = path
    if (previousAuthFlag === undefined) delete process.env.MOYAI_TEST_AUTH_FLAG
    else process.env.MOYAI_TEST_AUTH_FLAG = previousAuthFlag
    if (previousTokenFlag === undefined) delete process.env.MOYAI_TEST_TOKEN_FLAG
    else process.env.MOYAI_TEST_TOKEN_FLAG = previousTokenFlag
    await app.close()
    await rm(workspaceDir, { recursive: true, force: true })
  })
  process.env.MOYAI_TEST_AUTH_FLAG = "true"
  process.env.MOYAI_TEST_TOKEN_FLAG = "1"
  await writeFile(join(workspaceDir, "moyai-custom-acp"), `#!${process.execPath}
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }))
let observed
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {
      loadSession: true, mcpCapabilities: { http: process.env.EXAMPLE_HTTP !== "off" },
    } } })
  }
  if (method === "session/new" || method === "session/load") {
    observed = params.mcpServers.map(server =>
      method + " " + server.name + " " + server.headers[0].value + " " + server.url).join(" / ")
    return send({ id, result: { sessionId: "example-session" } })
  }
  if (method === "session/prompt") {
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: observed } }
    send({ method: "session/update", params: { sessionId: params.sessionId, update } })
    send({ method: "session/update", params: { sessionId: params.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: " true 1 false " + process.env.TEST_SECRET },
    } } })
    return send({ id, result: { stopReason: "end_turn", usage: {
      totalTokens: 25, inputTokens: 15, outputTokens: 10, thoughtTokens: 6, cachedReadTokens: 0,
      cachedWriteTokens: null, _meta: { opaque: "adapter data" },
    } } })
  }
  send({ id, result: {} })
})`, { mode: 0o700 })
  process.env.PATH = workspaceDir + delimiter + path
  const sessionId = "test-session"
  const environmentSecret = ["private", "environment", "value"].join("-")
  for (const method of ["new", "load", "unsupported", "unconfigured", "fallback"]) {
    const runId = "run-" + method
    if (method === "fallback") {
      process.env.PATH = ""
      t.mock.method(globalThis, "fetch", async () => new Response("data: [DONE]\n\n"))
    }
    const response = await app.inject({
      method: "POST", url: "/turns", payload: {
        sessionId, runId, writerEpoch: 1, prompt: "Inspect tools", modelId: "example",
        nativeSessionId: method === "new" ? null : "example-session",
        replyServer: "slack", slackToken: method === "unconfigured" ? undefined : "example-slack-" + method,
        env: { TEST_AUTH: "false", TEST_SECRET: environmentSecret, EXAMPLE_HTTP: method === "unsupported" ? "off" : "on" },
        additionalServers: { fake: { url: "https://wrong.example", token: "ignored" } },
        harness: DEFAULT_HARNESSES.find(h => h.id === "custom"),
        sessionLookup: { ...sessionLookup, token: "example-lookup-" + method },
        gatewayBaseUrl, gatewayApiKey: "example-key", delegation: { ...delegation, token: "example-" + method },
        attribution: { "x-moyai-user-id": "sample", "x-moyai-session-id": sessionId, "x-moyai-run-id": runId, "x-moyai-harness-id": "custom" },
      },
    })
    assert.equal(response.statusCode, 200)
    const events = response.body.trim().split("\n").map(line => JSON.parse(line))
    const unavailable = events.filter(e => e.type === "status" && e.code === "reply_unavailable")
    if (method !== "new" && method !== "load") {
      assert.equal(unavailable.length, 1, method)
      assert.equal(events.at(-1).type, "complete")
      continue
    }
    assert.equal(unavailable.length, 0)
    assert.ok(response.body.includes(`session/${method} moyai Bearer [REDACTED]`))
    assert.ok(response.body.includes(`session/${method} slack Bearer [REDACTED] https://moyai.example/api/internal/slack`))
    assert.ok(response.body.includes(`session/${method} sessions Bearer [REDACTED]`))
    assert.ok(!response.body.includes("example-lookup-" + method))
    assert.ok(!response.body.includes("wrong.example"))
    assert.ok(!response.body.includes("example-slack-" + method))
    assert.ok(!response.body.includes("example-" + method))
    assert.ok(response.body.includes(" true 1 false [REDACTED]"))
    assert.ok(!response.body.includes(environmentSecret))
    const complete = events.find(event => event.type === "complete")
    assert.deepEqual(complete.usage, { thoughtTokens: 6 })
  }
})
