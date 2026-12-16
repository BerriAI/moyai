import assert from "node:assert/strict"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { Sandbox, SandboxApiException, SandboxManager } from "@alibaba-group/opensandbox"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { DEFAULT_BLUEPRINTS } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { PostgresStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { OpenSandboxProvider, type SandboxProvider } from "./opensandbox.js"
import { LocalWarmSlots } from "./warm-slots.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

for (const [scenario, expected] of [
  ["confirmed on disconnect", /sandbox ran out of memory \(1Gi limit\)/i],
  ["confirmed after reattachment retries", /sandbox ran out of memory \(configured limit: 4Gi\)/i],
  ["unconfirmed exit 137", /runner result unavailable/i],
] as const) it(`reports a submitted turn's runner loss: ${scenario}`, { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  await store.init()
  const config = loadConfig({
    DATABASE_URL: databaseUrl,
    MOYAI_TEMPORAL_ENABLED: "true",
    OPENSANDBOX_DOMAIN: "opensandbox.test",
    MOYAI_BLUEPRINT_RESOURCES: JSON.stringify({ "portable-default": { memory: "4Gi" } }),
  })
  const provider = new OpenSandboxProvider(config)
  const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "sandbox-oom-test" })
  t.after(async () => {
    await provider.close()
    await store.deleteSession(session.id)
    await store.close()
  })
  const sandboxId = "oom-sandbox"
  const endpoint = "http://runner.test"
  t.mock.method(provider, "allocate", async () => ({ sandboxId, endpoint, fromWarmPool: false, profile: "portable" }))
  t.mock.method(provider, "connect", async () => ({ endpoint }))
  t.mock.method(provider, "renew", async () => {})
  t.mock.method(provider, "checkActivity", async () => ({
    activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null,
  }))
  const status = t.mock.method(SandboxManager.prototype, "getSandboxInfo", async (id: string) => {
    assert.equal(id, sandboxId)
    if (scenario === "confirmed after reattachment retries" && status.mock.callCount() === 0) {
      return { id, status: { state: "Running" } }
    }
    return { id, metadata: scenario === "confirmed on disconnect" ? { "moyai.memory-limit": "1Gi" } : {},
      status: { state: "Failed", reason: "ContainerFailed",
        message: "1/1 observed pods failed; sample detail=Pod oom-sandbox-0 container sandbox exited with code 137"
          + (scenario === "unconfirmed exit 137" ? " (SIGKILL)" : " (OOMKilled)") } }
  })
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url)
    if (url.endsWith("/interrupt")) return new Response(null, { status: 404 })
    throw new TypeError("runner stream disconnected")
  })
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test" })
  const command = { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }
  const execution = sessions.recoverTurn(command, new AbortController().signal)
  if (scenario === "confirmed on disconnect") await execution
  else {
    let workerId: string | undefined
    await assert.rejects(execution, error => {
      if (!(error instanceof Error) || !("workerId" in error) || typeof error.workerId !== "string") return false
      workerId = error.workerId
      return true
    })
    await sessions.failDisconnectedTurn(command, workerId!)
  }
  const failed = await store.getRun(run.id)
  assert.equal(failed?.status, "failed")
  assert.match(failed?.error ?? "", expected)
  const errors = (await store.listEvents(session.id)).filter(event => event.runId === run.id && event.kind === "error")
  assert.deepEqual(errors.map(event => event.payload.message), [failed?.error])
  assert.equal(status.mock.callCount(), scenario === "confirmed on disconnect" ? 1 : 2)
  assert.equal(requests.filter(url => url === endpoint + "/turns").length, 1)
})

