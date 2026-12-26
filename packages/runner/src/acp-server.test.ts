import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import Fastify from "fastify"
import { ALWAYS_LOAD_TOOL_META, DEFAULT_HARNESSES, Secret, type RunnerTurnRequest } from "@moyai/shared"
import { ActivityTracker } from "./activity.js"
import { registerAcpServer } from "./acp-server.js"
import { ORCHESTRATION_SKILL_NAME } from "./orchestration-skill.js"
import { registerSkills } from "./skills.js"
import { TurnSteering } from "./steering.js"
import { TurnStream } from "./turn-stream.js"

describe("sandbox peer ACP adapter", () => {
  it("authenticates peer calls, supports initialize/status/steer/cancel, and clears on reset", async (t) => {
    const app = Fastify({ logger: false })
    const activity = new ActivityTracker()
    let turn: TurnStream | undefined
    let steering: TurnSteering | undefined
    const peer = registerAcpServer(app, {
      activity,
      currentTurn: () => turn,
      currentSteering: () => steering,
    })
    await app.ready()
    t.after(() => app.close())

    const token = randomBytes(16).toString("hex")
    const badToken = randomBytes(16).toString("hex")

    // Unbound sandbox returns 403
    const unbound = await app.inject({
      method: "POST",
      url: "/acp",
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: "2.0", id: 1, method: "initialize" },
    })
    assert.equal(unbound.statusCode, 403)

    // Bind active turn
    const steered: string[] = []
    activity.bind("sess-1", 2)
    const runController = activity.startRun("run-1")
    turn = new TurnStream("run-1", "sess-1", 2)
    steering = new TurnSteering({
      runId: "run-1",
      sessionId: "sess-1",
      writerEpoch: 2,
      steeringKey: new Secret(randomBytes(16).toString("hex")),
    })
    steering.connect(async (text) => {
      steered.push(text)
      return { outcome: "injected" }
    })
    peer.bind({
      sessionId: "sess-1",
      writerEpoch: 2,
      token,
      harnessId: "claude-code",
      nativeSessionId: "native-1",
      activeRunId: "run-1",
    })

    // Wrong token rejected with 401
    const unauthorized = await app.inject({
      method: "POST",
      url: "/acp",
      headers: { authorization: `Bearer ${badToken}` },
      payload: { jsonrpc: "2.0", id: 1, method: "initialize" },
    })
    assert.equal(unauthorized.statusCode, 401)

    // initialize
    const init = await app.inject({
      method: "POST",
      url: "/acp",
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: "2.0", id: 1, method: "initialize" },
    })
    assert.equal(init.statusCode, 200)
    const initBody = JSON.parse(init.body)
    assert.equal(initBody.result.session.sessionId, "sess-1")
    assert.equal(initBody.result.session.status, "running")
    assert.equal(initBody.result.capabilities.steer, true)

    // session/status
    const status = await app.inject({
      method: "POST",
      url: "/acp",
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: "2.0", id: 2, method: "session/status" },
    })
    assert.equal(status.statusCode, 200)
    assert.equal(JSON.parse(status.body).result.canSteer, true)

    // session/steer
    const steerRes = await app.inject({
      method: "POST",
      url: "/acp",
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: "2.0", id: 3, method: "session/steer", params: { text: "Focus on unit tests" } },
    })
    assert.equal(steerRes.statusCode, 200)
    assert.equal(JSON.parse(steerRes.body).result.outcome, "injected")
    assert.deepEqual(steered, ["Focus on unit tests"])

    // session/cancel
    const cancelRes = await app.inject({
      method: "POST",
      url: "/acp",
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: "2.0", id: 4, method: "session/cancel" },
    })
    assert.equal(cancelRes.statusCode, 200)
    assert.equal(JSON.parse(cancelRes.body).result.cancelled, true)
    assert.equal(runController.signal.aborted, true)

    // Unknown method returns -32601
    const unknown = await app.inject({
      method: "POST",
      url: "/acp",
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: "2.0", id: 5, method: "session/unknown" },
    })
    assert.equal(unknown.statusCode, 200)
    assert.equal(JSON.parse(unknown.body).error.code, -32601)

    // After the run finishes, the peer capability is revoked.
    peer.finishRun("run-1")
    activity.finishRun("run-1")
    const idleSteer = await app.inject({
      method: "POST",
      url: "/acp",
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: "2.0", id: 6, method: "session/steer", params: { text: "Too late" } },
    })
    assert.equal(idleSteer.statusCode, 403)

    // After clear, 403
    peer.clear()
    const afterClear = await app.inject({
      method: "POST",
      url: "/acp",
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: "2.0", id: 7, method: "session/status" },
    })
    assert.equal(afterClear.statusCode, 403)
  })

  it("streams /acp/events to peer observers without disconnecting the control-plane stream", async (t) => {
    const app = Fastify({ logger: false })
    const activity = new ActivityTracker()
    const turn = new TurnStream("run-obs", "sess-obs", 1)
    const peer = registerAcpServer(app, {
      activity,
      currentTurn: () => turn,
      currentSteering: () => undefined,
    })
    await app.listen({ host: "127.0.0.1", port: 0 })
    t.after(() => app.close())

    const addr = app.server.address()
    assert.ok(addr && typeof addr !== "string")
    const token = randomBytes(16).toString("hex")
    activity.bind("sess-obs", 1)
    activity.startRun("run-obs")
    peer.bind({
      sessionId: "sess-obs",
      writerEpoch: 1,
      token,
      harnessId: "claude-code",
      nativeSessionId: null,
      activeRunId: "run-obs",
    })

    // Simulate primary control-plane stream attached to TurnStream
    const primaryChunks: string[] = []
    let primaryEnded = false
    const fakePrimary = {
      destroyed: false,
      writableEnded: false,
      writableNeedDrain: false,
      writeHead() {},
      flushHeaders() {},
      write(chunk: string) { primaryChunks.push(chunk) },
      end() { primaryEnded = true },
      once() {},
    } as unknown as import("node:http").ServerResponse
    turn.attach(fakePrimary, 0)
    turn.emit({ type: "status", message: "started" }, [])

    // Connect peer observer via GET /acp/events
    const res = await fetch(`http://127.0.0.1:${addr.port}/acp/events`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(res.status, 200)
    assert.equal(primaryEnded, false, "Peer /acp/events must not disconnect the control-plane stream")

    turn.emit({ type: "complete", text: "done" }, [])
    turn.finish()
    const peerBody = await res.text()
    assert.ok(peerBody.includes("started"))
    assert.ok(peerBody.includes("done"))
    assert.equal(primaryEnded, true)
    assert.ok(primaryChunks.join("").includes("done"))
  })
})

