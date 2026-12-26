import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, secretPaths } from "@moyai/shared"
import { createRunnerApp } from "./index.js"

// Stands in for the agent. It keeps every message the runner sends it, and on a prompt
// it saves all it can read: those messages, its environment, and every temp file or
// directory its environment points at. It then repeats all of it as its reply.
const probingAgent = `#!${process.execPath}
const fs = require("node:fs")
const os = require("node:os")
const { join } = require("node:path")
const { createInterface } = require("node:readline")
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
const read = path => {
  const stat = fs.statSync(path, { throwIfNoEntry: false })
  if (stat?.isDirectory()) return fs.readdirSync(path).flatMap(name => read(join(path, name)))
  if (!stat?.isFile()) return []
  try { return [[path, fs.readFileSync(path, "utf8")]] } catch { return [] }
}
const messages = []
createInterface({ input: process.stdin }).on("line", line => {
  messages.push(line)
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } })
  else if (method === "session/new") send({ id, result: { sessionId: "native" } })
  else if (method === "session/set_model") send({ id, result: {} })
  else if (method === "session/prompt") {
    const temp = fs.realpathSync(os.tmpdir()) + "/"
    const paths = Object.values(process.env).filter(value => {
      try { return fs.realpathSync(value).startsWith(temp) } catch { return false }
    })
    const readable = JSON.stringify({ messages, env: process.env, files: Object.fromEntries(paths.flatMap(read)) })
    fs.writeFileSync(process.env.PROBE_OUT, readable)
    send({ method: "session/update", params: { sessionId: params.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I can read: " + readable },
    } } })
    send({ id, result: { stopReason: "end_turn" } })
  } else if (id !== undefined) send({ id, error: { code: -32601, message: "Unexpected ACP method " + method } })
})
`

const canary = () => randomBytes(32).toString("base64url")

async function probe(t: { after: (fn: () => Promise<void>) => void }, gatewayPath: string) {
  const scratch = await mkdtemp(join(tmpdir(), "moyai-boundary-"))
  const [workspaceDir, bin, probeOut] = ["workspace", "bin", "probe.json"].map(name => join(scratch, name)) as [string, string, string]
  const server = createServer((_request, response) => response.writeHead(200, { "content-type": "application/json" }).end("{}"))
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const previous = { path: process.env.PATH, internal: process.env.MOYAI_INTERNAL_URL }
  process.env.PATH = [bin, previous.path].filter(Boolean).join(delimiter)
  process.env.MOYAI_INTERNAL_URL = serverUrl
  await Promise.all([workspaceDir, bin].map(dir => mkdir(dir)))
  await writeFile(join(bin, "moyai-custom-acp"), probingAgent, { mode: 0o700 })
  const app = createRunnerApp({ workspaceDir })
  t.after(async () => {
    await app.close()
    server.close()
    process.env.PATH = previous.path
    if (previous.internal === undefined) delete process.env.MOYAI_INTERNAL_URL
    else process.env.MOYAI_INTERNAL_URL = previous.internal
    await rm(scratch, { recursive: true, force: true })
  })

  const secrets = Object.fromEntries(secretPaths(RunnerTurnRequestSchema).map(path => [path, canary()]))
  const endpoint = (name: string, path: string) => ({ url: `${serverUrl}/api/internal/${name}/run`, token: secrets[path] })
  const payload = {
    sessionId: "session", runId: "run", writerEpoch: 1, prompt: "probe", modelId: "model",
    harness: DEFAULT_HARNESSES.find(h => h.id === "custom"),
    gatewayBaseUrl: serverUrl + gatewayPath, gatewayApiKey: secrets.gatewayApiKey,
    nativeStateKey: secrets.nativeStateKey, uploadToken: secrets.uploadToken,
    publication: { token: secrets["publication.token"], previewsEnabled: false, previewKey: secrets["publication.previewKey"] },
    gitHubRefresh: { capability: secrets["gitHubRefresh.capability"], expiresAt: Date.now() + 60_000, repositories: [] },
    workloadIdentity: { url: `${serverUrl}/api/internal/workload-identity/token`, capability: secrets["workloadIdentity.capability"], expiresAt: Date.now() + 60_000 },
    gatewayMcpToken: secrets.gatewayMcpToken, gatewayImageToken: secrets.gatewayImageToken, gatewayScriptToken: secrets.gatewayScriptToken,
    skills: { token: secrets["skills.token"], selected: [], management: secrets["skills.management"] },
    slackToken: secrets.slackToken,
    delegation: endpoint("delegation", "delegation.token"), knowledge: endpoint("knowledge", "knowledge.token"),
    sessionLookup: endpoint("session-lookup", "sessionLookup.token"), orchestration: endpoint("orchestration", "orchestration.token"),
    onePasswordGrant: secrets.onePasswordGrant, acpPeerToken: secrets.acpPeerToken,
    personalSecrets: { EXAMPLE: secrets["personalSecrets.*"] },
    computerKey: secrets.computerKey, steeringKey: secrets.steeringKey,
    env: { PROBE_OUT: probeOut },
    attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "custom" },
  }
  const sent = JSON.stringify(payload)
  assert.deepEqual(Object.keys(secrets).filter(path => !sent.includes(secrets[path]!)), [], "every secret in the schema is in this request")

  const response = await app.inject({ method: "POST", url: "/turns", payload })
  const readable = await readFile(probeOut, "utf8").catch(() => assert.fail(`the agent never ran: ${response.body}`))
  const holding = (text: string) => Object.keys(secrets).filter(path => text.includes(secrets[path]!)).sort()
  return { agentCanRead: holding(readable), inEvents: holding(response.body) }
}

// Each list is what the agent can read today. A new name here is a new leak, and a fix removes one.
describe("agent boundary", () => {
  it("lets the agent read only these secrets behind the Moyai gateway", async t => {
    const turn = await probe(t, "/api/internal/gateway/v1")
    assert.deepEqual(turn.agentCanRead, ["personalSecrets.*", "workloadIdentity.capability"])
    assert.deepEqual(turn.inEvents, [], "a secret reached the turn's event stream")
  })

  it("lets the agent read only these secrets with a direct gateway", async t => {
    const turn = await probe(t, "/v1")
    assert.deepEqual(turn.agentCanRead, [
      "delegation.token", "gatewayApiKey", "knowledge.token", "orchestration.token", "personalSecrets.*",
      "sessionLookup.token", "slackToken", "workloadIdentity.capability",
    ])
    assert.deepEqual(turn.inEvents, [], "a secret reached the turn's event stream")
  })
})