it("traces warm turn pre-submit stages before sending POST /turns", { skip: !databaseUrl }, async t => {
  const exporter = new InMemorySpanExporter()
  const tracing = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  tracing.register()
  t.after(async () => { await tracing.shutdown(); trace.disable() })
  const store = new PostgresStore(databaseUrl!)
  await store.init()
  const config = loadConfig({ DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "true" })
  const sandboxId = "warm-sandbox"
  const endpoint = "http://runner.test"
  const sandboxes: SandboxProvider = {
    allocate: async () => ({ sandboxId, endpoint, fromWarmPool: true, profile: "portable" }),
    release: async () => {},
    renew: async () => {},
    checkActivity: async () => ({ activeTurns: 0, backgroundProcesses: 0, canRelease: true,
      writerEpoch: 0, sessionId: null, turnAdmissionScope: "test-scope" }),
    status: () => ({ provider: "opensandbox", profile: "portable", warmAvailable: 1, boundActive: 0, totalCapacity: 1 }),
    close: async () => {},
  }
  const sessions = new SessionOrchestrator(config, store, sandboxes, {} as never, new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "warm-turn-trace-test" })
  t.after(async () => { await store.deleteSession(session.id); await store.close() })
  let atSubmit: string[] = []
  const submit = t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    assert.equal(url, endpoint + "/turns")
    assert.equal(options?.method, "POST")
    atSubmit = exporter.getFinishedSpans().map(span => span.name)
    return new Response(JSON.stringify({ type: "complete", text: "Warm turn worked" }) + "\n")
  })
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test" })
  await sessions.recoverTurn({ id: run.id, runId: run.id, sessionId: session.id, kind: "turn" }, new AbortController().signal)
  const completed = await store.getRun(run.id)
  assert.equal(completed?.status, "completed", completed?.error ?? undefined)
  assert.equal(submit.mock.callCount(), 1)
  const spans = exporter.getFinishedSpans()
  const runSpan = spans.find(span => span.name === "moyai.session.run")!
  const requestSpan = spans.find(span => span.name === "moyai.session.build_request")
  const stages = ["bind_persist", "lease_renew.initial", "activity_probe", "build_request", "submit_write",
    "build_request.slack_auth", "build_request.gateway_access", "build_request.github_context"].map(name => "moyai.session." + name)
  t.diagnostic(JSON.stringify({ traceId: runSpan.spanContext().traceId,
    stages: spans.filter(span => stages.includes(span.name)).map(span =>
      ({ name: span.name, ms: span.duration[0] * 1000 + span.duration[1] / 1e6 })) }))
  for (const name of stages) {
    const span = spans.find(span => span.name === name)
    assert.ok(span, name)
    assert.ok(atSubmit.includes(name), name + " must finish before POST /turns")
    const parent = name.startsWith("moyai.session.build_request.") ? requestSpan! : runSpan
    assert.equal(span.parentSpanId, parent.spanContext().spanId, name)
  }
})

// Regression: a warm sandbox with an orphaned active run must be rejected at attach
// time (not passed to executeRun where it would loop forever under Temporal retries).
it("rejects an admission-unready warm sandbox and falls back to a fresh one", { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  t.after(() => store.close())
  await store.init()
  const slots = new LocalWarmSlots()
  const config = loadConfig({
    DATABASE_URL: databaseUrl,
    MOYAI_TEMPORAL_ENABLED: "true",
    OPENSANDBOX_DOMAIN: "opensandbox.test",
    MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "1",
  })
  const provider = new OpenSandboxProvider(config, async () => 0, slots)
  t.after(() => provider.close())
  const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "warm-attach-test" })
  t.after(async () => {
    const cleanup = new PostgresStore(databaseUrl!)
    try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
  })

  const blueprint = DEFAULT_BLUEPRINTS[0]
  const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
  t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
  let warmCreates = 0
  let creates = 0
  const sandbox = (id: string) => ({
    id,
    close: async () => {},
    getEndpoint: async () => ({ endpoint: `http://${id}.test` }),
  }) as unknown as Sandbox
  t.mock.method(Sandbox, "create", async (options: Parameters<typeof Sandbox.create>[0]) => {
    if (options.timeoutSeconds === blueprint.idleTimeoutSeconds) return sandbox(`warm-${++warmCreates}`)
    creates++
    return sandbox("fresh-sandbox")
  })
  t.mock.method(Sandbox, "connect", async ({ sandboxId }: { sandboxId: string }) => sandbox(sandboxId))
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    if (url.endsWith("/health")) return new Response(null)
    // Stale warm sandbox: reports an orphaned active turn for a different session.
    if (url === "http://warm-1.test/activity") {
      return Response.json({
        activeTurns: 1, backgroundProcesses: 0, canRelease: false,
        writerEpoch: 3, sessionId: "some-other-session",
        reason: "Active work in progress (1 turns, 0 background processes)",
      })
    }
    if (url === "http://fresh-sandbox.test/activity") return Response.json({
      activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null,
    })
    if (url === "http://fresh-sandbox.test/turns") {
      assert.equal(options?.method, "POST")
      return new Response(JSON.stringify({ type: "complete", text: "Fresh sandbox worked" }) + "\n")
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  provider.warmup(blueprint)
  const deadline = Date.now() + 500
  while ((await provider.status()).warmAvailable < 1 && Date.now() < deadline) await delay(5)
  assert.equal((await provider.status()).warmAvailable, 1)

  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test" })
  const command = { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }
  await sessions.recoverTurn(command, new AbortController().signal)

  const completed = await store.getRun(run.id)
  assert.equal(completed?.status, "completed", completed?.error ?? "run not completed")
  assert.equal(completed.sandboxId, "fresh-sandbox",
    "should have fallen back to a fresh sandbox, not the stale warm one")
  // The stale warm sandbox must be killed during the failed attach.
  assert.ok(
    kill.mock.calls.some(c => c.arguments[0] === "warm-1"),
    "stale warm sandbox should be killed on admission failure",
  )
  assert.equal(creates, 1, "exactly one fresh sandbox should be created")
})

