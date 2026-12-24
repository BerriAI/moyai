import assert from "node:assert/strict"
import { it } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

for (const [sender, options] of Object.entries({
  user: { userAuthored: true }, wake: { background: true }, agent: {},
})) {
  it(`a message queued by the ${sender} ${sender === "user" ? "clears" : "keeps"} what the turn before it still needed`, { skip: !databaseUrl }, async t => {
    const store = new PostgresStore(databaseUrl!)
    let sessionId: string | undefined
    t.after(async () => {
      try { if (sessionId) await store.deleteSession(sessionId) } finally { await store.close() }
    })
    await store.init()
    t.mock.method(globalThis, "fetch", async () => Response.json({ data: [] }))
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "true", DATABASE_URL: databaseUrl })
    const sandboxes = {
      async allocate(): Promise<never> { throw new Error("No sandbox in this test") },
      async release() {}, async close() {},
      async checkActivity() {
        return { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null }
      },
      status() { return { provider: "warm-endpoints" as const, profile: "portable" as const, warmAvailable: 0, boundActive: 0, totalCapacity: 0 } },
    }
    const storage = { async getUploadUrl() { return "file:///unused" }, async getDownloadUrl() { return "file:///unused" } }
    const orchestrator = new SessionOrchestrator(config, store, sandboxes, storage, new LiteLLMGateway(config))
    const { id } = await orchestrator.createSession({ userId: "user-test" })
    sessionId = id
    const { run } = await orchestrator.startTurn({
      sessionId: id, userId: "user-test", prompt: "us-east", ...options,
      initiator: { source: "web", userId: "user-test" },
    })
    await store.updateSession(id, { needsYou: "Pick a region" })
    await orchestrator.recoverTurn({ id: run.id, kind: "turn", sessionId: id, runId: run.id }, new AbortController().signal).catch(() => {})
    assert.ok((await store.getRun(run.id))?.executingAt)
    assert.equal((await store.getSession(id))?.needsYou, sender === "user" ? null : "Pick a region")
  })
}

it("a failure reopens a session marked done while its turn was starting", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [] }))
  const store = new MemoryStore()
  const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
  let sessionId = ""
  const sandboxes = {
    async allocate(): Promise<never> {
      // A click meant for the previous failure can land after the retry has started.
      await store.updateSession(sessionId, { boardStage: "done" })
      throw new Error("No sandbox in this test")
    },
    async release() {}, async close() {},
    async checkActivity() {
      return { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null }
    },
    status() { return { provider: "warm-endpoints" as const, profile: "portable" as const, warmAvailable: 0, boundActive: 0, totalCapacity: 0 } },
  }
  const storage = { async getUploadUrl() { return "file:///unused" }, async getDownloadUrl() { return "file:///unused" } }
  const orchestrator = new SessionOrchestrator(config, store, sandboxes, storage, new LiteLLMGateway(config))
  sessionId = (await orchestrator.createSession({ userId: "user-test" })).id
  await orchestrator.startTurn({ sessionId, userId: "user-test", prompt: "Try again", userAuthored: true })
  await t.waitFor(async () => assert.equal((await store.getSession(sessionId))?.status, "failed"), { timeout: 5000 })
  assert.equal((await store.getSession(sessionId))?.boardStage, null)
})
