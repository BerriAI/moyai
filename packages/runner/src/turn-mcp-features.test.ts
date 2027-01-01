// Characterization tests for which MCP servers a turn hands its harness, driven through
// POST /turns with a recording ACP adapter. They pin today's behaviour ahead of the
// core/durable refactor (#2114), so they assert on what the adapter receives, not on how
// the runner assembles the list.
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { it, type TestContext } from "node:test"
import { DEFAULT_HARNESSES } from "@moyai/shared"
import { gatewayMcpServers, turnMcpServers } from "./acp-bridge.js"
import { createRunnerApp } from "./index.js"

const server = "https://moyai.example.test"
const gatewayBaseUrl = server + "/api/internal/gateway/v1"
const grants = {
  delegation: { url: server + "/api/internal/delegation/run-1", token: "example-delegation-grant" },
  sessionLookup: { url: server + "/api/internal/session-lookup/run-1", token: "example-lookup-grant" },
  knowledge: { url: server + "/api/internal/knowledge/run-1", token: "example-knowledge-grant" },
  orchestration: { url: server + "/api/internal/orchestration/run-1", token: "example-orchestration-grant" },
}

type Observed = {
  method: string
  servers: Array<{ name: string; type: string; url: string; headers: string[] }>
  // For each server the test asks about: the HTTP status of an MCP initialize with and without its credential.
  // `tokens` holds the Authorization value of every server that came with one.
  probes: Record<string, { granted: number; anonymous?: number; wrongToken?: number }>
  tokens: Record<string, string>
}

// The adapter records the servers it is given and, at prompt time, calls the ones the test
// names. It reports through a file so the stream's redaction cannot hide a name, and repeats
// every credential it holds in its reply so the test can see the stream redact them.
const adapter = `#!${process.execPath}
const fs = require("node:fs")
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }))
let observed
const initialize = (url, authorization) => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization && { authorization }) },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "recorder", version: "1" } } }),
}).then(async response => ({ status: response.status, text: await response.text() }))
require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {
      loadSession: true, mcpCapabilities: { http: process.env.RECORDER_HTTP !== "off" },
    } } })
  }
  if (method === "session/new" || method === "session/load") {
    observed = { method, mcpServers: params.mcpServers }
    return send({ id, result: { sessionId: "recorded-session" } })
  }
  if (method === "session/prompt") {
    const probes = {}, tokens = {}
    const probed = (process.env.RECORDER_PROBE || "").split(",")
    for (const server of observed.mcpServers) {
      const authorization = server.headers.find(header => header.name === "Authorization")?.value
      if (authorization) tokens[server.name] = authorization
      if (!probed.includes(server.name)) continue
      probes[server.name] = { granted: (await initialize(server.url, authorization)).status }
      if (!authorization) continue
      probes[server.name].anonymous = (await initialize(server.url)).status
      probes[server.name].wrongToken = (await initialize(server.url, "Bearer " + "0".repeat(64))).status
    }
    fs.writeFileSync(process.env.RECORDER_FILE, JSON.stringify({
      method: observed.method, probes, tokens,
      servers: observed.mcpServers.map(server => ({
        name: server.name, type: server.type, url: server.url, headers: server.headers.map(header => header.name),
      })),
    }))
    send({ method: "session/update", params: { sessionId: params.sessionId, update: {
      // Echoing every credential makes the stream's redaction observable.
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: ["recorded", ...Object.values(tokens)].join(" ") },
    } } })
    return send({ id, result: { stopReason: "end_turn" } })
  }
  send({ id, result: {} })
})`

