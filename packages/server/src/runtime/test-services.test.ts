import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { BotSchema, type RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { createSandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { botStore } from "../plugins/bots/store.js"

// Composed at runtime so the fixture never commits a credential-shaped literal.
const testDatabasePassword = randomUUID()
const testDatabaseUrl = `postgres://moyai:${testDatabasePassword}@qa-db.example.test:5432/moyai_test`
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
  async function addBot(id: string, ownerId = "owner") {
    const now = new Date().toISOString()
    await botStore(store).upsertBot(BotSchema.parse({ id, name: id, ownerId, visibility: "organization", createdAt: now, updatedAt: now }))
  }
  // A bot turn follows the server-resolved bot path: the session is a persisted
  // bot chat and the orchestrator loads the enabled bot from the store itself.
  // Bot chats are deduplicated per user and bot, so scenarios that need a fresh
  // session for the same bot must use a distinct user.
  async function turnEnv(blueprintId: string, botId?: string, userId = "owner") {
    const session = await sessions.createSession({
      userId, harnessId: "codex", blueprintId,
      ...(botId ? { botId, isBotChat: true, title: botId } : {}),
    })
    const { run } = await sessions.startTurn({ sessionId: session.id, userId, prompt: "run tests", initiator: { source: "web", userId } })
    for (let i = 0; i < 400 && !(await store.getRun(run.id))?.finishedAt; i++) await delay(5)
    assert.equal((await store.getRun(run.id))?.status, "completed")
    return turns.at(-1)!.env
  }
  return { sessions, turnEnv, addBot }
}

test("forwards test services only to configured QA bot turns on opted-in blueprints", async t => {
  const { sessions, turnEnv, addBot } = await fixture(t, {
    DATABASE_URL: controlPlaneDatabaseUrl,
    MOYAI_SANDBOX_TEST_DATABASE_URL: testDatabaseUrl,
    MOYAI_SANDBOX_TEST_TEMPORAL_ADDRESS: testTemporalAddress,
    MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "fast-sandbox-kvm",
    MOYAI_SANDBOX_TEST_SERVICES_BOTS: "bot-qa, bot-qa-2",
  })
  await addBot("bot-qa")
  await addBot("bot-qa-2")
  await addBot("bot-other")

  const optedIn = await turnEnv("fast-sandbox-kvm", "bot-qa")
  assert.equal(optedIn.MOYAI_TEST_DATABASE_URL, testDatabaseUrl)
  assert.equal(optedIn.MOYAI_TEST_TEMPORAL_ADDRESS, testTemporalAddress)
  // The control-plane database URL never reaches a workload.
  assert.equal(optedIn.DATABASE_URL, undefined)
  assert.ok(!JSON.stringify(optedIn).includes(controlPlaneDatabaseUrl))

  // Ordinary chat sessions never receive the values, even on an opted-in blueprint.
  const ordinaryChat = await turnEnv("fast-sandbox-kvm")
  assert.equal(ordinaryChat.MOYAI_TEST_DATABASE_URL, undefined)
  assert.equal(ordinaryChat.MOYAI_TEST_TEMPORAL_ADDRESS, undefined)

  // An enabled bot outside the configured QA list receives nothing either.
  const unlistedBot = await turnEnv("fast-sandbox-kvm", "bot-other")
  assert.equal(unlistedBot.MOYAI_TEST_DATABASE_URL, undefined)
  assert.equal(unlistedBot.MOYAI_TEST_TEMPORAL_ADDRESS, undefined)

  // Another authenticated user chatting with or delegating to the same QA bot
  // is not its owner and receives nothing, even on the opted-in blueprint.
  const nonOwner = await turnEnv("fast-sandbox-kvm", "bot-qa", "intruder")
  assert.equal(nonOwner.MOYAI_TEST_DATABASE_URL, undefined)
  assert.equal(nonOwner.MOYAI_TEST_TEMPORAL_ADDRESS, undefined)

  // A listed QA bot on a blueprint that did not opt in receives nothing.
  const otherBlueprint = await turnEnv("portable-default", "bot-qa-2")
  assert.equal(otherBlueprint.MOYAI_TEST_DATABASE_URL, undefined)
  assert.equal(otherBlueprint.MOYAI_TEST_TEMPORAL_ADDRESS, undefined)

  // The blueprint catalog served by /api/blueprints never carries the secret-backed values.
  const catalog = JSON.stringify(sessions.listBlueprints())
  assert.ok(!catalog.includes(testDatabaseUrl))
  assert.ok(!catalog.includes(testTemporalAddress))
})

test("keeps turns free of test services when none are configured", async t => {
  const { turnEnv, addBot } = await fixture(t, {})
  await addBot("bot-qa")
  const env = await turnEnv("fast-sandbox-kvm", "bot-qa")
  assert.equal(env.MOYAI_TEST_DATABASE_URL, undefined)
  assert.equal(env.MOYAI_TEST_TEMPORAL_ADDRESS, undefined)
})