describe("built-in orchestration skill", () => {
  it("exposes moyai-orchestration via search_skills and load_skill even without LiteLLM Skills Hub", async (t) => {
    const app = Fastify({ logger: false })
    const skills = registerSkills(app)
    await app.listen({ host: "127.0.0.1", port: 0 })
    t.after(async () => {
      await skills.end()
      await app.close()
    })

    const controller = new AbortController()
    const req = {
      sessionId: "sess-orch",
      runId: "run-orch",
      writerEpoch: 1,
      prompt: "Orchestrate children",
      modelId: "example",
      harness: DEFAULT_HARNESSES[0],
      gatewayBaseUrl: "https://gateway.example.test/v1",
      gatewayApiKey: randomBytes(12).toString("hex"),
      orchestration: {
        url: "https://moyai.example.test/api/internal/orchestration/run-orch",
        token: randomBytes(16).toString("hex"),
      },
      attribution: {
        "x-moyai-user-id": "user-1",
        "x-moyai-session-id": "sess-orch",
        "x-moyai-run-id": "run-orch",
        "x-moyai-harness-id": DEFAULT_HARNESSES[0].id,
      },
    } as unknown as RunnerTurnRequest

    const started = await skills.begin(req, controller.signal)
    assert.ok(started?.skillServer, "Expected local skill server to start when orchestration is enabled")

    // Claude Code sends only the names of unmarked MCP tools at first, and a
    // prompt that says "load it with load_skill" gets a call with no name.
    const toolsRes = await fetch(started.skillServer.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${started.skillServer.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list" }),
    })
    assert.equal(toolsRes.status, 200)
    const toolsPayload = await toolsRes.json() as { result: { tools: Array<{ name: string; _meta?: unknown }> } }
    assert.deepEqual(toolsPayload.result.tools.map(({ name, _meta }) => ({ name, _meta })), [
      { name: "search_skills", _meta: ALWAYS_LOAD_TOOL_META },
      { name: "load_skill", _meta: ALWAYS_LOAD_TOOL_META },
    ])

    const searchRes = await fetch(started.skillServer.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${started.skillServer.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_skills", arguments: { query: "orchestration" } },
      }),
    })
    assert.equal(searchRes.status, 200)
    const searchPayload = await searchRes.json() as { result: { content: Array<{ text: string }> } }
    const listed = JSON.parse(searchPayload.result.content[0].text) as { skills: Array<{ name: string }> }
    assert.ok(listed.skills.some((s) => s.name === ORCHESTRATION_SKILL_NAME))

    const loadRes = await fetch(started.skillServer.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${started.skillServer.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "load_skill", arguments: { name: ORCHESTRATION_SKILL_NAME } },
      }),
    })
    assert.equal(loadRes.status, 200)
    const loadPayload = await loadRes.json() as { result: { content: Array<{ text: string }> } }
    assert.ok(loadPayload.result.content[0].text.includes("create_session"))
    assert.ok(loadPayload.result.content[0].text.includes("send_message"))
    assert.match(loadPayload.result.content[0].text, /External review bots such as Greptile and Bugbot do not trigger/)
    assert.match(loadPayload.result.content[0].text, /delegated timers and GitHub event wakes do not inherit the owner's GitHub credentials/)
    assert.match(loadPayload.result.content[0].text, /Report registration or access blockers/)
  })
})
