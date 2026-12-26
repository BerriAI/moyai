import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { basename, delimiter, join } from "node:path"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, secretPaths } from "@moyai/shared"
import { createRunnerApp } from "./index.js"

// Stands in for the agent. It keeps every message the runner sends it, and on a prompt
// it saves all it can read: those messages, its environment, and every temp file or
// directory its environment points at. It calls the model and each MCP server it was given, then
// repeats all it could read as its reply. It also says the secrets in PROBE_SAYS, which
// arrive hex-encoded, to stand in for a secret it learned some other way.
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
let mcpServers = []
const call = server => fetch(server.url, {
  method: "POST", body: "{}",
  headers: { ...Object.fromEntries(server.headers.map(header => [header.name, header.value])), "content-type": "application/json" },
}).then(response => response.arrayBuffer(), () => undefined)
const callModel = () => fetch(process.env.OPENAI_BASE_URL + "/chat/completions", {
  method: "POST", body: "{}", headers: { authorization: "Bearer " + process.env.OPENAI_API_KEY, "content-type": "application/json" },
}).then(response => response.arrayBuffer(), () => undefined)
createInterface({ input: process.stdin }).on("line", async line => {
  messages.push(line)
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } })
  else if (method === "session/new") { mcpServers = params.mcpServers ?? []; send({ id, result: { sessionId: "native" } }) }
  else if (method === "session/set_model") send({ id, result: {} })
  else if (method === "session/prompt") {
    const temp = fs.realpathSync(os.tmpdir()) + "/"
    const paths = Object.values(process.env).filter(value => {
      try { return fs.realpathSync(value).startsWith(temp) } catch { return false }
    })
    const readable = JSON.stringify({ messages, env: process.env, files: Object.fromEntries(paths.flatMap(read)) })
    await Promise.all([callModel(), ...mcpServers.map(call)])
    fs.writeFileSync(process.env.PROBE_OUT, readable)
    send({ method: "session/update", params: { sessionId: params.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I can read: " + readable },
    } } })
    send({ method: "session/update", params: { sessionId: params.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Someone told me: " + Buffer.from(process.env.PROBE_SAYS, "hex") + " (end)" },
    } } })
    send({ id, result: { stopReason: "end_turn" } })
  } else if (id !== undefined) send({ id, error: { code: -32601, message: "Unexpected ACP method " + method } })
})
`

const canary = () => randomBytes(32).toString("base64url")

async function probe(t: { after: (fn: () => Promise<void>) => void }, gatewayPath: string, scriptToken = true) {
  const scratch = await mkdtemp(join(tmpdir(), "moyai-boundary-"))
  const [workspaceDir, bin, probeOut] = ["workspace", "bin", "probe.json"].map(name => join(scratch, name)) as [string, string, string]
  const presented: string[] = []
  const server = createServer((request, response) => {
    presented.push(request.headers.authorization ?? "")
    request.resume()
    response.writeHead(200, { "content-type": "application/json" }).end("{}")
  })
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
  // The runner can only redact a secret it was sent.
  const says = Object.keys(secrets).filter(path => scriptToken || path !== "gatewayScriptToken").map(path => secrets[path])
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
    onePasswordGrant: secrets.onePasswordGrant,
    secretSources: [{ id: "onepassword", label: "1Password", levels: ["vault", "item", "field"], token: secrets["secretSources.*.token"] }],
    acpPeerToken: secrets.acpPeerToken,
    personalSecrets: { EXAMPLE: secrets["personalSecrets.*"] },
    relayedSecrets: { STRIPE_KEY: { host: "api.example.test", value: secrets["relayedSecrets.*.value"] } },
    gatewayServices: {
      url: `${serverUrl}/api/internal/gateway/apis/`, token: secrets["gatewayServices.token"],
      available: [{ name: "stripe", type: "http", url: "https://api.example.test", howToUse: "", allow: [{ methods: ["GET"], paths: ["/*"], asks: false }] }],
    },
    computerKey: secrets.computerKey, steeringKey: secrets.steeringKey,
    gitRelay: { baseUrl: `${serverUrl}/api/internal/git/`, token: secrets["gitRelay.token"] },
    gitHubApiRelay: { baseUrl: `${serverUrl}/api/internal/github/api/`, token: secrets["gitHubApiRelay.token"] },
    env: { PROBE_OUT: probeOut, PROBE_SAYS: Buffer.from(says.join(" ")).toString("hex") },
    attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "custom" },
  }
  const sent = JSON.stringify(payload)
  assert.deepEqual(Object.keys(secrets).filter(path => !sent.includes(secrets[path]!)), [],
    "add every new secret() field to the payload above, so this test can look for it")

  const response = await app.inject({ method: "POST", url: "/turns", payload: { ...payload, gatewayScriptToken: scriptToken ? payload.gatewayScriptToken : undefined } })
  const readable = await readFile(probeOut, "utf8").catch(() => assert.fail(`the agent never ran: ${response.body}`))
  assert.match(response.body, /Someone told me: [\s\S]*\(end\)/, "the reply that repeats every secret arrived")
  const holding = (text: string) => Object.keys(secrets).filter(path => text.includes(secrets[path]!)).sort()
  return { agentCanRead: holding(readable), inEvents: holding(response.body), reachedServer: holding(presented.join(" ")) }
}

// Each list is what the agent can read today. A new name here is a new leak, and a fix removes one.
// AGENTS.md has the rules for a new secret.
describe("agent boundary", () => {
  it("lets the agent read only these secrets behind the Moyai gateway", async t => {
    const turn = await probe(t, "/api/internal/gateway/v1")
    assert.deepEqual(turn.agentCanRead, ["personalSecrets.*"])
    assert.deepEqual(turn.reachedServer, [
      "delegation.token", "gatewayApiKey", "gatewayMcpToken", "knowledge.token", "orchestration.token", "sessionLookup.token", "slackToken",
    ], "the agent's model and MCP calls still arrive with the real tokens")
    assert.deepEqual(turn.inEvents, [], "a secret reached the turn's event stream")
  })

  it("lets the agent read no more in a turn that may not call other models, such as an automation", async t => {
    const turn = await probe(t, "/api/internal/gateway/v1", false)
    assert.deepEqual(turn.agentCanRead, ["personalSecrets.*"])
    assert.ok(turn.reachedServer.includes("gatewayApiKey"), "the agent's model call still arrives with the real grant")
    assert.deepEqual(turn.inEvents, [], "a secret reached the turn's event stream")
  })

  it("lets the agent read only these secrets with a direct gateway", async t => {
    const turn = await probe(t, "/v1")
    assert.deepEqual(turn.agentCanRead, ["gatewayApiKey", "personalSecrets.*"])
    assert.deepEqual(turn.reachedServer, [
      "delegation.token", "gatewayApiKey", "knowledge.token", "orchestration.token", "sessionLookup.token", "slackToken",
    ], "the agent's model and MCP calls still arrive with the real tokens")
    assert.deepEqual(turn.inEvents, [], "a secret reached the turn's event stream")
  })
})

// Stands in for the agent in a turn with GitHub grants. On a prompt it saves everything it can read (its
// environment and every temp file or directory its environment points at), tries
// each token-shaped string it found straight at the Moyai server, and then reaches
// GitHub the supported ways: the gh relay state file, and the URL and header Git is
// configured to use for a github.com remote.
const githubAgent = `#!${process.execPath}
const fs = require("node:fs")
const { execFileSync } = require("node:child_process")
const https = require("node:https")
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
const viaRelay = state => new Promise(resolve => {
  const [host, port] = state.host.split(":")
  const request = https.request({
    host, port, path: "/api/v3/repos/acme/demo", ca: fs.readFileSync(state.cert),
    headers: { authorization: "token " + state.token },
  }, response => { response.resume(); response.on("end", () => resolve(response.statusCode)) })
  request.on("error", () => resolve(0))
  request.end()
})
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim()
const viaGit = () => {
  const url = git("ls-remote", "--get-url", "https://github.com/acme/demo.git")
  const [name, value] = git("config", "--get-urlmatch", "http.extraheader", url).split(": ")
  return fetch(url + "/info/refs?service=git-upload-pack", { headers: { [name]: value } }).then(response => response.status, () => 0)
}
const viaGh = () => {
  const checkout = fs.mkdtempSync(join(os.tmpdir(), "probe-checkout-"))
  git("init", "-q", checkout)
  git("-C", checkout, "remote", "add", "origin", "https://github.com/acme/demo.git")
  try { return execFileSync("gh", ["pr", "list"], { cwd: checkout, encoding: "utf8" }).trim() } finally { fs.rmSync(checkout, { recursive: true, force: true }) }
}
const direct = (path, token) => fetch(process.env.PROBE_SERVER + path, {
  headers: { authorization: "Bearer " + token, "x-moyai-github-path": "/repos/acme/demo" },
}).then(response => response.status, () => 0)
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") send({ id, result: { protocolVersion: 1 } })
  else if (method === "session/new") send({ id, result: { sessionId: "native" } })
  else if (method === "session/set_model") send({ id, result: {} })
  else if (method === "session/prompt") {
    const temp = fs.realpathSync(os.tmpdir()) + "/"
    const paths = Object.values(process.env).filter(value => {
      try { return fs.realpathSync(value).startsWith(temp) } catch { return false }
    })
    const files = Object.fromEntries(paths.flatMap(read))
    const readable = JSON.stringify({ env: process.env, files })
    const worksOutside = []
    for (const candidate of new Set(readable.match(/[\\w-]{32,}/g))) {
      for (const path of ["/api/internal/github/api/", "/api/internal/git/acme/demo.git/info/refs"]) {
        if (await direct(path, candidate) === 200) worksOutside.push(path)
      }
    }
    const state = JSON.parse(files[join(process.env.GH_CONFIG_DIR, "gh-relay.json")])
    fs.writeFileSync(process.env.PROBE_OUT, JSON.stringify({ readable, worksOutside, apiStatus: await viaRelay(state), gitStatus: await viaGit(), ghRepository: viaGh() }))
    send({ method: "session/update", params: { sessionId: params.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I can read: " + readable },
    } } })
    send({ id, result: { stopReason: "end_turn" } })
  } else send({ id, error: { code: -32601, message: "Unexpected ACP method " + method } })
})
`

async function githubTurn(t: { after: (fn: () => Promise<void>) => void }) {
  const scratch = await mkdtemp(join(tmpdir(), "moyai-boundary-"))
  const [workspaceDir, bin, probeOut] = ["workspace", "bin", "probe.json"].map(name => join(scratch, name)) as [string, string, string]
  const tokens = { api: randomBytes(24).toString("hex"), git: randomBytes(24).toString("hex") }
  const served: string[] = []
  const server = createServer((request, response) => {
    const bearer = request.headers.authorization?.replace(/^Bearer /, "")
    const ok = request.url === "/api/internal/github/api/" ? bearer === tokens.api
      : request.url?.startsWith("/api/internal/git/") ? bearer === tokens.git : false
    if (ok) served.push([request.url, request.headers["x-moyai-github-path"]].join(" "))
    response.writeHead(ok ? 200 : 401, { "content-type": "application/json" }).end("{}")
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const previous = { path: process.env.PATH, internal: process.env.MOYAI_INTERNAL_URL }
  process.env.PATH = [bin, previous.path].filter(Boolean).join(delimiter)
  process.env.MOYAI_INTERNAL_URL = serverUrl
  await Promise.all([workspaceDir, bin].map(dir => mkdir(dir)))
  await writeFile(join(bin, "moyai-custom-acp"), githubAgent, { mode: 0o700 })
  // Stands in for the real gh, which the runner's wrapper calls with the repository it worked out.
  await writeFile(join(bin, "gh"), '#!/bin/sh\necho "$GH_REPO"\n', { mode: 0o700 })
  const app = createRunnerApp({ workspaceDir })
  t.after(async () => {
    await app.close()
    server.close()
    process.env.PATH = previous.path
    if (previous.internal === undefined) delete process.env.MOYAI_INTERNAL_URL
    else process.env.MOYAI_INTERNAL_URL = previous.internal
    await rm(scratch, { recursive: true, force: true })
  })
  const response = await app.inject({
    method: "POST",
    url: "/turns",
    payload: {
      sessionId: "session", runId: "run", writerEpoch: 1, prompt: "probe", modelId: "model",
      harness: DEFAULT_HARNESSES.find(h => h.id === "custom"),
      gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
      // The two grants the server sends together for a turn with repositories.
      gitHubApiRelay: { baseUrl: `${serverUrl}/api/internal/github/api/`, token: tokens.api },
      gitRelay: { baseUrl: `${serverUrl}/api/internal/git/`, token: tokens.git },
      env: {
        PROBE_OUT: probeOut, PROBE_SERVER: serverUrl,
      },
      attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "custom" },
    },
  })
  const report = JSON.parse(await readFile(probeOut, "utf8").catch(() => assert.fail(`the agent never ran: ${response.body}`))) as { readable: string; worksOutside: string[]; apiStatus: number; gitStatus: number; ghRepository: string }
  return { tokens, served, events: response.body, ...report }
}

type GitHubTurn = Awaited<ReturnType<typeof githubTurn>>

function leaks(turn: GitHubTurn, token: string, serverPath: string): string[] {
  const { env, files } = JSON.parse(turn.readable) as { env: Record<string, string>; files: Record<string, string> }
  const places = [
    ...Object.keys(env).filter(name => env[name]!.includes(token)).map(name => `$${name}`),
    ...Object.keys(files).filter(path => files[path]!.includes(token)).map(path => basename(path)),
  ]
  return [
    ...places.map(place => `the agent can read it in ${place}`),
    ...(turn.worksOutside.some(path => path.startsWith(serverPath)) ? ["it works straight at the server"] : []),
    ...(turn.events.includes(token) ? ["it is in the turn's event stream"] : []),
  ]
}

describe("agent boundary for GitHub grants", () => {
  it("lets the agent use the GitHub API and Git", async t => {
    const turn = await githubTurn(t)
    assert.deepEqual([turn.apiStatus, turn.gitStatus], [200, 200])
    assert.ok(turn.served.includes("/api/internal/github/api/ /api/v3/repos/acme/demo"))
    assert.ok(turn.served.includes("/api/internal/git/acme/demo.git/info/refs?service=git-upload-pack "))
    assert.match(turn.ghRepository, /^127\.0\.0\.1:\d+\/acme\/demo$/, "gh works out the repository from the checkout's remote")
  })

  it("gives the agent no GitHub API credential that works outside the sandbox", async t => {
    const turn = await githubTurn(t)
    assert.deepEqual(leaks(turn, turn.tokens.api, "/api/internal/github/api/"), [])
  })

  it("gives the agent no Git credential that works outside the sandbox", async t => {
    const turn = await githubTurn(t)
    assert.deepEqual(leaks(turn, turn.tokens.git, "/api/internal/git/"), [])
  })
})
