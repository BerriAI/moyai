import assert from "node:assert/strict"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import type { Blueprint } from "@commit/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { createServer } from "../index.js"
import { SessionOrchestrator } from "./lifecycle.js"
import type { AllocatedSandbox, PoolStatus, SandboxProvider } from "./opensandbox.js"

// A sandbox provider whose allocate() never resolves, simulating a permanently
// stalled dispatch (e.g. a full warm pool or a hung Kubernetes provisioner).
function blockedSandboxProvider() {
  let rejectAllocate!: (err: Error) => void
  const blocked = new Promise<AllocatedSandbox>((_, reject) => { rejectAllocate = reject })
  void blocked.catch(() => {})
  const provider: SandboxProvider = {
    allocate: (_sessionId: string, _blueprint: Blueprint) => blocked,
    release: async () => {},
    checkActivity: async () => ({
      activeTurns: 0, backgroundProcesses: 0, canRelease: true,
      writerEpoch: 0, sessionId: null, canStartTurn: true,
    }),
    status: (): PoolStatus => ({
      provider: "warm-endpoints", profile: "portable",
      warmAvailable: 0, boundActive: 0, totalCapacity: 0,
    }),
    close: async () => {},
  }
  return { provider, unblock: () => rejectAllocate(new Error("test cleanup")) }
}

// Guard: startTurn must return the queued run and committed user_message event
// without waiting for sandbox allocation. A regression where `void executeRun()`
// is accidentally changed to `await executeRun()` will cause this test to time out.
it("startTurn returns queued run and committed user_message event immediately — blocked dispatch does not gate the response", async t => {
  const config = loadConfig({ COMMIT_TEMPORAL_ENABLED: "false" })
  const store = new MemoryStore()
  const { provider: sandboxes, unblock } = blockedSandboxProvider()
  const orchestrator = new SessionOrchestrator(
    config, store, sandboxes, {} as never, new LiteLLMGateway(config),
  )
  t.after(unblock)

  const session = await orchestrator.createSession({ userId: "dispatch-test" })

  const abort = new AbortController()
  let startTurnResult!: Awaited<ReturnType<SessionOrchestrator["startTurn"]>>
  try {
    startTurnResult = await Promise.race([
      orchestrator.startTurn({ sessionId: session.id, userId: "dispatch-test", prompt: "first message" }),
      delay(2000, undefined, { signal: abort.signal }).then(
        () => assert.fail("startTurn blocked on sandbox allocation instead of returning immediately"),
      ),
    ])
  } finally {
    abort.abort()
  }

  const { run, event } = startTurnResult
  assert.ok(run)
  assert.equal(run.status, "queued", "run must be queued at return — not held until allocation")
  assert.ok(event)
  assert.equal(event?.kind, "user_message")

  // Confirm the event is already in the store; SSE subscribers would see it on reconnect
  // even if the runner never starts.
  const committed = (await store.listEvents(session.id)).find(e => e.id === event?.id)
  assert.ok(committed, "user_message event must be committed to the store before startTurn resolves")
})

// Guard: HTTP 201 for POST /api/sessions with a prompt must arrive without
// waiting for sandbox allocation, and the body must include the queued run and
// user_message event (the client's first observable state).
it("POST /api/sessions with prompt returns 201 immediately — allocation does not gate the ack", async t => {
  const { provider: sandboxes, unblock } = blockedSandboxProvider()
  const server = await createServer({
    config: loadConfig({
      COMMIT_AUTH_MODE: "dev", COMMIT_TEMPORAL_ENABLED: "false", COMMIT_CHECKPOINT_STORAGE: "local",
    }),
    sandboxes,
  })
  t.after(async () => { unblock(); await server.close() })

  const abort = new AbortController()
  let response!: Awaited<ReturnType<typeof server.app.inject>>
  try {
    response = await Promise.race([
      server.app.inject({
        method: "POST", url: "/api/sessions",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "first message" }),
      }),
      delay(2000, undefined, { signal: abort.signal }).then(
        () => assert.fail("POST /api/sessions blocked on sandbox allocation — expected immediate 201"),
      ),
    ])
  } finally {
    abort.abort()
  }

  assert.equal(response.statusCode, 201)
  const { session, run, event } = response.json()
  assert.ok(session)
  assert.ok(run)
  assert.equal(run.status, "queued", "response body must reflect the queued state before runner setup")
  assert.ok(event)
  assert.equal(event.kind, "user_message", "response body must include the committed user_message event")
})

// Guard: HTTP 202 for POST /api/sessions/:id/messages (follow-up turn) must arrive
// without waiting for sandbox allocation. The user_message event must be committed
// before the response so SSE subscribers see it on reconnect even if the runner stalls.
it("POST /api/sessions/:id/messages returns 202 immediately — user_message committed before ack", async t => {
  const { provider: sandboxes, unblock } = blockedSandboxProvider()
  const server = await createServer({
    config: loadConfig({
      COMMIT_AUTH_MODE: "dev", COMMIT_TEMPORAL_ENABLED: "false", COMMIT_CHECKPOINT_STORAGE: "local",
    }),
    sandboxes,
  })
  t.after(async () => { unblock(); await server.close() })

  const createRes = await server.app.inject({
    method: "POST", url: "/api/sessions",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  })
  assert.equal(createRes.statusCode, 201)
  const { session } = createRes.json()

  const abort = new AbortController()
  let response!: Awaited<ReturnType<typeof server.app.inject>>
  try {
    response = await Promise.race([
      server.app.inject({
        method: "POST", url: `/api/sessions/${session.id}/messages`,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "first message" }),
      }),
      delay(2000, undefined, { signal: abort.signal }).then(
        () => assert.fail("POST /api/sessions/:id/messages blocked on sandbox allocation — expected immediate 202"),
      ),
    ])
  } finally {
    abort.abort()
  }

  assert.equal(response.statusCode, 202)
  const { run } = response.json()
  assert.ok(run)
  assert.equal(run.status, "queued")

  const events = await server.store.listEvents(session.id)
  const userMsg = events.find(e => e.runId === run.id && e.kind === "user_message")
  assert.ok(userMsg, "user_message event must be in the store before the 202 response is sent")
})