// Regression: when the runner is busy because it is owned by a foreign session, the
// recovery activity must fail the run immediately rather than retrying until the 24h
// heartbeat deadline (as seen in trace 6ac90fa4e93c82f15336b9a14a3327e0 / 34c4d3c...).
for (const [description, sameSession] of [
  ["fails fast when the runner reports a foreign session on the activity probe", false],
  ["retries when the runner reports active work for the same session", true],
] as const) it(description, { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  t.after(() => store.close())
  await store.init()
  const config = loadConfig({
    DATABASE_URL: databaseUrl,
    MOYAI_TEMPORAL_ENABLED: "true",
    OPENSANDBOX_DOMAIN: "opensandbox.test",
    MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "0",
  })
  const provider = new OpenSandboxProvider(config)
  t.after(() => provider.close())
  const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "foreign-session-test" })
  t.after(async () => {
    const cleanup = new PostgresStore(databaseUrl!)
    try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
  })

  let activityCalls = 0
  t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
  t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
  t.mock.method(Sandbox, "create", async () => ({
    id: "bound-sandbox",
    close: async () => {},
    getEndpoint: async () => ({ endpoint: "http://runner.test" }),
  } as unknown as Sandbox))
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "http://runner.test/health") return new Response(null)
    if (url === "http://runner.test/activity") {
      activityCalls++
      return Response.json({
        activeTurns: 1, backgroundProcesses: 0, canRelease: false,
        writerEpoch: 7, sessionId: sameSession ? session.id : "foreign-session-id",
        reason: "Active work in progress (1 turns, 0 background processes)",
      })
    }
    throw new Error(`Unexpected fetch to ${url} — should not reach /turns on a foreign runner`)
  })

  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test" })
  const command = { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }

  const recovery = sessions.recoverTurn(command, new AbortController().signal)
  if (sameSession) {
    await assert.rejects(recovery, /Active work in progress/)
    assert.equal((await store.getRun(run.id))?.finishedAt, null)
  } else {
    await recovery
    const failed = await store.getRun(run.id)
    assert.equal(failed?.status, "failed", "run should be marked failed on a foreign-session runner")
    assert.ok(failed?.error?.includes("not available"), `unexpected error: ${failed?.error}`)
  }
  assert.equal(activityCalls, 1, "should probe activity exactly once and fail fast, not retry in a loop")
})

