import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import Fastify from "fastify"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, type Store } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "../runtime/lifecycle.js"
import { createSandboxProvider } from "../runtime/opensandbox.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { registerCatalogRoutes } from "./catalog.js"

const env = {
  COMMIT_CHECKPOINT_STORAGE: "local",
  COMMIT_AUTH_MODE: "dev",
  LITELLM_API_BASE: "http://127.0.0.1:9/v1",
  LITELLM_API_KEY: "unit-test-key",
}

async function harnessesPayload(t: TestContext, temporalEnabled: boolean, store: Store) {
  const config = loadConfig({ ...env, COMMIT_TEMPORAL_ENABLED: String(temporalEnabled) })
  const gateway = new LiteLLMGateway(config)
  const orchestrator = new SessionOrchestrator(
    config, store, createSandboxProvider(config), createCheckpointStorage(config), gateway,
  )
  const app = Fastify()
  t.after(() => app.close())
  registerCatalogRoutes(app, orchestrator, createSandboxProvider(config), gateway, config, store)
  const res = await app.inject({ method: "GET", url: "/api/harnesses" })
  assert.equal(res.statusCode, 200)
  return res.json() as { harnesses: unknown[]; queuesFollowUps: boolean }
}

describe("catalog boot config", () => {
  it("reports that follow-up turns are not queued without durable execution", async t => {
    const payload = await harnessesPayload(t, false, new MemoryStore())
    assert.ok(payload.harnesses.length > 0)
    assert.equal(payload.queuesFollowUps, false)
  })

  it("reports queued follow-up turns when the orchestrator runs durably", async t => {
    const memory = new MemoryStore()
    // Exercise durable admission without requiring a Temporal worker or database in unit tests.
    const store = new PostgresStore("")
    t.after(() => store.close())
    t.mock.method(store, "getSetting", memory.getSetting.bind(memory))
    const payload = await harnessesPayload(t, true, store)
    assert.equal(payload.queuesFollowUps, true)
  })
})
