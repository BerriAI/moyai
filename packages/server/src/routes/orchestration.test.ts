import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import Fastify from "fastify"
import type { RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { createServer } from "../index.js"
import { acpPeerToken, orchestrationAccess } from "../runtime/delegation-access.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

function fixture(mode = "dev", endpoints: string[] = []) {
  return createServer({
    config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: mode,
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_PUBLIC_URL: "https://moyai.example.test",
      MOYAI_AUTH_PROXY_SECRET: randomBytes(24).toString("hex"),
      MOYAI_SESSION_SECRET: randomBytes(24).toString("hex"),
    }),
    sandboxes: new WarmEndpointPoolProvider(endpoints),
  })
}

async function activeRun(store: Store, sessionId: string, id: string) {
  await store.createRun({
    id,
    sessionId,
    operationKey: `op-${id}`,
    status: "running",
    prompt: "orchestrate",
    harnessId: "claude-code",
    modelId: "example",
    sandboxId: null,
    writerEpoch: 1,
    traceId: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  })
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> }

function toolCaller(
  app: { inject: (opts: object) => Promise<{ statusCode: number; body: string }> },
  config: ReturnType<typeof loadConfig>,
) {
  return async (runId: string, token: string | undefined, name: string, args: Record<string, unknown> = {}) => {
    const response = await app.inject({
      method: "POST",
      url: `/api/internal/orchestration/${runId}`,
      headers: {
        authorization: `Bearer ${token ?? orchestrationAccess(config, runId).token}`,
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    })
    return {
      statusCode: response.statusCode,
      result: response.statusCode === 200 ? (JSON.parse(response.body).result as ToolResult) : undefined,
    }
  }
}

function parseJson(result: ToolResult | undefined) {
  assert.ok(result, "Expected MCP tool result")
  return JSON.parse(result.content[0].text)
}

describe("control plane orchestration MCP", () => {
  it("enforces run-scoped bearer auth without browser cookies in proxy mode", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture("proxy")
    t.after(close)
    const session = await orchestrator.createSession({ userId: "alex", title: "Parent" })
    await activeRun(store, session.id, "run-auth")
    const call = toolCaller(app, config)

    assert.equal((await app.inject({ method: "GET", url: "/api/sessions" })).statusCode, 401)
    assert.equal((await call("run-auth", "wrong", "list_sessions")).statusCode, 401)
    assert.equal((await call("run-missing", undefined, "list_sessions")).statusCode, 403)
    assert.equal((await call("run-auth", undefined, "list_sessions")).statusCode, 200)
  })

  it("supports session CRUD, ACP endpoint discovery, ownership scoping, and bot delegation", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    const call = toolCaller(app, config)

    const parent = await orchestrator.createSession({ userId: "alex", title: "Orchestrator" })
    const foreign = await orchestrator.createSession({ userId: "sam", title: "Foreign" })
    await activeRun(store, parent.id, "run-parent")

    // create_session without prompt
    const created = await call("run-parent", undefined, "create_session", { title: "Child Worker" })
    assert.equal(created.statusCode, 200)
    const childData = parseJson(created.result)
    assert.equal(childData.session.parentSessionId, parent.id)
    assert.equal(childData.session.harnessId, parent.harnessId)
    assert.equal(childData.session.modelId, parent.modelId)
    const childId = childData.session.id as string

    // list_sessions scoped to children vs all
    const listedChildren = parseJson((await call("run-parent", undefined, "list_sessions", { scope: "children" })).result)
    assert.deepEqual(listedChildren.sessions.map((s: { id: string }) => s.id), [childId])

    // Cross-user isolation
    const foreignRead = await call("run-parent", undefined, "get_session", { sessionId: foreign.id })
    assert.equal(foreignRead.result?.isError, true)

    // get_session returns peer ACP endpoint & matching token when sandbox is bound
    await store.updateSession(childId, { sandboxEndpoint: "http://10.0.0.42:8788", writerEpoch: 3 })
    const details = parseJson((await call("run-parent", undefined, "get_session", { sessionId: childId })).result)
    assert.equal(details.acp.url, "http://10.0.0.42:8788/acp")
    assert.equal(details.acp.eventsUrl, "http://10.0.0.42:8788/acp/events")
    assert.equal(details.acp.token, acpPeerToken(config, childId, 3))

    // read_session reads messages
    await store.appendEvent(childId, null, "user_message", { text: "Do task A" })
    await store.appendEvent(childId, null, "assistant_message", { text: "Finished task A" })
    const transcript = parseJson((await call("run-parent", undefined, "read_session", { sessionId: childId })).result)
    assert.equal(transcript.messages.length, 2)
    assert.equal(transcript.messages[1].text, "Finished task A")

    // Self-targeting rejected
    const selfMsg = await call("run-parent", undefined, "send_message", { sessionId: parent.id, prompt: "hello" })
    assert.equal(selfMsg.result?.isError, true)

    // delete_session removes idle child
    const deleted = parseJson((await call("run-parent", undefined, "delete_session", { sessionId: childId })).result)
    assert.equal(deleted.deleted, true)
    assert.equal(await store.getSession(childId), null)

    // list_bots returns enabled bots only
    await store.upsertBot({
      id: "bot-enabled",
      name: "Reviewer",
      description: "Reviews code",
      ownerId: "alex",
      avatarIcon: "code",
      avatarColor: "slate",
      harnessId: "claude-code",
      blueprintId: "default",
      modelId: "example",
      systemPrompt: "Review carefully",
      maxChildSessions: 4,
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    await store.upsertBot({
      id: "bot-disabled",
      name: "Disabled",
      description: "Off",
      ownerId: "alex",
      avatarIcon: "code",
      avatarColor: "slate",
      harnessId: "claude-code",
      blueprintId: "default",
      modelId: "example",
      systemPrompt: "Off",
      maxChildSessions: 4,
      enabled: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    const bots = parseJson((await call("run-parent", undefined, "list_bots")).result)
    assert.deepEqual(bots.bots.map((b: { id: string }) => b.id), ["bot-enabled"])

    // A bot caller's child inherits botId and cannot escape descendant-only scope to read unrelated sessions
    const botSession = await orchestrator.createSession({ userId: "alex", title: "Bot Parent", botId: "bot-enabled" })
    await activeRun(store, botSession.id, "run-bot-parent")
    const botChildRes = parseJson((await call("run-bot-parent", undefined, "create_session", { title: "Bot Child" })).result)
    assert.equal(botChildRes.session.botId, "bot-enabled")
    await activeRun(store, botChildRes.session.id, "run-bot-child")
    const escapedRead = await call("run-bot-child", undefined, "get_session", { sessionId: parent.id })
    assert.equal(escapedRead.result?.isError, true)
  })

  it("delivers orchestration MCP + peer ACP token to child turns and allows mid-turn steering of children", async (t) => {
    const turns: RunnerTurnRequest[] = []
    const steeredTexts: string[] = []
    let releaseChildTurn: (() => void) | undefined

    const fakeRunner = Fastify({ logger: false })
    fakeRunner.get("/health", async () => ({ status: "ok" }))
    fakeRunner.get("/activity", async () => ({
      sessionId: null,
      writerEpoch: 0,
      activeTurns: 0,
      backgroundProcesses: 0,
    }))
    fakeRunner.post("/reset", async () => ({ ok: true }))
    fakeRunner.post("/turns", async (request, reply) => {
      const body = request.body as RunnerTurnRequest
      turns.push(body)
      reply.raw.writeHead(200, { "content-type": "application/x-ndjson" })
      reply.raw.write(`${JSON.stringify({ type: "status", message: "running" })}\n`)
      await new Promise<void>((resolve) => {
        releaseChildTurn = resolve
      })
      reply.raw.write(`${JSON.stringify({ type: "complete", text: "Child done" })}\n`)
      reply.raw.end()
      reply.hijack()
    })
    fakeRunner.post("/turns/:runId/steer", async (request) => {
      const body = request.body as { text: string }
      steeredTexts.push(body.text)
      return { outcome: "injected" }
    })
    await fakeRunner.listen({ host: "127.0.0.1", port: 0 })
    const addr = fakeRunner.server.address()
    assert.ok(addr && typeof addr !== "string")
    const runnerUrl = `http://127.0.0.1:${addr.port}`

    const { app, store, orchestrator, config, close } = await fixture("dev", [runnerUrl])
    t.after(async () => {
      releaseChildTurn?.()
      await close()
      await fakeRunner.close()
    })

    const parent = await orchestrator.createSession({ userId: "alex", title: "Parent Orchestrator" })
    await activeRun(store, parent.id, "run-parent")
    const call = toolCaller(app, config)

    // Parent creates and starts a child session
    const created = parseJson((await call("run-parent", undefined, "create_session", {
      title: "Steerable Child",
      prompt: "Start working on feature X",
    })).result)
    const childId = created.session.id as string

    // Wait until the child turn reaches the runner
    for (let i = 0; i < 50 && turns.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(turns.length, 1)

    // Verify full parity: child turn receives orchestration MCP, sessionLookup MCP, and acpPeerToken
    const childTurn = turns[0]!
    assert.ok(childTurn.orchestration?.url.includes("/api/internal/orchestration/"))
    assert.ok(childTurn.sessionLookup?.url.includes("/api/internal/session-lookup/"))
    assert.ok(childTurn.acpPeerToken && childTurn.acpPeerToken.length > 0)

    // Parent steers the running child mid-turn!
    const steerResult = parseJson((await call("run-parent", undefined, "send_message", {
      sessionId: childId,
      prompt: "Actually prioritize edge cases first",
    })).result)
    assert.equal(steerResult.delivery, "steered")
    assert.deepEqual(steeredTexts, ["Actually prioritize edge cases first"])

    releaseChildTurn?.()
  })

  it("deduplicates create_session retries with operationKey and recovers from transient turn start failures", async (t) => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)

    const parent = await orchestrator.createSession({ userId: "alex", title: "Idempotent Parent" })
    await activeRun(store, parent.id, "run-idempotent-parent")
    const call = toolCaller(app, config)

    // 1. Concurrent promptless retries with the same operationKey create only one child
    const [p1, p2] = await Promise.all([
      call("run-idempotent-parent", undefined, "create_session", {
        title: "Idle Child",
        operationKey: "op-idle-1",
      }),
      call("run-idempotent-parent", undefined, "create_session", {
        title: "Idle Child",
        operationKey: "op-idle-1",
      }),
    ])
    const idle1 = parseJson(p1.result)
    const idle2 = parseJson(p2.result)
    assert.equal(idle1.session.id, idle2.session.id)

    // 2. Concurrent prompted retries with the same operationKey create one child and one initial run
    const [r1, r2] = await Promise.all([
      call("run-idempotent-parent", undefined, "create_session", {
        title: "Prompted Child",
        prompt: "Build feature Y",
        operationKey: "op-prompted-1",
      }),
      call("run-idempotent-parent", undefined, "create_session", {
        title: "Prompted Child",
        prompt: "Build feature Y",
        operationKey: "op-prompted-1",
      }),
    ])
    const prompted1 = parseJson(r1.result)
    const prompted2 = parseJson(r2.result)
    assert.equal(prompted1.session.id, prompted2.session.id)
    assert.equal(prompted1.run.id, prompted2.run.id)
    assert.ok(prompted1.deduplicated === true || prompted2.deduplicated === true)

    // Reusing operationKey with different parameters or prompt is rejected
    const mismatchedTitle = await call("run-idempotent-parent", undefined, "create_session", {
      title: "Different Title",
      prompt: "Build feature Y",
      operationKey: "op-prompted-1",
    })
    assert.equal((mismatchedTitle.result as { isError?: boolean }).isError, true)
    assert.match(parseJson(mismatchedTitle.result).error, /different create_session parameters/)

    const mismatchedPrompt = await call("run-idempotent-parent", undefined, "create_session", {
      title: "Prompted Child",
      prompt: "Build feature Z instead",
      operationKey: "op-prompted-1",
    })
    assert.equal((mismatchedPrompt.result as { isError?: boolean }).isError, true)
    assert.match(parseJson(mismatchedPrompt.result).error, /different prompt/)

    // 3. Transient startWebTurn failure with operationKey: retry reuses the child and starts the turn
    const realStartWebTurn = orchestrator.startWebTurn.bind(orchestrator)
    let failOnce = true
    orchestrator.startWebTurn = async (params) => {
      if (failOnce) {
        failOnce = false
        throw new Error("transient queue failure")
      }
      return realStartWebTurn(params)
    }

    const failedAttempt = await call("run-idempotent-parent", undefined, "create_session", {
      title: "Recovered Child",
      prompt: "Retryable task",
      operationKey: "op-recover-1",
    })
    assert.equal((failedAttempt.result as { isError?: boolean }).isError, true)
    const failedBody = parseJson(failedAttempt.result)
    assert.match(failedBody.error, /transient queue failure/)
    const recoveredChildId = failedBody.session.id as string

    const retryAttempt = parseJson((await call("run-idempotent-parent", undefined, "create_session", {
      title: "Recovered Child",
      prompt: "Retryable task",
      operationKey: "op-recover-1",
    })).result)
    assert.equal(retryAttempt.session.id, recoveredChildId)
    assert.ok(retryAttempt.run?.id)

    // 4. Without operationKey, a startWebTurn failure cleans up the child so no orphan remains
    const beforeOrphan = (await store.listSessions("alex")).filter((s) => s.parentSessionId === parent.id).length
    orchestrator.startWebTurn = async () => {
      throw new Error("unkeyed start failure")
    }
    const unkeyedFail = await call("run-idempotent-parent", undefined, "create_session", {
      title: "Should Not Orphan",
      prompt: "Fails before turn starts",
    })
    assert.equal((unkeyedFail.result as { isError?: boolean }).isError, true)
    const afterOrphan = (await store.listSessions("alex")).filter((s) => s.parentSessionId === parent.id).length
    assert.equal(afterOrphan, beforeOrphan)

    orchestrator.startWebTurn = realStartWebTurn
    const children = (await store.listSessions("alex")).filter((s) => s.parentSessionId === parent.id)
    assert.equal(children.length, 3)
  })
})
