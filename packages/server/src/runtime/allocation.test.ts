import assert from "node:assert/strict"
import { it } from "node:test"
import { Sandbox, SandboxApiException, SandboxManager } from "@alibaba-group/opensandbox"
import { loadConfig } from "../config.js"
import { PostgresStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { OpenSandboxProvider } from "./opensandbox.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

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
      if (url === "http://runner.test/activity") {
        return Response.json({ canStartTurn: true, sandboxId: "retry-sandbox", sessionId: null, writerEpoch: 0,
          turnAdmissionScope: "runner-scope" })
      }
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