for (const [description, checkpointNativeSessionId] of [
  ["clears the native session when an interrupted turn loses its sandbox even with a checkpoint", null],
  ["restores the checkpoint's native session when an interrupted turn loses its sandbox", "captured-native-session"],
] as const) it(description, { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  t.after(() => store.close())
  await store.init()
  const config = loadConfig({
    DATABASE_URL: databaseUrl,
    MOYAI_TEMPORAL_ENABLED: "true",
    OPENSANDBOX_DOMAIN: "opensandbox.test",
    MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "0",
  })
  const provider = new OpenSandboxProvider(config)
  t.after(() => provider.close())
  const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "allocation-test" })
  t.after(async () => {
    const cleanup = new PostgresStore(databaseUrl!)
    try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
  })
  const binding = { sandboxId: "reclaimed-sandbox", writerEpoch: 1 }
  await store.updateSession(session.id, {
    ...binding,
    sandboxEndpoint: "http://runner.test",
    nativeSessionId: "created-after-checkpoint",
    latestCheckpointKey: "previous-checkpoint",
    checkpointNativeSessionId,
  })
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Run a turn" })
  await store.updateRun(run.id, binding)
  await store.markSubmitted(run.id, null, false)
  t.mock.method(provider, "connect", async () => {
    throw new SandboxApiException({ statusCode: 404 })
  })

  await sessions.failInterruptedTurn({ id: run.id, runId: run.id, sessionId: session.id, kind: "turn" }, true)

  const current = await store.getSession(session.id)
  assert.equal(current?.sandboxId, null)
  assert.equal(current.sandboxEndpoint, null)
  assert.equal(current.nativeSessionId, checkpointNativeSessionId)
  assert.equal(current.latestCheckpointKey, "previous-checkpoint")
  assert.equal((await store.getRun(run.id))?.status, "failed")
})

for (const failure of ["create timeout", "endpoint failure"] as const) {
  it(`records a cancelled allocation's ${failure} and allows a new prompt`, { skip: !databaseUrl }, async t => {
    const store = new PostgresStore(databaseUrl!)
    t.after(() => store.close())
    await store.init()
    const config = loadConfig({
      DATABASE_URL: databaseUrl,
      MOYAI_TEMPORAL_ENABLED: "true",
      OPENSANDBOX_DOMAIN: "opensandbox.test",
      MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "0",
    })
    const provider = new OpenSandboxProvider(config)
    t.after(() => provider.close())
    const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
    const session = await sessions.createSession({ userId: "allocation-test" })
    t.after(async () => {
      const cleanup = new PostgresStore(databaseUrl!)
      try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
    })

    const cancel = new AbortController()
    const message = failure === "create timeout"
      ? "Redirect chain timed out (overallTimeoutMs=180000)" : "Runner endpoint unavailable"
    let creates = 0
    const create = t.mock.method(Sandbox, "create", async () => {
      const first = ++creates === 1
      if (first && failure === "create timeout") {
        cancel.abort()
        throw new Error(message)
      }
      return {
        id: first ? "failed-sandbox" : "retry-sandbox",
        close: async () => {},
        getEndpoint: async () => {
          if (first) {
            cancel.abort()
            throw new Error(message)
          }
          return { endpoint: "http://runner.test" }
        },
      } as unknown as Sandbox
    })
    const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
    t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
    t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
      if (url === "http://runner.test/health") return new Response(null)
      if (url === "http://runner.test/activity") return Response.json({ canStartTurn: true })
      assert.equal(url, "http://runner.test/turns")
      assert.equal(options?.method, "POST")
      return new Response(JSON.stringify({ type: "complete", text: "Retry worked" }) + "\n")
    })

    async function prompt(text: string) {
      const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: text })
      return { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }
    }
    const first = await prompt("First prompt")
    await sessions.recoverTurn(first, cancel.signal)
    assert.equal(cancel.signal.aborted, true)
    const failed = await store.getRun(first.runId)
    assert.equal(failed?.status, "failed")
    assert.equal(failed.error, message)
    assert.ok(failed.finishedAt)
    const errors = (await store.listEvents(session.id)).filter(event => event.runId === first.runId && event.kind === "error")
    assert.deepEqual(errors.map(event => event.payload), [{ message, status: "failed" }])
    assert.equal(await store.hasCommand(first), false)
    const current = await store.getSession(session.id)
    assert.equal(current?.status, "failed")
    assert.equal(current.sandboxId, null)
    assert.equal(current.sandboxEndpoint, null)
    assert.deepEqual(kill.mock.calls.map(call => call.arguments[0]), failure === "create timeout" ? [] : ["failed-sandbox"])

    const retry = await prompt("Next prompt")
    await sessions.recoverTurn(retry, new AbortController().signal)
    const completed = await store.getRun(retry.runId)
    assert.equal(completed?.status, "completed", completed?.error ?? undefined)
    assert.equal(completed.sandboxId, "retry-sandbox")
    assert.equal(create.mock.callCount(), 2)
    assert.equal(await store.hasCommand(retry), false)
  })
}
