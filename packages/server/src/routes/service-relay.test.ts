import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { test, type TestContext } from "node:test"
import websocket from "@fastify/websocket"
import Fastify from "fastify"
import { WebSocket, WebSocketServer } from "ws"
import { BotSchema, type Approval } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { AgentSessions } from "../gateway/agent-sessions.js"
import { createServer as createMoyai } from "../index.js"
import { SecretBox } from "../workspace/messages.js"
import { registerServiceRelay } from "./service-relay.js"

const email = "alice@example.test"
const now = () => new Date().toISOString()

/** A run in progress, the relay, and a LiteLLM that records what reaches it. */
async function setup(t: TestContext) {
  const reached: { line: string; headers: IncomingMessage["headers"]; body: string }[] = []
  const litellm = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    reached.push({ line: `${request.method} ${request.url}`, headers: request.headers, body })
    const json = (value: unknown, status = 200) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value))
    if (request.url === "/v1/models") return json({ data: [] })
    if (request.url === "/v1/mcp/server") return json([])
    if (request.url!.startsWith("/v1/services")) return json({ services: [] })
    if (request.url === "/v1/agent_sessions") return json({ id: "as-1", token: "session-token", expires_at: new Date(Date.now() + 3_600_000) }, 201)
    if (request.url!.startsWith("/v1/agent_approvals/")) return json({})
    response.writeHead(418, { "content-type": "text/html", "set-cookie": "a=b", "x-litellm-error": "none" }).end("<script>")
  })
  const databases = new WebSocketServer({ noServer: true })
  litellm.on("upgrade", (request, socket, head) => {
    reached.push({ line: `CONNECT ${request.url}`, headers: request.headers, body: "" })
    if (request.url !== "/apis/analytics/connect") {
      return socket.end("HTTP/1.1 429 Too Many Requests\r\nx-litellm-error: too_many_connections\r\ncontent-length: 0\r\n\r\n")
    }
    databases.handleUpgrade(request, socket, head, opened => opened.on("message", data => opened.send(data)))
  })
  litellm.listen(0, "127.0.0.1")
  await once(litellm, "listening")
  t.after(() => { databases.clients.forEach(client => client.terminate()); litellm.close(); litellm.closeAllConnections() })

  const store = new MemoryStore()
  const session = await store.createSession({ id: "chat-1", userId: "alice", teamId: "team-a", harnessId: "claude-code", modelId: "team-model" } as Parameters<MemoryStore["createSession"]>[0])
  await store.updateSession(session.id, { sandboxId: "box-1" })
  const run = await store.createRun({
    id: "run-1", sessionId: session.id, operationKey: "one", status: "running", prompt: "", initiatorUserId: "alice", initiatorSource: "web",
    harnessId: "claude-code", modelId: "team-model", sandboxId: "box-1", writerEpoch: session.writerEpoch,
    traceId: null, error: null, startedAt: now(), finishedAt: null,
  })
  const box = new SecretBox("<SESSION_SECRET>".repeat(3))
  const login = {
    open: <T>(purpose: string, sealed?: string | null) => box.open<T>(purpose, sealed),
    account: async () => ({ user: { id: "alice", email, name: "Alice", role: "member" as const, teamId: "team-a" } }),
  } as unknown as Parameters<typeof registerServiceRelay>[1]
  const app = Fastify()
  t.after(() => app.close())
  await app.register(websocket)
  registerServiceRelay(app, login, store, new AgentSessions(store, async () => `http://127.0.0.1:${(litellm.address() as AddressInfo).port}`,
    { key: "platform-key", sessionSecret: "<SESSION_SECRET>".repeat(3) }))
  const url = await app.listen({ host: "127.0.0.1", port: 0 })
  const seal = (purpose = "run-services", userId = "alice") => box.seal(purpose, { userId, runId: run.id, revision: "1", expires: Date.now() + 60_000 })
  const send = (path: string, init: RequestInit = {}, token = seal()) =>
    fetch(`${url}/api/internal/gateway${path}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } })
  const connect = (path: string, token = seal()) =>
    new WebSocket(`${url.replace("http", "ws")}/api/internal/gateway${path}`, { headers: { authorization: `Bearer ${token}` } })
  const ask = (requestId: string, decided: Partial<Approval>) => store.createApproval({
    id: "asked-1", sessionId: session.id, runId: run.id, toolName: "POST /stripe/refunds", summary: "", input: { requestId },
    status: "approved", decidedBy: "alice", decidedAt: now(), createdAt: now(), ...decided,
  })
  const answer = () => send("/approvals", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approvalId: "asked-1", requestId: "ap-1" }) })
  return { store, run, reached, databases, seal, send, connect, ask, answer, called: () => reached.filter(({ line }) => line.includes("/apis/")) }
}

test("a call reaches LiteLLM as it was sent, with the run's session instead of the run's credential", async t => {
  const { send, called } = await setup(t)
  const body = '{"amount": 10.0}'
  const response = await send("/apis/stripe/v1/refunds?b=2&a=1", { method: "POST", body, headers: { "content-type": "application/json", "stripe-version": "1" } })

  const [request, ...more] = called()
  assert.equal(more.length, 0)
  assert.equal(request!.line, "POST /apis/stripe/v1/refunds?b=2&a=1")
  assert.equal(request!.body, body)
  assert.equal(request!.headers.authorization, "Bearer session-token")
  assert.equal(request!.headers["stripe-version"], "1")
  assert.deepEqual([response.status, await response.text(), response.headers.get("x-litellm-error")], [418, "<script>", "none"])
  assert.match(response.headers.get("content-security-policy")!, /sandbox/)
  assert.equal(response.headers.get("set-cookie"), null)
})

test("only the credential of a run in progress is accepted", async t => {
  const { send, seal, store, run, called } = await setup(t)
  assert.equal((await send("/apis/stripe/x", {}, seal("run"))).status, 403)
  assert.equal((await send("/apis/stripe/x", {}, seal("run-services", "bob"))).status, 403)
  await store.updateRun(run.id, { status: "completed", finishedAt: now() })
  assert.equal((await send("/apis/stripe/x")).status, 403)
  assert.equal(called().length, 0)
})

test("a bot's calls stop as soon as its owner picks its tools by hand", async t => {
  const { send, store, called } = await setup(t)
  const bot = BotSchema.parse({ id: "11111111-1111-4111-8111-111111111111", ownerId: "alice", name: "Helper", createdAt: now(), updatedAt: now() })
  await store.upsertBot(bot)
  await store.updateSession("chat-1", { botId: bot.id, isBotChat: true })
  assert.equal((await send("/apis/stripe/x")).status, 418)
  await store.upsertBot({ ...bot, mcpAccess: [] })
  assert.equal((await send("/apis/stripe/x")).status, 403)
  assert.equal(called().length, 1)
})

test("a database connection is carried both ways with the run's session, and ends with either side", async t => {
  const { connect, called, databases } = await setup(t)
  const socket = connect("/apis/analytics/connect")
  await once(socket, "open")
  socket.send("anything")
  assert.equal(String((await once(socket, "message"))[0]), "anything")
  assert.deepEqual(called().map(({ line, headers }) => [line, headers.authorization]),
    [["CONNECT /apis/analytics/connect", "Bearer session-token"]])
  const [behind] = databases.clients
  socket.close()
  await once(behind!, "close", { signal: AbortSignal.timeout(5000) })
})

for (const [name, path, purpose, status, code] of [
  ["LiteLLM's own reason is passed on", "/apis/payroll/connect", "run-services", 429, "too_many_connections"],
  ["another credential", "/apis/analytics/connect", "run", 403, undefined],
  ["another path", "/apis/analytics/other", "run-services", 403, undefined],
] as const) {
  test(`a database connection is refused before it opens: ${name}`, async t => {
    const { connect, seal } = await setup(t)
    const [, response] = await once(connect(path, seal(purpose)), "unexpected-response") as [unknown, IncomingMessage]
    assert.deepEqual([response.statusCode, response.headers["x-litellm-error"]], [status, code])
    response.destroy()
  })
}

test("a database connection ends when its run does", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const { connect, store, run } = await setup(t)
  const socket = connect("/apis/analytics/connect")
  await once(socket, "open")
  socket.send("anything")
  await once(socket, "message")
  t.mock.timers.tick(15_000)
  socket.send("still open")
  await once(socket, "message")
  await store.updateRun(run.id, { status: "completed", finishedAt: now() })
  t.mock.timers.tick(15_000)
  await once(socket, "close", { signal: AbortSignal.timeout(5000) })
})

test("the person's own answer is passed on", async t => {
  const { ask, answer, reached } = await setup(t)
  await ask("ap-1", { status: "denied" })
  assert.equal((await answer()).status, 204)
  const { line, headers, body } = reached.at(-1)!
  assert.deepEqual([line, headers.authorization, JSON.parse(body)],
    ["POST /v1/agent_approvals/ap-1", "Bearer platform-key", { decision: "denied", decided_by: { email } }])
})

for (const [name, requestId, decided, status] of [
  ["one nobody gave yet", "ap-1", { status: "pending", decidedBy: null }, 409],
  ["one about another request", "ap-2", {}, 409],
  ["one from another run", "ap-1", { runId: "run-2" }, 409],
  ["one a colleague gave", "ap-1", { decidedBy: "bob" }, 403],
] as const) {
  test(`an answer is not passed on: ${name}`, async t => {
    const { ask, answer, reached } = await setup(t)
    await ask(requestId, decided)
    assert.equal((await answer()).status, status)
    assert.equal(reached.some(({ line }) => line.includes("agent_approvals")), false)
  })
}

test("Moyai does not start when it was given an agent key but nobody signs in", async () => {
  const config = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local", LITELLM_AGENT_KEY: "platform-key" })
  await assert.rejects(createMoyai({ config, store: new MemoryStore() }), /needs people to sign in/)
})
