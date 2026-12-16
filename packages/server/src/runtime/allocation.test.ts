import assert from "node:assert/strict"
import { it } from "node:test"
import { Sandbox, SandboxManager } from "@alibaba-group/opensandbox"
import { loadConfig } from "../config.js"
import { PostgresStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { OpenSandboxProvider } from "./opensandbox.js"
import { LocalWarmSlots } from "./warm-slots.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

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

  // Seed the warm pool with a "stale" sandbox that reports an active turn.
  const warmEntry = { slot: 1, owner: "owner-1", sandboxId: "stale-warm-sandbox" }
  await slots.reserve(1, 60_000, "compat-hash")
  // Manually inject a published warm slot to bypass prepareIdle.
  const reserved = await slots.reserve(1, 60_000)
  assert.ok(reserved)
  const entry = { ...reserved, sandboxId: "stale-warm-sandbox" }
  await slots.record(entry)
  await slots.publish(entry, 60_000)
  void warmEntry  // suppress unused warning

  const kill = t.mock.method(SandboxManager.prototype, "killSandbox", async () => {})
  t.mock.method(SandboxManager.prototype, "renewSandbox", async () => {})
  let creates = 0
  t.mock.method(Sandbox, "create", async () => {
    creates++
    return {
      id: "fresh-sandbox",
      close: async () => {},
      getEndpoint: async () => ({ endpoint: "http://fresh.test" }),
    } as unknown as Sandbox
  })
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    if (url === "http://stale-warm-sandbox.test/health") return new Response(null)
    // Stale warm sandbox: reports an orphaned active turn for a different session.
    if (url === "http://stale-warm-sandbox.test/activity") {
      return Response.json({
        activeTurns: 1, backgroundProcesses: 0, canRelease: false,
        writerEpoch: 3, sessionId: "some-other-session",
        reason: "Active work in progress (1 turns, 0 background processes)",
      })
    }
    if (url === "http://fresh.test/health") return new Response(null)
    if (url === "http://fresh.test/activity") return Response.json({ canStartTurn: true, canRelease: true })
    if (url === "http://fresh.test/turns") {
      assert.equal(options?.method, "POST")
      return new Response(JSON.stringify({ type: "complete", text: "Fresh sandbox worked" }) + "\n")
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  // Patch connect so stale-warm-sandbox maps to its test endpoint.
  const origConnect = provider.connect.bind(provider)
  t.mock.method(provider, "connect", async (sandboxId: string) => {
    if (sandboxId === "stale-warm-sandbox") return { endpoint: "http://stale-warm-sandbox.test" }
    return origConnect(sandboxId)
  })

  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test" })
  const command = { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }
  await sessions.recoverTurn(command, new AbortController().signal)

  const completed = await store.getRun(run.id)
  assert.equal(completed?.status, "completed", completed?.error ?? "run not completed")
  assert.equal(completed.sandboxId, "fresh-sandbox",
    "should have fallen back to a fresh sandbox, not the stale warm one")
  // The stale warm sandbox must be killed during the failed attach.
  assert.ok(
    kill.mock.calls.some(c => c.arguments[0] === "stale-warm-sandbox"),
    "stale warm sandbox should be killed on admission failure",
  )
  assert.equal(creates, 1, "exactly one fresh sandbox should be created")
})

// Regression: when the runner is busy because it is owned by a foreign session, the
// recovery activity must fail the run immediately rather than retrying until the 24h
// heartbeat deadline (as seen in trace 6ac90fa4e93c82f15336b9a14a3327e0 / 34c4d3c...).
it("fails fast when the runner reports a foreign session on the activity probe", { skip: !databaseUrl }, async t => {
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
      // Runner is owned by a completely different session with an active turn.
      return Response.json({
        activeTurns: 1, backgroundProcesses: 0, canRelease: false,
        writerEpoch: 7, sessionId: "foreign-session-id",
        reason: "Active work in progress (1 turns, 0 background processes)",
      })
    }
    throw new Error(`Unexpected fetch to ${url} — should not reach /turns on a foreign runner`)
  })

  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Test" })
  const command = { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }

  // A single recoverTurn call must mark the run failed immediately.
  await sessions.recoverTurn(command, new AbortController().signal)

  const failed = await store.getRun(run.id)
  assert.equal(failed?.status, "failed", "run should be marked failed on a foreign-session runner")
  assert.ok(failed?.error?.includes("not available"), `unexpected error: ${failed?.error}`)
  // The activity probe should have been called at most once per recovery attempt.
  assert.equal(activityCalls, 1, "should probe activity exactly once and fail fast, not retry in a loop")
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
