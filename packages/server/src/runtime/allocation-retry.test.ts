import assert from "node:assert/strict"
import { it } from "node:test"
import { loadConfig } from "../config.js"
import { PostgresStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { StaleSandboxError, type SandboxProvider } from "./opensandbox.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

// Regression: a sandbox control-plane create that times out (undici
// TimeoutError after openSandboxReadyTimeoutSeconds) used to fail the run
// terminally before any prompt reached a model. A durable turn must retry the
// allocation stage under the admission budget and fail only once it runs out.
it("retries a durable turn's failed sandbox allocation instead of failing the run", { skip: !databaseUrl }, async t => {
  const store = new PostgresStore(databaseUrl!)
  const config = loadConfig({
    DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "true", MOYAI_CHECKPOINT_STORAGE: "local",
  })
  let attempts = 0
  const provider: SandboxProvider = {
    allocate: async () => {
      attempts++
      const error = new Error("The operation was aborted due to timeout")
      error.name = "TimeoutError"
      throw error
    },
    connect: async sandboxId => { throw new StaleSandboxError(sandboxId, "gone") },
    release: async () => {},
    checkActivity: async () => { throw new Error("No runner available") },
    status: () => ({ provider: "opensandbox", profile: "portable", warmAvailable: 0, boundActive: 0, totalCapacity: 0 }),
    close: async () => {},
  }
  const sessions = new SessionOrchestrator(config, store, provider, {} as never, new LiteLLMGateway(config))
  await store.init()
  const session = await sessions.createSession({ userId: "allocation-retry-test" })
  t.after(async () => {
    try { await store.deleteSession(session.id) } finally { await store.close() }
  })
  const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, prompt: "Hello" })
  const command = { id: run.id, runId: run.id, sessionId: session.id, kind: "turn" as const }
  for (let attempt = 1; attempt <= 3; attempt++) {
    await assert.rejects(sessions.recoverTurn(command, new AbortController().signal), /aborted due to timeout/,
      `attempt ${attempt} should rethrow for a durable retry`)
    assert.notEqual((await store.getRun(run.id))?.status, "failed",
      `attempt ${attempt} must not fail the run terminally`)
  }
  await sessions.recoverTurn(command, new AbortController().signal)
  assert.equal((await store.getRun(run.id))?.status, "failed",
    "the exhausted admission budget should fail the run")
  assert.equal(attempts, 4, "every admission attempt should retry the allocation stage")
})