function setEnv(t: TestContext, values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

async function recordingRunner(t: TestContext, internalUrl: string | undefined = server, computer = false) {
  const root = await mkdtemp(join(tmpdir(), "moyai-turn-mcp-features-"))
  const workspaceDir = join(root, "workspace")
  const bin = join(root, "bin")
  await mkdir(workspaceDir)
  await mkdir(bin)
  await writeFile(join(bin, "moyai-custom-acp"), adapter, { mode: 0o700 })
  setEnv(t, {
    MOYAI_INTERNAL_URL: internalUrl, MOYAI_PUBLIC_URL: undefined, MOYAI_ALLOWED_GATEWAY_HOSTS: undefined,
    PATH: bin + delimiter + process.env.PATH,
  })
  const app = createRunnerApp({ workspaceDir, computer })
  await app.listen({ port: 0, host: "127.0.0.1" })
  t.after(async () => {
    await app.close()
    await rm(root, { recursive: true, force: true })
  })
  const address = app.server.address()
  assert.ok(address && typeof address !== "string")
  const local = `http://localhost:${address.port}`
  let turns = 0
  const turn = async (payload: Record<string, unknown> = {}, env: Record<string, string> = {}) => {
    const runId = `run-${++turns}`
    const file = join(root, `${runId}.json`)
    const response = await app.inject({
      method: "POST", url: "/turns", payload: {
        sessionId: "session-1", runId, writerEpoch: 1, prompt: "List your tools", modelId: "example", nativeSessionId: null,
        harness: DEFAULT_HARNESSES.find(harness => harness.id === "custom"),
        gatewayBaseUrl, gatewayApiKey: "example-gateway-key", env: { RECORDER_FILE: file, ...env },
        attribution: { "x-moyai-user-id": "user-1", "x-moyai-session-id": "session-1", "x-moyai-run-id": runId, "x-moyai-harness-id": "custom" },
        ...payload,
      },
    })
    assert.equal(response.statusCode, 200, response.body)
    const events = response.body.trim().split("\n").map(line => JSON.parse(line) as { type: string; text?: string })
    assert.equal(events.at(-1)?.type, "complete", response.body)
    const observed = JSON.parse(await readFile(file, "utf8")) as Observed
    return { ...observed, names: observed.servers.map(entry => entry.name), events, body: response.body }
  }
  return { app, turn, local }
}

const initialize = (url: string, authorization?: string) => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization && { authorization }) },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } }),
}).then(async response => { await response.text(); return response.status })

it("gives a turn with no feature grants only the background-wait server", async t => {
  const { turn, local } = await recordingRunner(t)
  const bare = await turn()
  assert.equal(bare.method, "session/new")
  assert.deepEqual(bare.servers, [{ name: "wait", type: "http", url: local + "/background-wait/mcp", headers: ["Authorization"] }])
  // A turn request cannot name servers of its own: the field is not part of the wire request.
  const injected = await turn({ additionalServers: { extra: { url: "https://other.example.test/mcp", token: "example-injected" } } })
  assert.deepEqual(injected.names, ["wait"])
})

it("adds exactly one feature's servers for each grant on the turn request", async t => {
  const { turn } = await recordingRunner(t)
  const cases: Array<[string, Record<string, unknown>, string[]]> = [
    ["gateway MCP relay", { gatewayMcpToken: "example-mcp-grant" }, ["litellm", "wait"]],
    ["gateway MCP relay with admin tools", { gatewayMcpToken: "example-mcp-grant", adminMcp: true }, ["litellm", "litellm_admin", "wait"]],
    ["admin tools without a relay grant", { adminMcp: true }, ["wait"]],
    ["skills", { skills: { token: "example-skills-grant", selected: [] } }, ["skills", "wait"]],
    ["1Password", { onePasswordGrant: "example-onepassword-grant" }, ["onepassword", "wait"]],
    ["Slack", { slackToken: "example-slack-grant" }, ["slack", "slack_files", "wait"]],
    ["image generation", { gatewayImageToken: "example-image-grant" }, ["images", "wait"]],
    ["publications", { publication: { token: "example-publication-grant", previewsEnabled: false } }, ["publications", "wait"]],
    ["voice", { gatewayScriptToken: "example-script-grant" }, ["wait", "voice"]],
    ["delegation", { delegation: grants.delegation }, ["wait", "moyai"]],
    ["session lookup", { sessionLookup: grants.sessionLookup }, ["wait", "sessions"]],
    ["knowledge", { knowledge: grants.knowledge }, ["wait", "knowledge"]],
    // Orchestration also starts the skills server, which serves the built-in orchestration skill.
    ["orchestration", { orchestration: grants.orchestration }, ["skills", "wait", "orchestration"]],
  ]
  for (const [feature, payload, expected] of cases) {
    const observed = await turn(payload)
    assert.deepEqual(observed.names, expected, feature)
  }
})

