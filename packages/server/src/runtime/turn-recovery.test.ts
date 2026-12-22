import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { createServer, type Server } from "node:http"
import { once } from "node:events"
import { it, type TestContext } from "node:test"
import { SpanStatusCode, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import pg from "pg"
import type { Run } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { PostgresStore, type SessionCommand } from "../db/store.js"
import { DISABLED_HARNESSES_KEY } from "../harness-policy.js"
import { SessionOrchestrator } from "./lifecycle.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

// Deterministic regressions for recovered turns racing a delivered Stop, and for a
// disconnected turn whose runner never acknowledged the fence. Both paths otherwise
// surface only as timing-dependent timeouts in the full Temporal suite.
async function fixture(
  t: TestContext, runner: (req: { method?: string; url?: string }, respond: (status: number, body: unknown) => void) => void,
  taskOrigin?: { parentRunId: string | null },
  supportsPreparedMcpAttach = false,
) {
  const database = `moyai_recovery_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl })
  await admin.query(`CREATE DATABASE "${database}"`)
  const isolatedUrl = new URL(databaseUrl!)
  isolatedUrl.pathname = `/${database}`
  const store = new PostgresStore(isolatedUrl.toString())
  t.after(async () => {
    try {
      await store.close()
    } finally {
      try {
        await admin.query(`DROP DATABASE "${database}"`)
      } finally {
        await admin.end()
      }
    }
  })
  await store.init()

  const requests: string[] = []
  const server: Server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    runner(req, (status, body) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body) + "\n")
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const gatewayMcpToken = supportsPreparedMcpAttach ? randomUUID() : undefined
  const runnerAccess = t.mock.fn(async (): Promise<{
    gatewayBaseUrl: string; gatewayApiKey: string; teamId: null; gatewayMcpToken?: string
  }> => ({ gatewayBaseUrl: `${endpoint}/v1`, gatewayApiKey: "test-key", teamId: null, gatewayMcpToken }))

  const sessions = new SessionOrchestrator(
    loadConfig({ DATABASE_URL: isolatedUrl.toString(), MOYAI_TEMPORAL_ENABLED: "true" }),
    store,
    {
      allocate: async () => assert.fail("Unexpected sandbox allocation"),
      release: async () => {},
      checkActivity: async () => ({
        activeTurns: 0, backgroundProcesses: 0, canRelease: true, canStartTurn: true,
        writerEpoch: 1, sessionId: null, turnAdmissionScope: "scope-1",
        supportsPreparedMcpAttach,
      }),
      status: () => assert.fail("Unexpected pool status probe"),
      close: async () => {},
    },
    { getUploadUrl: async () => assert.fail("Unexpected upload"), getDownloadUrl: async () => assert.fail("Unexpected download") } as never,
    {
      login: undefined,
      runnerAccess,
      directModelMetadata: async () => undefined,
      buildAttributionHeaders: () => ({}),
    } as never,
    {
      workspaceContext: async () => ({ env: {}, workspaceFiles: {}, scopedSecrets: [] }),
    } as never,
  )

  const session = await sessions.createSession({ userId: `recovery-${randomUUID()}`, title: "Turn recovery" })
  await store.updateSession(session.id, { sandboxId: "sandbox-1", sandboxEndpoint: endpoint, writerEpoch: 1, status: "running" })
  const run: Run = {
    id: `run-${randomUUID()}`,
    sessionId: session.id,
    operationKey: `op-${randomUUID()}`,
    status: "running",
    prompt: "Recovered turn",
    harnessId: session.harnessId,
    modelId: session.modelId,
    sandboxId: "sandbox-1",
    writerEpoch: 1,
    traceId: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  }
  await store.createRun(run)
  await store.appendEvent(session.id, run.id, "user_message", { text: run.prompt, userId: session.userId, taskOrigin })
  const turn: SessionCommand = { id: run.id, sessionId: session.id, runId: run.id, kind: "turn" }
  await store.enqueue(turn, session.userId, null)
  return { store, sessions, session, run, turn, requests, runnerAccess }
}

it("hands off a turn interrupted mid-stream by worker shutdown and resumes after its saved cursor", { skip: !databaseUrl }, async t => {
  const exporter = new InMemorySpanExporter()
  const tracing = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  tracing.register()
  t.after(async () => { await tracing.shutdown(); trace.disable() })
  const { store, sessions, session, run, turn } = await fixture(t, () => assert.fail("Unexpected unmocked request"))
  const worker = new AbortController()
  const shutdown = new Error("WORKER_SHUTDOWN")
  const encoder = new TextEncoder()
  let streamed = false
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    const request = new URL(url)
    requests.push(`${options?.method ?? "GET"} ${request.pathname}`)
    if (request.pathname === "/turns") {
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!streamed) {
            streamed = true
            controller.enqueue(encoder.encode(JSON.stringify({ type: "delta", text: "Partial" }) + "\n"))
          } else {
            worker.abort(shutdown)
            controller.error(shutdown)
          }
        },
      }, { highWaterMark: 0 }))
    }
    assert.equal(request.searchParams.get("after"), "1")
    return new Response(JSON.stringify({ type: "complete", text: "Recovered" }) + "\n")
  })

  await assert.rejects(sessions.recoverTurn(turn, worker.signal), error => error === shutdown)
  const pending = await store.getRun(run.id)
  assert.equal(pending?.status, "running")
  assert.equal(pending?.finishedAt, null)
  assert.equal(pending?.error, null)
  assert.equal(await store.hasCommand(turn), true)
  const events = await store.listEvents(session.id)
  assert.ok(events.some(event => event.runId === run.id && event.kind === "assistant_delta"))
  assert.ok(!events.some(event => event.runId === run.id && event.kind === "error"))
  const spans = exporter.getFinishedSpans()
  for (const name of ["moyai.session.run", "moyai.sandbox.turn"]) {
    const span = spans.find(span => span.name === name)
    assert.ok(span, name)
    assert.equal(span.status.code, SpanStatusCode.OK, name)
    assert.equal(span.attributes["moyai.run.handoff"], true, name)
  }

  await sessions.recoverTurn(turn, new AbortController().signal)
  assert.deepEqual(requests, ["POST /turns", `GET /turns/${run.id}/events`])
  assert.equal((await store.getRun(run.id))?.status, "completed")
  assert.equal(await store.hasCommand(turn), false)
})

it("finishes a recovered turn as interrupted when its Stop was already delivered", { skip: !databaseUrl }, async t => {
  const { store, sessions, session, run, turn, requests, runnerAccess } = await fixture(t, (req, respond) => {
    assert.fail(`The runner must not receive ${req.method} ${req.url} for a stopped turn`)
  })
  const stop: SessionCommand = { id: `interrupt-${run.id}`, sessionId: session.id, runId: run.id, kind: "interrupt" }
  await store.enqueue(stop, session.userId, null)
  // Both commands were delivered to a workflow that closed before the turn was submitted.
  assert.equal(await store.dispatchCommand(turn, async () => "wf-run-1"), true)
  assert.equal(await store.dispatchCommand(stop, async () => "wf-run-1"), true)

  await sessions.recoverTurn(turn, new AbortController().signal)

  const finished = await store.getRun(run.id)
  assert.equal(finished?.status, "interrupted")
  assert.ok(finished?.finishedAt)
  assert.deepEqual(requests, [], "the prompt was never submitted to the runner")
  assert.equal(runnerAccess.mock.callCount(), 0, "a stopped turn must not request gateway credentials")
  const events = await store.listEvents(session.id)
  assert.equal(events.filter(event => event.runId === run.id && event.payload.status === "interrupted").length, 1)
})

for (const when of ["after queueing", "while building the runner request"]) {
  it(`refuses an unsubmitted turn if its harness is disabled ${when}`, { skip: !databaseUrl }, async t => {
    const { store, sessions, run, turn, requests, runnerAccess } = await fixture(t, (_req, respond) => respond(500, {}))
    const disable = () => store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: [run.harnessId] })
    await store.updateRun(run.id, { status: "queued" })
    if (when === "after queueing") await disable()
    else {
      runnerAccess.mock.mockImplementationOnce(async () => {
        await disable()
        return { gatewayBaseUrl: "https://gateway.test/v1", gatewayApiKey: "test-key", teamId: null }
      })
    }
    await sessions.recoverTurn(turn, new AbortController().signal)
    const finished = await store.getRun(run.id)
    assert.equal(finished?.status, "failed")
    assert.ok(finished.finishedAt)
    assert.equal(finished.error, "The Claude Code harness is disabled by an administrator.")
    assert.deepEqual(requests, [])
    assert.equal(await store.hasCommand(turn), false)
    assert.equal(runnerAccess.mock.callCount(), when === "after queueing" ? 0 : 1)
  })
}

it("recovers an admitted turn but fences it rather than replaying it if the runner never started it", { skip: !databaseUrl }, async t => {
  for (const started of [true, false]) {
    const { store, sessions, run, turn, requests } = await fixture(t, (req, respond) => {
      if (req.method === "GET") respond(started ? 200 : 404, started ? { type: "complete", text: "Done." } : {})
      else respond(req.url?.endsWith("/interrupt") ? 200 : 500, { ok: false })
    })
    await store.claimTurn(run.id, randomUUID())
    await store.markSubmitted(run.id, "scope-1", false)
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: [run.harnessId] })
    await sessions.recoverTurn(turn, new AbortController().signal)
    const finished = await store.getRun(run.id)
    assert.equal(finished?.status, started ? "completed" : "failed")
    assert.equal(finished?.error, started ? null : "The Claude Code harness is disabled by an administrator.")
    assert.deepEqual(requests.map(request => request.split("?")[0]), [
      `GET /turns/${run.id}/events`, ...(started ? [] : [`POST /turns/${run.id}/interrupt`]),
    ])
  }
})

// Replays prod trace 288fa4f4fb677161a8b1b8f657f45c08: a checkpoint still mutating the
// workspace overlaps a submitted turn's recovery. With a typed busy conflict the turn
// retries with its reservation intact instead of failing "Runner result unavailable".
it("retries a recovered turn whose runner reports a busy checkpoint and admits it afterwards", { skip: !databaseUrl }, async t => {
  let busy = true
  const conflict = { error: "The workspace is busy with a checkpoint or restore. Retry once it completes.", code: "RUNNER_BUSY", reason: "resetting" }
  const { store, sessions, run, turn, requests } = await fixture(t, (req, respond) => {
    if (busy) return respond(409, conflict)
    if (req.method === "GET") return respond(404, {})
    respond(200, { type: "complete", text: "Admitted after checkpoint." })
  })
  await store.claimTurn(run.id, randomUUID())
  await store.markSubmitted(run.id, "scope-1", false)

  await assert.rejects(sessions.recoverTurn(turn, new AbortController().signal), /busy/i)
  const pending = await store.getRun(run.id)
  assert.equal(pending?.status, "running")
  assert.equal(pending?.finishedAt, null, "a busy conflict must not fail the turn")
  assert.equal(await store.hasCommand(turn), true)

  busy = false
  await sessions.recoverTurn(turn, new AbortController().signal)
  const finished = await store.getRun(run.id)
  assert.equal(finished?.status, "completed")
  assert.equal(finished?.error, null)
  assert.deepEqual(requests.map(request => request.split("?")[0]), [
    `GET /turns/${run.id}/events`,
    `GET /turns/${run.id}/events`, "POST /turns",
  ], "exactly one resubmission, only after the runner proved nothing was admitted")
})

it("does not fence a busy turn after preparing MCP", { skip: !databaseUrl }, async t => {
  let prepared = false
  const { store, sessions, run, turn, requests } = await fixture(t, (req, respond) => {
    if (req.url === "/acp/prepared-mcp-attach" && req.method === "POST") {
      prepared = true
      return respond(200, { attached: true, servers: ["gateway-mcp"] })
    }
    if (req.url === "/acp/prepared-mcp-attach") return respond(200, { ok: true })
    if (req.method === "GET") return respond(404, {})
    if (prepared) {
      prepared = false
      return respond(409, { code: "RUNNER_BUSY", reason: "resetting" })
    }
    respond(200, { type: "complete", text: "Admitted after checkpoint." })
  }, undefined, true)

  await assert.rejects(sessions.recoverTurn(turn, new AbortController().signal), /busy/i)
  assert.equal((await store.getRun(run.id))?.status, "running")
  await sessions.recoverTurn(turn, new AbortController().signal)
  assert.equal((await store.getRun(run.id))?.status, "completed")
  assert.deepEqual(requests.map(request => request.split("?")[0]), [
    "POST /acp/prepared-mcp-attach", "POST /turns",
    `GET /turns/${run.id}/events`, "POST /turns",
  ])
})

// The same sequence with a genuine stale-writer conflict must keep fencing: the
// reservation is gone, so the turn fails without any replay attempt.
it("still fences a recovered turn whose runner reservation genuinely changed", { skip: !databaseUrl }, async t => {
  const { store, sessions, run, turn, requests } = await fixture(t, (req, respond) => {
    if (req.method === "GET") return respond(404, {})
    if (req.url?.endsWith("/interrupt")) return respond(200, { ok: true })
    respond(409, { error: "Runner turn admission scope changed", code: "STALE_WRITER" })
  })
  await store.claimTurn(run.id, randomUUID())
  await store.markSubmitted(run.id, "scope-1", false)

  await sessions.recoverTurn(turn, new AbortController().signal)
  const finished = await store.getRun(run.id)
  assert.equal(finished?.status, "failed")
  assert.match(finished?.error ?? "", /runner result unavailable/i)
  assert.equal(await store.hasCommand(turn), false)
  assert.deepEqual(requests.map(request => request.split("?")[0]), [
    `GET /turns/${run.id}/events`, "POST /turns", `POST /turns/${run.id}/interrupt`,
  ])
})

it("persists the completed delegated result without continuing a disabled parent", { skip: !databaseUrl }, async t => {
  const { store, sessions, session, run, turn, requests } = await fixture(t, (_req, respond) =>
    respond(200, { type: "complete", text: "Found a missing assertion." }), { parentRunId: null })
  const parent = await sessions.createSession({ userId: session.userId, harnessId: "codex", title: "Parent" })
  await store.updateSession(session.id, { parentSessionId: parent.id, taskKey: run.operationKey })
  await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: [parent.harnessId] })

  await sessions.recoverTurn(turn, new AbortController().signal)
  assert.deepEqual(requests, ["POST /turns"])
  const finished = await store.getRun(run.id)
  assert.equal(finished?.status, "completed")
  assert.ok(finished.finishedAt)
  assert.equal(await store.hasCommand(turn), false)
  const result = (await store.listEvents(parent.id)).find(event => event.kind === "task_result")
  assert.equal(result?.payload.text, "Found a missing assertion.")
  assert.deepEqual(await store.listRuns(parent.id), [])
})

it("does not record a disconnected turn as failed until the runner acknowledges the fence", { skip: !databaseUrl }, async t => {
  let healthy = false
  const { store, sessions, session, run, turn } = await fixture(t, (req, respond) => {
    assert.equal(req.url, `/turns/${run.id}/interrupt`)
    if (healthy) respond(200, { ok: true })
    else respond(503, { error: "fence unavailable" })
  })
  assert.equal(await store.dispatchCommand(turn, async () => "wf-run-1"), true)
  const workerId = randomUUID()
  const claim = await store.claimTurn(run.id, workerId)
  assert.ok(claim)
  await store.markSubmitted(run.id, "scope-1", false)

  // The runner is unreachable or refuses the fence: the turn may still be executing
  // there, so the recovery activity must retry instead of declaring the turn failed.
  await assert.rejects(sessions.failDisconnectedTurn(turn, workerId))
  assert.equal((await store.getRun(run.id))?.finishedAt, null)

  healthy = true
  await sessions.failDisconnectedTurn(turn, workerId)
  const finished = await store.getRun(run.id)
  assert.equal(finished?.status, "failed")
  assert.match(finished?.error ?? "", /runner result unavailable/i)
})
