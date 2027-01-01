import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import Fastify from "fastify"
import { BotSchema, NATIVE_DEFAULT_MODEL, workspaceDefaultModel, type RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { registerCatalogRoutes } from "../routes/catalog.js"
import { SESSION_DEFAULTS_KEY } from "../session-defaults.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { createSandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { botStore } from "../plugins/bots/store.js"

async function fixture(t: TestContext, { gatewayEnabled = false, local = true, gatewayModels = ["gateway-model"] } = {}) {
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_SESSION_SECRET: randomUUID(), MOYAI_LOCAL_WORKSPACE: String(local),
    MOYAI_LOCAL_HARNESS_AUTH_IDS: "codex", MOYAI_LOCAL_GATEWAY_ENABLED: String(gatewayEnabled),
    LITELLM_API_BASE: "http://gateway.test/v1", LITELLM_API_KEY: "gateway-test-key",
  })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async (sessionId: string) => ({
    endpoint: "http://runner.test", sandboxId: sessionId, fromWarmPool: false, profile: "portable" as const,
  }))
  const requests = new Map<string, RunnerTurnRequest>()
  const gatewayRequests: string[] = []
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = String(input)
    if (new URL(url).origin === "http://gateway.test") {
      gatewayRequests.push(url)
      assert.ok(gatewayEnabled || !local, "native-only mode must not contact a gateway")
      return Response.json({ data: url.endsWith("/models") ? gatewayModels.map(id => ({ id })) : [] })
    }
    if (url.endsWith("/activity")) return Response.json({ canRelease: true })
    if (url.endsWith("/checkpoint") || url.endsWith("/reset")) return Response.json({ ok: true })
    assert.equal(url, "http://runner.test/turns")
    const request = JSON.parse(String(init?.body)) as RunnerTurnRequest
    requests.set(request.runId, request)
    return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
  })
  const gateway = new LiteLLMGateway(config)
  const nativeEnv = { OPENAI_API_KEY: "existing-provider-key", OPENAI_BASE_URL: "http://native.test/v1", CODEX_PATH: "/native/bin/codex" }
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), gateway,
    undefined, undefined, undefined, undefined, undefined, nativeEnv)
  const app = Fastify()
  registerCatalogRoutes(app, sessions, sandboxes, gateway, config, store)
  t.after(() => app.close())
  async function turn(harnessId?: string, modelId?: string) {
    const session = await sessions.createSession({ userId: "owner", harnessId, modelId })
    const { run } = await sessions.startTurn({ sessionId: session.id, userId: "owner", prompt: "hello", interactive: true,
      initiator: { source: "web", userId: "owner" } })
    for (let attempt = 0; attempt < 400 && !(await store.getRun(run.id))?.finishedAt; attempt++) await delay(5)
    const finished = await store.getRun(run.id)
    assert.equal(finished?.status, "completed", finished?.error ?? undefined)
    const request = requests.get(run.id)
    assert.ok(request, "turn must reach the runner")
    return { request, session }
  }
  return { app, store, gateway, sessions, requests, turn, gatewayRequests, nativeEnv }
}

test("existing local agent starts without gateway discovery or provider configuration", async t => {
  const { app, turn, gatewayRequests, nativeEnv } = await fixture(t)
  const response = await app.inject("/api/models")
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json().models, [{ id: NATIVE_DEFAULT_MODEL, name: "Agent’s configured model", provider: "local", harnessIds: ["codex"] }])
  const { request, session } = await turn("codex", "old-gateway-model")
  assert.equal(session.modelId, NATIVE_DEFAULT_MODEL)
  assert.equal(request.modelId, NATIVE_DEFAULT_MODEL)
  assert.equal(request.localHarnessAuth, true)
  for (const [key, value] of Object.entries(nativeEnv)) assert.equal(request.env?.[key], value)
  assert.deepEqual(gatewayRequests, [])
})

test("a mixed workspace scopes gateway models and original credentials to the chosen harness", async t => {
  const { app, turn, nativeEnv } = await fixture(t, { gatewayEnabled: true })
  const response = await app.inject("/api/models")
  assert.equal(response.statusCode, 200)
  const models = response.json().models as Array<{ id: string; harnessIds: string[] }>
  assert.deepEqual(models.find(model => model.id === NATIVE_DEFAULT_MODEL)?.harnessIds, ["codex"])
  const gatewayModel = models.find(model => model.id === "gateway-model")
  assert.ok(gatewayModel)
  assert.ok(gatewayModel.harnessIds.includes("claude-code"))
  assert.equal(gatewayModel.harnessIds.includes("codex"), false)
  const native = await turn("codex", "gateway-model")
  assert.equal(native.request.localHarnessAuth, true)
  const connected = await turn("claude-code", "gateway-model")
  assert.equal(connected.request.localHarnessAuth, false)
  assert.equal(connected.request.modelId, "gateway-model")
  assert.equal(connected.request.gatewayApiKey, "gateway-test-key")
  for (const key of Object.keys(nativeEnv)) assert.equal(connected.request.env?.[key], undefined)
})