const hostedGrants = {
  skills: { token: "example-skills-grant", selected: [] }, onePasswordGrant: "example-onepassword-grant",
  slackToken: "example-slack-grant", gatewayImageToken: "example-image-grant",
  publication: { token: "example-publication-grant", previewsEnabled: false },
}
const everyGrant = { gatewayMcpToken: "example-mcp-grant", adminMcp: true, ...hostedGrants, ...grants }
const grantValues = ["example-mcp-grant", "example-skills-grant", "example-onepassword-grant", "example-slack-grant",
  "example-image-grant", "example-publication-grant", "example-script-grant", ...Object.values(grants).map(grant => grant.token)]

it("hands the harness every granted server in a stable order, each with one bearer credential", async t => {
  const { turn, local } = await recordingRunner(t)
  const observed = await turn(everyGrant)
  const headers = ["Authorization"]
  assert.deepEqual(observed.servers, [
    { name: "litellm", type: "http", url: server + "/api/internal/gateway/mcp", headers },
    { name: "litellm_admin", type: "http", url: server + "/api/internal/gateway/admin/mcp", headers },
    { name: "skills", type: "http", url: local + "/skills/mcp", headers },
    { name: "onepassword", type: "http", url: local + "/onepassword/mcp", headers },
    { name: "slack", type: "http", url: server + "/api/internal/slack", headers },
    { name: "slack_files", type: "http", url: local + "/slack-files/mcp", headers },
    { name: "images", type: "http", url: local + "/images/mcp", headers },
    { name: "publications", type: "http", url: local + "/publications/mcp", headers },
    { name: "wait", type: "http", url: local + "/background-wait/mcp", headers },
    { name: "moyai", type: "http", url: grants.delegation.url, headers },
    { name: "sessions", type: "http", url: grants.sessionLookup.url, headers },
    { name: "knowledge", type: "http", url: grants.knowledge.url, headers },
    { name: "orchestration", type: "http", url: grants.orchestration.url, headers },
  ])
  // Servers outside the runner get the turn's own grant; runner-hosted ones get a token minted for the turn.
  const upstream = {
    litellm: "Bearer example-mcp-grant", litellm_admin: "Bearer example-mcp-grant", slack: "Bearer example-slack-grant",
    moyai: "Bearer example-delegation-grant", sessions: "Bearer example-lookup-grant",
    knowledge: "Bearer example-knowledge-grant", orchestration: "Bearer example-orchestration-grant",
  }
  assert.deepEqual(Object.keys(observed.tokens), observed.names)
  for (const [name, token] of Object.entries(observed.tokens)) {
    if (name in upstream) assert.equal(token, upstream[name as keyof typeof upstream], name)
    else assert.match(token, /^Bearer [0-9a-f]{64}$/, name)
  }
  // The adapter repeats all thirteen credentials in its reply, and the stream redacts each one.
  const reply = observed.events.filter(event => event.type === "delta").map(event => event.text).join("")
  assert.equal(reply, ["recorded", ...observed.names.map(() => "Bearer [REDACTED]")].join(" "))
  for (const token of Object.values(observed.tokens)) assert.ok(!observed.body.includes(token.slice("Bearer ".length)))
})

