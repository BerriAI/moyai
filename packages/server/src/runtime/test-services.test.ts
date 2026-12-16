import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import type { RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { createSandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"

const testDatabaseUrl = "postgres://moyai:test-services-fixture@qa-db.example.test:5432/moyai_test"
const testTemporalAddress = "qa-temporal.example.test:7233"
const controlPlaneDatabaseUrl = "postgres://control-plane.example.test:5432/moyai"

async function fixture(t: TestContext, env: NodeJS.ProcessEnv) {
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_SESSION_SECRET: randomUUID(),
    ...env,
  })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async () => ({
    endpoint: "https://runner.example.test", sandboxId: "sandbox", fromWarmPool: false, profile: "portable" as const,
  }))
  const turns: RunnerTurnRequest[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/activity")) return Response.json({ canRelease: true })
    if (String(url).endsWith("/checkpoint") || String(url).endsWith("/reset")) return Response.json({ ok: true })
    turns.push(JSON.parse(String(init?.body)) as RunnerTurnRequest)
    return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
  })
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config))
  async function turnEnv(blueprintId: string) {
    const session = await sessions.createSession({ userId: "owner", harnessId: "codex", blueprintId })
    const { run } = await sessions.startTurn({ sessionId: session.id, userId: "owner", prompt: "run tests" })
    for (let i = 0; i < 400 && !(await store.getRun(run.id))?.finishedAt; i++) await delay(5)
    assert.equal((await store.getRun(run.id))?.status, "completed")
    return turns.at(-1)!.env
  }
  return { sessions, turnEnv }
}

test("forwards test services only to turns on opted-in blueprints", async t => {
  const { sessions, turnEnv } = await fixture(t, {
    DATABASE_URL: controlPlaneDatabaseUrl,
    MOYAI_SANDBOX_TEST_DATABASE_URL: testDatabaseUrl,
    MOYAI_SANDBOX_TEST_TEMPORAL_ADDRESS: testTemporalAddress,
    MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "fast-sandbox-kvm",
  })
  const optedIn = await turnEnv("fast-sandbox-kvm")
  assert.equal(optedIn.MOYAI_TEST_DATABASE_URL, testDatabaseUrl)
  assert.equal(optedIn.MOYAI_TEST_TEMPORAL_ADDRESS, testTemporalAddress)
  // The control-plane database URL never reaches a workload.
  assert.equal(optedIn.DATABASE_URL, undefined)
  assert.ok(!JSON.stringify(optedIn).includes(controlPlaneDatabaseUrl))

  const notOptedIn = await turnEnv("portable-default")
  assert.equal(notOptedIn.MOYAI_TEST_DATABASE_URL, undefined)
  assert.equal(notOptedIn.MOYAI_TEST_TEMPORAL_ADDRESS, undefined)

  // The blueprint catalog served by /api/blueprints never carries the secret-backed values.
  const catalog = JSON.stringify(sessions.listBlueprints())
  assert.ok(!catalog.includes(testDatabaseUrl))
  assert.ok(!catalog.includes(testTemporalAddress))
})

test("keeps turns free of test services when none are configured", async t => {
  const { turnEnv } = await fixture(t, {})
  const env = await turnEnv("fast-sandbox-kvm")
  assert.equal(env.MOYAI_TEST_DATABASE_URL, undefined)
  assert.equal(env.MOYAI_TEST_TEMPORAL_ADDRESS, undefined)
})