test("a native workspace default runs a model the gateway offers on a gateway harness", async t => {
  const { app, store, turn } = await fixture(t, { gatewayEnabled: true, gatewayModels: ["openai/gpt-5.1", "anthropic/claude-opus-5"] })
  await store.putSetting(SESSION_DEFAULTS_KEY, { harnessId: "codex", modelId: NATIVE_DEFAULT_MODEL })
  const { models } = (await app.inject("/api/models")).json()
  const { request, session } = await turn("claude-code")
  assert.equal(request.modelId, "anthropic/claude-opus-5")
  assert.equal((await store.getSession(session.id))?.modelId, "anthropic/claude-opus-5", "the chat shows the model it ran")
  assert.equal(request.modelId, workspaceDefaultModel(NATIVE_DEFAULT_MODEL, "claude-code", models), "the editor shows the model the server runs")
  assert.equal((await turn("codex")).request.modelId, NATIVE_DEFAULT_MODEL)
  // The workspace default can also name the gateway agent itself.
  await store.putSetting(SESSION_DEFAULTS_KEY, { harnessId: "claude-code", modelId: NATIVE_DEFAULT_MODEL })
  assert.equal((await turn()).request.modelId, "anthropic/claude-opus-5")
})

test("a scheduled bot turn and its follow-up keep the model the gateway offers", async t => {
  const { sessions, store, requests } = await fixture(t, { gatewayEnabled: true, gatewayModels: ["anthropic/claude-opus-5"] })
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({ id: "bot", ownerId: "owner", teamId: null, name: "Bot", description: "", systemPrompt: "",
    harnessId: "claude-code", modelId: NATIVE_DEFAULT_MODEL, blueprintId: "blueprint-default", enabled: true, createdAt: now, updatedAt: now }))
  const chat = await sessions.createSession({ userId: "owner", botId: bot.id, isBotChat: true, harnessId: bot.harnessId, modelId: bot.modelId })
  for (const prompt of ["first", "second"]) {
    const { run } = await sessions.startTurn({ sessionId: chat.id, userId: "owner", prompt, followup: true })
    for (let attempt = 0; attempt < 400 && !(await store.getRun(run.id))?.finishedAt; attempt++) await delay(5)
    assert.equal(requests.get(run.id)?.modelId, "anthropic/claude-opus-5")
  }
  assert.equal((await store.getSession(chat.id))?.modelId, "anthropic/claude-opus-5")
})

test("a bot moved back to the native default stops using its previous model", async t => {
  const { sessions, store, requests } = await fixture(t, { gatewayEnabled: true, gatewayModels: ["anthropic/claude-opus-5"] })
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({ id: "bot", ownerId: "owner", teamId: null, name: "Bot", description: "", systemPrompt: "",
    harnessId: "claude-code", modelId: "anthropic/claude-old", blueprintId: "blueprint-default", enabled: true, createdAt: now, updatedAt: now }))
  const chat = await sessions.createSession({ userId: "owner", botId: bot.id, isBotChat: true, harnessId: bot.harnessId, modelId: bot.modelId })
  await botStore(store).upsertBot({ ...bot, modelId: NATIVE_DEFAULT_MODEL })
  const { run } = await sessions.startTurn({ sessionId: chat.id, userId: "owner", prompt: "hello", followup: true })
  for (let attempt = 0; attempt < 400 && !(await store.getRun(run.id))?.finishedAt; attempt++) await delay(5)
  assert.equal(requests.get(run.id)?.modelId, "anthropic/claude-opus-5")
})

test("deleting a chat, or a store failure, while its model is chosen does not escape the turn", async t => {
  const { sessions, store, gateway, requests } = await fixture(t, { gatewayEnabled: true })
  const start = async () => {
    let choose!: () => void
    const chosen = new Promise<void>(resolve => { choose = resolve })
    const listing = t.mock.method(gateway, "listModels", async () => { await chosen; return [{ id: "gateway-model", provider: "test" }] })
    const chat = await sessions.createSession({ userId: "owner", harnessId: "claude-code", modelId: NATIVE_DEFAULT_MODEL })
    const { run } = await sessions.startTurn({ sessionId: chat.id, userId: "owner", prompt: "hello" })
    while (!listing.mock.callCount()) await delay(5)
    return { chat, run, choose }
  }
  // An escaped rejection fails this test: its callers do not wait for the turn.
  const deleted = await start()
  await store.deleteSession(deleted.chat.id)
  deleted.choose()
  await delay(50)
  assert.equal(requests.has(deleted.run.id), false)

  const failed = await start()
  const update = t.mock.method(store, "updateRun", async () => { update.mock.restore(); throw new Error("disk full") })
  failed.choose()
  for (let attempt = 0; attempt < 400 && !(await store.getRun(failed.run.id))?.finishedAt; attempt++) await delay(5)
  assert.equal((await store.getRun(failed.run.id))?.status, "failed")
})

test("a native agent starts without asking the gateway for models", async t => {
  const { turn, gatewayRequests } = await fixture(t, { gatewayEnabled: true })
  const { request } = await turn("codex", NATIVE_DEFAULT_MODEL)
  assert.equal(request.modelId, NATIVE_DEFAULT_MODEL)
  assert.deepEqual(gatewayRequests.filter(url => url.endsWith("/models")), [])
})

test("hosted deployments ignore local connection settings", async t => {
  const { app, turn, nativeEnv } = await fixture(t, { local: false })
  const response = await app.inject("/api/models")
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json().models.map((model: { id: string }) => model.id), ["gateway-model"])
  const { request } = await turn("codex", "gateway-model")
  assert.equal(request.localHarnessAuth, false)
  for (const key of Object.keys(nativeEnv)) assert.equal(request.env?.[key], undefined)
})