it("routes every server through a loopback relay, with no credentials, once the turn has a script grant", async t => {
  const { turn } = await recordingRunner(t)
  const observed = await turn({ ...everyGrant, gatewayScriptToken: "example-script-grant" }, { RECORDER_PROBE: "wait,voice,images" })
  // The script grant also adds the voice server, in the position a runner-hosted server takes.
  assert.deepEqual(observed.names, ["litellm", "litellm_admin", "skills", "onepassword", "slack", "slack_files", "images",
    "publications", "wait", "voice", "moyai", "sessions", "knowledge", "orchestration"])
  const origins = new Set(observed.servers.map(entry => new URL(entry.url).origin))
  assert.equal(origins.size, 1)
  assert.match([...origins][0]!, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(new Set(observed.servers.map(entry => entry.url)).size, observed.servers.length)
  for (const entry of observed.servers) {
    assert.deepEqual({ type: entry.type, headers: entry.headers }, { type: "http", headers: [] }, entry.name)
    for (const secret of grantValues) assert.ok(!entry.url.includes(secret), entry.name)
  }
  // The relay holds the credentials: the harness reaches a runner-hosted server with none of its own.
  assert.deepEqual(observed.probes, { images: { granted: 200 }, wait: { granted: 200 }, voice: { granted: 200 } })
  assert.deepEqual(observed.tokens, {})
  // The relay addresses stop working when the turn ends.
  const voice = observed.servers.find(entry => entry.name === "voice")!.url
  assert.notEqual(await initialize(voice).catch(() => "closed"), 200)
})

it("serves each runner-hosted server only to the holder of that turn's credential, and only during the turn", async t => {
  const { turn } = await recordingRunner(t)
  const hosted = ["skills", "onepassword", "slack_files", "images", "publications", "wait"]
  const first = await turn(hostedGrants, { RECORDER_PROBE: hosted.join() })
  assert.deepEqual(first.names, ["skills", "onepassword", "slack", "slack_files", "images", "publications", "wait"])
  for (const name of hosted) assert.deepEqual(first.probes[name], { granted: 200, anonymous: 403, wrongToken: 403 }, name)
  // Each server has a credential of its own, so one leaked token opens one server.
  assert.equal(new Set(hosted.map(name => first.tokens[name])).size, hosted.length)

  // Once the turn is over its credentials open nothing, and the next turn gets fresh ones.
  const urls = Object.fromEntries(first.servers.map(entry => [entry.name, entry.url]))
  for (const name of hosted) assert.equal(await initialize(urls[name]!, first.tokens[name]), 403, name)
  const second = await turn({ gatewayImageToken: "example-image-grant" }, { RECORDER_PROBE: "images,wait" })
  assert.deepEqual(second.names, ["images", "wait"])
  for (const name of ["images", "wait"]) {
    assert.notEqual(second.tokens[name], first.tokens[name], name)
    assert.equal(second.probes[name]!.granted, 200, name)
    assert.equal(await initialize(urls[name]!, first.tokens[name]), 403, name)
  }
})

it("offers the computer server only when the runner has a desktop and the turn holds its key", async t => {
  const desktop = await recordingRunner(t, server, true)
  const granted = await desktop.turn({ computerKey: "example-computer-key" })
  assert.deepEqual(granted.servers, [
    { name: "computer", type: "http", url: desktop.local + "/computer/mcp", headers: ["Authorization"] },
    { name: "wait", type: "http", url: desktop.local + "/background-wait/mcp", headers: ["Authorization"] },
  ])
  assert.deepEqual((await desktop.turn()).names, ["wait"])
})

it("ignores a computer key on a runner without a desktop", async t => {
  const { turn } = await recordingRunner(t)
  assert.deepEqual((await turn({ computerKey: "example-computer-key" })).names, ["wait"])
})

it("offers no MCP servers to an adapter that did not negotiate HTTP MCP", async t => {
  const { turn } = await recordingRunner(t)
  const observed = await turn({ gatewayMcpToken: "example-mcp-grant", gatewayImageToken: "example-image-grant", ...grants },
    { RECORDER_HTTP: "off" })
  assert.deepEqual(observed.servers, [])
})

it("drops the features that call back to Moyai when the runner does not know the server URL", async t => {
  const { turn, app } = await recordingRunner(t, "")
  const observed = await turn({
    gatewayMcpToken: "example-mcp-grant", onePasswordGrant: "example-onepassword-grant", slackToken: "example-slack-grant",
    gatewayImageToken: "example-image-grant", publication: { token: "example-publication-grant", previewsEnabled: false },
    gatewayScriptToken: "example-script-grant", ...grants,
  })
  // The gateway relay and the four control-plane servers carry their own URLs; skills still
  // serves the built-in skills for orchestration.
  assert.deepEqual(observed.names, ["litellm", "skills", "wait", "moyai", "sessions", "knowledge", "orchestration"])
  // Selected skills need the relay, so that turn is refused instead of silently losing them.
  const refused = await app.inject({
    method: "POST", url: "/turns", payload: {
      sessionId: "session-1", runId: "run-skills", writerEpoch: 1, prompt: "Use the skill", modelId: "example",
      harness: DEFAULT_HARNESSES.find(harness => harness.id === "custom"), gatewayBaseUrl, gatewayApiKey: "example-gateway-key",
      skills: { token: "example-skills-grant", selected: [{ name: "release-notes", id: "skill-1", version: null, updatedAt: null }] },
      attribution: { "x-moyai-user-id": "user-1", "x-moyai-session-id": "session-1", "x-moyai-run-id": "run-skills", "x-moyai-harness-id": "custom" },
    },
  })
  assert.match(refused.body, /Match the runner's MOYAI_INTERNAL_URL or MOYAI_PUBLIC_URL to the server to use skills\./)
})

it("keeps image, voice and skill grants on the deployment's own gateway", async t => {
  const { turn } = await recordingRunner(t)
  // Another gateway could otherwise collect the grants the runner forwards for these tools.
  const observed = await turn({
    gatewayBaseUrl: "https://other.example.test/api/internal/gateway/v1",
    gatewayImageToken: "example-image-grant", gatewayScriptToken: "example-script-grant",
    skills: { token: "example-skills-grant", selected: [] },
  })
  assert.deepEqual(observed.names, ["wait"])
})

const http = { mcpCapabilities: { http: true } }
const urls = (servers: ReturnType<typeof turnMcpServers>) => servers.map(entry => "url" in entry ? entry.url : undefined)
const local = { url: "http://localhost:1/mcp", token: "example-local" }

it("puts gateway servers first, then runner-hosted servers, then control-plane servers", () => {
  const servers = turnMcpServers({
    gatewayBaseUrl, gatewayMcpToken: "example-mcp-grant", adminMcp: true, ...grants,
    computer: local, skillServer: { ...local, instructions: "Use skills." },
    additionalServers: { slack: local, wait: local },
  }, http, {})
  assert.deepEqual(servers.map(entry => entry.name),
    ["litellm", "litellm_admin", "computer", "skills", "slack", "wait", "moyai", "sessions", "knowledge", "orchestration"])
  assert.ok(servers.every(entry => "type" in entry && entry.type === "http"))
})

it("forwards only W3C trace context to every server, after its credential", () => {
  const trace = { traceparent: "00-" + "1".repeat(32) + "-" + "2".repeat(16) + "-01", tracestate: "vendor=value" }
  const servers = turnMcpServers({
    gatewayBaseUrl, gatewayMcpToken: "example-mcp-grant", adminMcp: true, ...grants,
    computer: local, skillServer: { ...local, instructions: "Use skills." }, additionalServers: { wait: local },
  }, http, { ...trace, baggage: "user=1", "x-moyai-run-id": "run-1" })
  assert.equal(servers.length, 9)
  for (const entry of servers) {
    assert.ok("headers" in entry)
    assert.deepEqual(entry.headers.map(header => header.name), ["Authorization", "traceparent", "tracestate"], entry.name)
    assert.deepEqual(entry.headers.slice(1).map(header => header.value), [trace.traceparent, trace.tracestate], entry.name)
    assert.match(entry.headers[0]!.value, /^Bearer example-/, entry.name)
  }
})

it("refuses a control-plane grant whose URL is not that feature's exact route", () => {
  const routes = {
    delegation: /Invalid delegation MCP path/, sessionLookup: /Invalid session lookup MCP path/,
    knowledge: /Invalid knowledge MCP path/, orchestration: /Invalid orchestration MCP path/,
  }
  for (const [feature, message] of Object.entries(routes) as Array<[keyof typeof grants, RegExp]>) {
    const { url, token } = grants[feature]
    const other = feature === "knowledge" ? grants.orchestration.url : grants.knowledge.url
    for (const bad of [url + "?run=2", url + "#fragment", url + "/extra", url.replace(/\/run-1$/, ""), url.replace(/\/run-1$/, "/"), other]) {
      assert.throws(() => turnMcpServers({ gatewayBaseUrl, [feature]: { url: bad, token } }, http, {}), message, `${feature} ${bad}`)
    }
    // Credentials in the URL, other schemes and metadata hosts are refused before the route check.
    for (const bad of [url.replace("https://", "https://user:pass@"), url.replace("https://", "ftp://"),
      url.replace("moyai.example.test", "169.254.169.254"), url.replace("moyai.example.test", "metadata.google.internal")]) {
      assert.throws(() => turnMcpServers({ gatewayBaseUrl, [feature]: { url: bad, token } }, http, {}), `${feature} ${bad}`)
    }
    // Plain HTTP stays allowed for a server on a private network.
    const plain = url.replace("https://", "http://")
    assert.deepEqual(urls(turnMcpServers({ gatewayBaseUrl, [feature]: { url: plain, token } }, http, {})), [plain])
    // Without negotiated HTTP MCP the grant is not inspected at all.
    assert.deepEqual(turnMcpServers({ gatewayBaseUrl, [feature]: { url: "not a url", token } }, undefined, {}), [])
  }
})

it("refuses to send the gateway MCP grant to a gateway outside the allowlist or to an unsafe URL", t => {
  const request = { gatewayBaseUrl, gatewayMcpToken: "example-mcp-grant" }
  setEnv(t, { MOYAI_ALLOWED_GATEWAY_HOSTS: " Other.example.test , " })
  assert.throws(() => gatewayMcpServers(request, http, {}), /Gateway host 'moyai\.example\.test' is not in MOYAI_ALLOWED_GATEWAY_HOSTS/)
  assert.throws(() => turnMcpServers(request, http, {}), /is not in MOYAI_ALLOWED_GATEWAY_HOSTS/)
  // Host names in the allowlist match without regard to case or surrounding spaces.
  assert.deepEqual(urls(gatewayMcpServers({ ...request, gatewayBaseUrl: "https://OTHER.example.test/api/internal/gateway/v1" }, http, {})),
    ["https://other.example.test/api/internal/gateway/mcp"])
  // An empty allowlist allows any gateway host.
  process.env.MOYAI_ALLOWED_GATEWAY_HOSTS = " , "
  assert.equal(gatewayMcpServers(request, http, {}).length, 1)
  for (const bad of ["file:///api/internal/gateway/v1", "https://user:pass@moyai.example.test/api/internal/gateway/v1",
    "http://169.254.169.254/api/internal/gateway/v1", "http://metadata.google.internal/api/internal/gateway/v1"]) {
    assert.throws(() => gatewayMcpServers({ ...request, gatewayBaseUrl: bad }, http, {}), bad)
  }
  // Without a grant or without HTTP MCP, the URL is never inspected.
  assert.deepEqual(gatewayMcpServers({ gatewayBaseUrl: "file:///example" }, http, {}), [])
  assert.deepEqual(gatewayMcpServers({ ...request, gatewayBaseUrl: "file:///example" }, undefined, {}), [])
})
