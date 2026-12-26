import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { createServer, type Server } from "node:http"
import { once } from "node:events"
import { after, it, type TestContext } from "node:test"
import { metrics, SpanStatusCode, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { AggregationTemporality, MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics"
import { CancelledFailure } from "@temporalio/activity"
import pg from "pg"
import type { Run } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { PostgresStore, type SessionCommand } from "../db/store.js"
import { DISABLED_HARNESSES_KEY } from "../harness-policy.js"
import { SessionOrchestrator, WarmCapacityWait } from "./lifecycle.js"
import { WarmPoolExhausted, type SandboxProvider } from "./opensandbox.js"
import type { CheckpointStorage } from "./storage.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const terminalFailureSpanName = "moyai.run.terminal_failure"

function captureTerminalFailureSpans(t: TestContext) {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  assert.equal(trace.setGlobalTracerProvider(provider), true)
  t.after(async () => { trace.disable(); await provider.shutdown() })
  return () => exporter.getFinishedSpans().filter(span => span.name === terminalFailureSpanName)
}

const reader = new class extends MetricReader {
  protected async onForceFlush() {}
  protected async onShutdown() {}
}({ aggregationTemporalitySelector: () => AggregationTemporality.DELTA })
const provider = new MeterProvider({ readers: [reader] })
assert.equal(metrics.setGlobalMeterProvider(provider), true)
after(async () => { metrics.disable(); await provider.shutdown() })

async function terminalMetrics() {
  const { resourceMetrics } = await reader.collect()
  return resourceMetrics.scopeMetrics.flatMap(scope => scope.metrics)
    .filter(metric => ["moyai.run.outcomes", "moyai.run.failures"].includes(metric.descriptor.name))
    .flatMap(metric => metric.dataPoints.map(point => ({
      metric: metric.descriptor.name, ...point.attributes, value: point.value,
    })))
}

// Deterministic regressions for recovered turns racing a delivered Stop, and for a
// disconnected turn whose runner never acknowledged the fence. Both paths otherwise
// surface only as timing-dependent timeouts in the full Temporal suite.
async function fixture(
  t: TestContext, runner: (req: { method?: string; url?: string }, respond: (status: number, body: unknown) => void) => void,
  options: {
    taskOrigin?: { parentRunId: string | null }; oom?: boolean; temporal?: boolean; supportsPreparedMcpAttach?: boolean
    sandbox?: Partial<SandboxProvider>; storage?: Partial<CheckpointStorage>
  } = {},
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
  const gatewayMcpToken = options.supportsPreparedMcpAttach ? randomUUID() : undefined
  const runnerAccess = t.mock.fn(async (): Promise<{
    gatewayBaseUrl: string; gatewayApiKey: string; teamId: null; gatewayMcpToken?: string
  }> => ({ gatewayBaseUrl: `${endpoint}/v1`, gatewayApiKey: "test-key", teamId: null, gatewayMcpToken }))

  const sessions = new SessionOrchestrator(
    loadConfig({ DATABASE_URL: isolatedUrl.toString(), MOYAI_TEMPORAL_ENABLED: String(options.temporal ?? true) }),
    store,
    {
      allocate: async () => assert.fail("Unexpected sandbox allocation"),
      release: async () => {},
      checkActivity: async () => ({
        activeTurns: 0, backgroundProcesses: 0, canRelease: true, canStartTurn: true,
        writerEpoch: 1, sessionId: null, turnAdmissionScope: "scope-1",
        supportsPreparedMcpAttach: options.supportsPreparedMcpAttach,
      }),
      status: () => assert.fail("Unexpected pool status probe"),
      close: async () => {},
      ...(options.oom && { diagnoseFailure: async () => ({ kind: "oom" as const, memoryLimit: "4Gi" }) }),
      ...options.sandbox,
    },
    { getUploadUrl: async () => assert.fail("Unexpected upload"), getDownloadUrl: async () => assert.fail("Unexpected download"), ...options.storage },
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
  await store.appendEvent(session.id, run.id, "user_message", { text: run.prompt, userId: session.userId, taskOrigin: options.taskOrigin })
  const turn: SessionCommand = { id: run.id, sessionId: session.id, runId: run.id, kind: "turn" }
  await store.enqueue(turn, session.userId, null)
  return { store, sessions, session, run, turn, requests, runnerAccess, isolatedUrl, endpoint }
}

it("queues a turn for a local session until its computer is back, then runs it in place", { skip: !databaseUrl }, async t => {
  let online = false
  const allocate = t.mock.fn(async () => {
    if (!online) throw new WarmPoolExhausted("Mac is offline")
    return { sandboxId: "sandbox-1", endpoint: "http://unused.invalid", fromWarmPool: false, profile: "portable" as const }
  })
  const { store, sessions, session, run, turn, requests } = await fixture(t, (_req, respond) => respond(200, { type: "complete", text: "Done" }), { sandbox: { allocate } })
  await store.updateSession(session.id, { computerId: "computer-1" })
  await assert.rejects(sessions.recoverTurn(turn, new AbortController().signal), WarmCapacityWait)
  assert.equal((await store.getRun(run.id))?.status, "queued")
  assert.deepEqual(requests, [])
  online = true
  await sessions.recoverTurn(turn, new AbortController().signal)
  assert.equal((await store.getRun(run.id))?.status, "completed")
  const after = await store.getSession(session.id)
  assert.equal(after?.sandboxId, "sandbox-1")
  assert.equal(after?.writerEpoch, 1)
  await store.updateSession(session.id, { lastActiveAt: new Date(0).toISOString() })
  await sessions.reapIdleSessions()
  assert.equal((await store.getSession(session.id))?.sandboxId, "sandbox-1")
  // Later tests count only their own outcomes.
  await terminalMetrics()
})

it("resumes a running local turn after a server restart without probing its computer first", { skip: !databaseUrl }, async t => {
  const { store, sessions, session, run, turn, requests } = await fixture(t, (_req, respond) => respond(200, { type: "complete", text: "Done" }), {
    sandbox: { checkActivity: async () => { throw new Error("Mac is offline") } },
  })
  Object.assign(sessions["config"], { openSandboxDomain: "sandboxes.example" })
  await store.updateSession(session.id, { computerId: "computer-1" })
  await store.markSubmitted(run.id, "scope-1", false)
  await sessions.recoverTurn(turn, new AbortController().signal)
  assert.equal((await store.getRun(run.id))?.status, "completed")
  assert.equal(requests.length, 1)
  assert.match(requests[0], /^GET .*\/events/)
  await terminalMetrics()
})

it("records one live connection per computer and keeps it with its owner", { skip: !databaseUrl }, async t => {
  const { store, session, isolatedUrl } = await fixture(t, () => assert.fail("Unexpected request"))
  const computer = { id: randomUUID(), userId: session.userId, name: "Mac", platform: "darwin", callbackUrl: "http://127.0.0.1:1", connectionId: "one", replicaUrl: "http://10.0.0.1:8787" }
  assert.equal(await store.connectComputer(computer), true)
  assert.deepEqual(await store.listComputers({ id: computer.id }), [{ ...computer, online: true }])
  assert.equal(await store.connectComputer({ ...computer, userId: "other", connectionId: "two" }), false)
  assert.equal(await store.connectComputer({ ...computer, connectionId: "two", replicaUrl: "http://10.0.0.2:8787" }), true)
  assert.equal(await store.touchComputer(computer.id, "one", false), false)
  assert.equal(await store.touchComputer(computer.id, "two", true), true)
  assert.equal((await store.listComputers({ userId: session.userId }))[0].replicaUrl, "http://10.0.0.2:8787")
  const pool = new pg.Pool({ connectionString: isolatedUrl.toString() })
  await pool.query("UPDATE computers SET last_seen_at = NOW() - interval '1 minute'")
  await pool.end()
  assert.equal((await store.listComputers({ id: computer.id }))[0].online, false)
  assert.equal(await store.touchComputer(computer.id, "two", false), true)
  assert.deepEqual((await store.listComputers({ id: computer.id }))[0], { ...computer, connectionId: null, replicaUrl: null, online: false })
  assert.deepEqual(await store.listComputers({ userId: "other" }), [])

  const stop = { runId: "run-1", sandboxId: "local-1", computerId: computer.id }
  await store.requestLocalStop(stop)
  await store.requestLocalStop(stop)
  assert.equal(await store.hasLocalStop("run-1"), true)
  assert.deepEqual(await store.listLocalStops(computer.id), [stop])
  await store.completeLocalStop("run-1")
  assert.equal(await store.hasLocalStop("run-1"), false)
  const cleanup = (id: string) => ({ runId: `local-${id}`, sandboxId: `local-${id}`, computerId: computer.id })
  await store.requestLocalStop(cleanup(session.id))
  await store.requestLocalStop(cleanup("deleted"))
  assert.deepEqual(await store.listLocalStops(computer.id), [cleanup("deleted")])
})

it("hands off a turn interrupted mid-stream by worker shutdown and resumes after its saved cursor", { skip: !databaseUrl }, async t => {
  const exporter = new InMemorySpanExporter()
  const tracing = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  tracing.register()
  t.after(async () => { await tracing.shutdown(); trace.disable() })
  const { store, sessions, session, run, turn } = await fixture(t, () => assert.fail("Unexpected unmocked request"))
  const worker = new AbortController()
  const shutdown = new CancelledFailure("WORKER_SHUTDOWN")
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
  await sessions.recoverTurn(turn, new AbortController().signal)
  assert.deepEqual(requests, ["POST /turns", `GET /turns/${run.id}/events`])
  assert.equal((await store.getRun(run.id))?.status, "completed")
  assert.equal(await store.hasCommand(turn), false)
  await sessions.recoverTurn(turn, new AbortController().signal)
  const spans = exporter.getFinishedSpans()
  const attempts = spans.filter(span => span.name === "moyai.session.run")
    .map(span => ({
      status: SpanStatusCode[span.status.code],
      message: span.status.message ?? null,
      outcome: span.attributes["moyai.run.attempt_outcome"] ?? null,
      exceptions: span.events.filter(event => event.name === "exception")
        .map(event => ({ type: event.attributes?.["exception.type"], message: event.attributes?.["exception.message"] })),
    }))
  const outcomes = await terminalMetrics()
  if (process.env.MOYAI_SHOW_RUN_TELEMETRY) {
    console.log(JSON.stringify({ attempts, outcomes }))
  }
  assert.deepEqual(attempts, [
    { status: "OK", message: null, outcome: "requeued", exceptions: [] },
    { status: "OK", message: null, outcome: null, exceptions: [] },
  ])
  for (const name of ["moyai.session.run", "moyai.sandbox.turn"]) {
    const span = spans.find(span => span.name === name)
    assert.ok(span, name)
    assert.equal(span.status.code, SpanStatusCode.OK, name)
    assert.equal(span.attributes["moyai.run.handoff"], true, name)
  }
  assert.deepEqual(outcomes, [{ metric: "moyai.run.outcomes", harness: run.harnessId, outcome: "success", value: 1 }])
})

it("records one terminal failure when a disconnected runner ran out of memory", { skip: !databaseUrl }, async t => {
  const terminalSpans = captureTerminalFailureSpans(t)
  const { store, sessions, run, turn } = await fixture(t, () => assert.fail("A dead runner cannot acknowledge a fence"), { oom: true })
  const workerId = randomUUID()
  assert.ok(await store.claimTurn(run.id, workerId))
  await store.markSubmitted(run.id, "scope-1", false)

  await sessions.failDisconnectedTurn(turn, workerId)
  await sessions.failDisconnectedTurn(turn, workerId)
  const finished = await store.getRun(run.id)
  assert.equal(finished?.status, "failed")
  assert.match(finished?.error ?? "", /out of memory/)
  const outcomes = await terminalMetrics()
  assert.deepEqual(outcomes.filter(point => point.metric === "moyai.run.outcomes"), [
    { metric: "moyai.run.outcomes", harness: run.harnessId, outcome: "failure", value: 1 },
  ])
  assert.deepEqual(terminalSpans().map(span => span.attributes["moyai.run.failure_reason"]), ["sandbox_oom"])
})

it("exports a standalone span when an activity times out outside its attempt", { skip: !databaseUrl }, async t => {
  const terminalSpans = captureTerminalFailureSpans(t)
  const { sessions, turn } = await fixture(t, () => assert.fail("Unexpected runner request"))
  await sessions.failInterruptedTurn(turn, true)
  await terminalMetrics()
  assert.deepEqual(terminalSpans().map(span => span.attributes["moyai.run.failure_reason"]), ["turn_timeout"])
})

it("exports a standalone span when a submitted turn's workflow closes", { skip: !databaseUrl }, async t => {
  const terminalSpans = captureTerminalFailureSpans(t)
  const { store, sessions, run, turn } = await fixture(t, (_request, respond) => respond(200, {}))
  const workflowRunId = randomUUID()
  assert.equal(await store.dispatchCommand(turn, async () => workflowRunId), true)
  await store.markSubmitted(run.id, null, false)
  await sessions.failClosedWorkflowTurn({ ...turn, workflowRunId }, "TERMINATED")
  await terminalMetrics()
  assert.deepEqual(terminalSpans().map(span => span.attributes["moyai.run.failure_reason"]), ["workflow_closed"])
})

it("does not count a terminal failure when the transaction cannot commit", { skip: !databaseUrl }, async t => {
  const terminalSpans = captureTerminalFailureSpans(t)
  const { store, sessions, run, turn, isolatedUrl } =
    await fixture(t, () => assert.fail("A dead runner cannot acknowledge a fence"), { oom: true })
  const client = new pg.Client({ connectionString: isolatedUrl.toString() })
  await client.connect()
  try {
    await client.query(`
      CREATE FUNCTION reject_run_finish() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Terminal write rejected'; END;
      $$;
      CREATE CONSTRAINT TRIGGER reject_run_finish AFTER UPDATE ON runs
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        WHEN (NEW.finished_at IS NOT NULL) EXECUTE FUNCTION reject_run_finish();
    `)
  } finally {
    await client.end()
  }
  const workerId = randomUUID()
  assert.ok(await store.claimTurn(run.id, workerId))
  await store.markSubmitted(run.id, "scope-1", false)

  await assert.rejects(sessions.failDisconnectedTurn(turn, workerId), /Terminal write rejected/)
  assert.equal((await store.getRun(run.id))?.finishedAt, null)
  assert.deepEqual(await terminalMetrics(), [])
  assert.deepEqual(terminalSpans(), [])
})

it("records an abandoned run once when recovering without Temporal", { skip: !databaseUrl }, async t => {
  const { store, sessions, session, run, isolatedUrl } = await fixture(t, () => assert.fail("Unexpected runner request"), { temporal: false })
  const client = new pg.Client({ connectionString: isolatedUrl.toString() })
  await client.connect()
  try {
    await client.query("UPDATE sessions SET updated_at = now() - interval '3 minutes' WHERE id = $1", [session.id])
  } finally {
    await client.end()
  }

  await Promise.all([sessions.recoverAbandonedRuns(), sessions.recoverAbandonedRuns()])
  assert.equal((await store.getRun(run.id))?.status, "failed")
  assert.deepEqual((await terminalMetrics()).filter(point => point.metric === "moyai.run.outcomes"), [
    { metric: "moyai.run.outcomes", harness: run.harnessId, outcome: "failure", value: 1 },
  ])
})

it("finishes a recovered turn as interrupted when its Stop was already delivered", { skip: !databaseUrl }, async t => {
  const terminalSpans = captureTerminalFailureSpans(t)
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
  assert.deepEqual(await terminalMetrics(), [
    { metric: "moyai.run.outcomes", harness: run.harnessId, outcome: "cancelled", value: 1 },
  ])
  assert.deepEqual(terminalSpans(), [])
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
  }, { supportsPreparedMcpAttach: true })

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

for (const [scenario, competing, staleReplay] of [
  ["by retiring the binding for the next turn", false, false],
  ["without retiring a competing run's binding", true, false],
  ["on the events route without resubmitting the turn", false, true],
] as const) {
  it(`recovers a rejected admission scope ${scenario}`, { skip: !databaseUrl }, async t => {
    const checkpoint = "checkpoints/last-success.tar.gz"
    const downloads: string[] = []
    const released: unknown[] = []
    const competingRunId = `run-${randomUUID()}`
    const scopeMismatch = { code: "STALE_WRITER", reason: "admission_scope_mismatch" }
    const { store, sessions, session, run, turn, requests, endpoint } = await fixture(t, (req, respond) => {
      if (req.url === "/replacement/turns") return respond(200, { type: "complete", text: "Restored." })
      if (req.url?.endsWith("/interrupt")) return respond(200, { ok: true })
      if (req.method === "GET") {
        if (staleReplay) return respond(409, scopeMismatch)
        const finish = () => respond(404, {})
        if (competing) {
          void store.withSession(session.id, tx => tx.createRun({
            ...run, id: competingRunId, operationKey: randomUUID(),
          })).then(finish)
        } else finish()
        return
      }
      respond(409, scopeMismatch)
    }, {
      sandbox: {
        allocate: async () => ({ sandboxId: "sandbox-2", endpoint: `${endpoint}/replacement`, fromWarmPool: false, profile: session.runtimeProfile }),
        release: async (id, url, owner) => { released.push([id, url, owner]) },
      },
      storage: { getDownloadUrl: async key => { downloads.push(key); return `${endpoint}/restore` } },
    })
    await store.updateSession(session.id, {
      latestCheckpointKey: checkpoint, checkpointNativeSessionId: "checkpoint-native", nativeSessionId: "unsaved-native",
    })

    await assert.rejects(sessions.recoverTurn(turn, new AbortController().signal), /disconnect/i)
    await sessions.recoverTurn(turn, new AbortController().signal)
    const failed = await store.getRun(run.id)
    assert.equal(failed?.status, "failed")
    assert.match(failed?.error ?? "", /runner result unavailable/i)
    const rejectedRequests = ["POST /turns", `GET /turns/${run.id}/events`]
    if (!staleReplay) rejectedRequests.push("POST /turns")
    assert.deepEqual(requests.map(request => request.split("?")[0]), rejectedRequests)
    const current = await store.getSession(session.id)
    if (competing) {
      assert.equal((await store.getRun(competingRunId))?.status, "running")
      assert.equal(current?.sandboxId, run.sandboxId)
      assert.deepEqual(released, [])
      return
    }

    assert.equal(current?.sandboxId, null)
    assert.equal(current?.sandboxEndpoint, null)
    assert.equal(current?.latestCheckpointKey, checkpoint)
    assert.equal(current?.nativeSessionId, "checkpoint-native")
    assert.deepEqual(released, [[run.sandboxId, endpoint, session.id]])
    const next = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Continue from checkpoint" })
    await sessions.recoverTurn({ ...turn, id: next.run.id, runId: next.run.id }, new AbortController().signal)
    const completed = await store.getRun(next.run.id)
    assert.equal(completed?.status, "completed")
    assert.equal(completed?.sandboxId, "sandbox-2")
    assert.deepEqual(downloads, [checkpoint])
    assert.deepEqual(requests.slice(rejectedRequests.length), ["POST /replacement/turns"])
  })
}

it("what an agent wanted to type into an app is kept only until its turn ends", { skip: !databaseUrl }, async t => {
  const { store, session, run } = await fixture(t, (_req, respond) => respond(200, { type: "complete", text: "" }))
  const input = { rawInput: { text: "private" } }
  for (const toolName of ["Computer · type_text", "Bash"]) {
    await store.createApproval({ id: `${toolName}-${run.id}`, sessionId: session.id, runId: run.id, toolName, summary: "", input,
      status: "pending", decidedBy: null, decidedAt: null, createdAt: new Date().toISOString() })
  }
  assert.deepEqual((await store.getApproval(`Computer · type_text-${run.id}`))?.input, input)
  await store.expirePendingApprovals(run.id)
  assert.deepEqual((await store.getApproval(`Computer · type_text-${run.id}`))?.input, {})
  assert.deepEqual((await store.getApproval(`Bash-${run.id}`))?.input, input)
})

it("persists the completed delegated result without continuing a disabled parent", { skip: !databaseUrl }, async t => {
  const { store, sessions, session, run, turn, requests } = await fixture(t, (_req, respond) =>
    respond(200, { type: "complete", text: "Found a missing assertion." }), { taskOrigin: { parentRunId: null } })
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

// Terminal failures must stay attributable from logs alone: the turn's trace can be
// lost entirely (e.g. a deploy interrupts the activity before its span exports), and
// the outcome metrics carry no run ID. Every finalization path must emit the
// terminal-outcome log with the run ID and a typed failure reason.
function captureTerminalOutcomeLogs(t: TestContext): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = []
  const original = console.log.bind(console)
  t.mock.method(console, "log", (...args: unknown[]) => {
    const [first] = args
    if (args.length === 1 && typeof first === "string" && first.startsWith("{")) {
      try {
        const parsed = JSON.parse(first) as Record<string, unknown>
        if (parsed.message === "Run reached terminal state") {
          lines.push(parsed)
          return
        }
      } catch {
        // Not JSON: fall through to the real logger.
      }
    }
    original(...args)
  })
  return lines
}

it("logs an attributable terminal outcome when restart recovery fails an abandoned run", { skip: !databaseUrl }, async t => {
  const terminalSpans = captureTerminalFailureSpans(t)
  const release = "2.2.0-test.173"
  const priorRelease = process.env.MOYAI_RELEASE
  process.env.MOYAI_RELEASE = release
  t.after(() => {
    if (priorRelease === undefined) delete process.env.MOYAI_RELEASE
    else process.env.MOYAI_RELEASE = priorRelease
  })
  const logs = captureTerminalOutcomeLogs(t)
  const { store, sessions, session, run, isolatedUrl } = await fixture(t, () => assert.fail("Unexpected runner request"), { temporal: false })
  const traceId = "b".repeat(32)
  await store.updateRun(run.id, { traceId })
  const client = new pg.Client({ connectionString: isolatedUrl.toString() })
  await client.connect()
  try {
    await client.query("UPDATE sessions SET updated_at = now() - interval '3 minutes' WHERE id = $1", [session.id])
  } finally {
    await client.end()
  }

  await sessions.recoverAbandonedRuns()
  assert.equal((await store.getRun(run.id))?.status, "failed")
  assert.equal(logs.length, 1, "restart recovery must emit exactly one terminal-outcome log")
  const [entry] = logs
  assert.equal(entry["moyai.run_id"], run.id)
  assert.equal(entry["moyai.session_id"], session.id)
  assert.equal(entry["moyai.harness_id"], run.harnessId)
  assert.equal(entry["moyai.model_id"], run.modelId)
  assert.equal(entry["moyai.run.outcome"], "failure")
  assert.equal(entry["moyai.run.failure_reason"], "server_restart")
  assert.equal(typeof entry["moyai.release"], "string")
  assert.notEqual(entry["moyai.release"], "")
  assert.equal(entry["moyai.release"], release)
  assert.equal(terminalSpans().length, 1)
  const [span] = terminalSpans()
  assert.equal(span.parentSpanId, undefined)
  assert.deepEqual(span.status, { code: SpanStatusCode.ERROR, message: "server_restart" })
  assert.deepEqual(span.events.map(event => event.name), ["run_failed"])
  assert.deepEqual(span.attributes, {
    "moyai.run_id": run.id, "moyai.session_id": session.id, "moyai.harness_id": run.harnessId,
    "moyai.model_id": run.modelId, "moyai.run.outcome": "failure", "moyai.run.failure_reason": "server_restart",
    "moyai.release": release, "moyai.run.trace_id": traceId,
  })
})

it("logs a typed terminal outcome when a disconnected runner ran out of memory", { skip: !databaseUrl }, async t => {
  const logs = captureTerminalOutcomeLogs(t)
  const { store, sessions, run, turn } = await fixture(t, () => assert.fail("A dead runner cannot acknowledge a fence"), { oom: true })
  const workerId = randomUUID()
  assert.ok(await store.claimTurn(run.id, workerId))
  await store.markSubmitted(run.id, "scope-1", false)

  await sessions.failDisconnectedTurn(turn, workerId)
  assert.equal((await store.getRun(run.id))?.status, "failed")
  assert.deepEqual(logs.map(entry => ({
    runId: entry["moyai.run_id"], outcome: entry["moyai.run.outcome"], reason: entry["moyai.run.failure_reason"],
  })), [{ runId: run.id, outcome: "failure", reason: "sandbox_oom" }])
  // The delta reader may still hold uncollected points from earlier tests, so match only this run's series.
  const failures = (await terminalMetrics())
    .filter(point => point.metric === "moyai.run.failures" && (point as Record<string, unknown>).reason === "sandbox_oom")
  assert.deepEqual(failures, [
    { metric: "moyai.run.failures", harness: run.harnessId, reason: "sandbox_oom", value: 1 },
  ])
})
