import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { BotSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { A2AGatewayOptions } from "./a2a-gateway.js"
import { botCallbackKey, listGatewayAgents, sendAgentMessage, syncBotAgents } from "./agents.js"
import { GatewaySettings } from "./settings.js"
import { botStore } from "../plugins/bots/store.js"

const config = loadConfig({ MOYAI_AUTH_MODE: "litellm", LITELLM_API_URL: "https://gateway.example.test",
  MOYAI_PUBLIC_URL: "https://moyai.example.test", LITELLM_API_KEY: randomUUID(), MOYAI_SESSION_SECRET: randomUUID(),
  MOYAI_A2A_SECRET: randomUUID(), MOYAI_A2A_ADVERTISED_BASE_URL: "https://bots.example.test/" })
const bot = BotSchema.parse({ id: "bot-1", name: "Reviewer", ownerId: "owner", systemPrompt: "never publish this",
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })

test("sync manages only its own active bot registrations, independent of memory", async t => {
  const store = new MemoryStore()
  const settings = new GatewaySettings(config, store)
  const options = new A2AGatewayOptions(config, store, settings)
  const sync = () => syncBotAgents(config, store, settings, options)
  const id = randomUUID()
  const calls: string[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (init.method === "GET") return Response.json([])
    calls.push(`${init.method} ${url.pathname}`)
    if (init.body) {
      const body = JSON.parse(String(init.body))
      assert.equal(body.agent_name, "moyai-bot-1")
      assert.equal(body.agent_card_params.url, "https://bots.example.test/a2a/bots/bot-1")
      assert.equal(body.agent_card_params.name, init.method === "PATCH" ? "Renamed" : "Reviewer")
      assert.equal(body.litellm_params.api_key, botCallbackKey(config.a2aSecret!, bot.id))
      assert.ok(!String(init.body).includes(bot.systemPrompt) && !String(init.body).includes(config.a2aSecret!))
    }
    return Response.json({ agent_id: id })
  })
  await botStore(store).upsertBot(bot)
  await botStore(store).upsertBot({ ...bot, id: "private", incognito: true })
  await botStore(store).upsertBot({ ...bot, id: "disabled", enabled: false })
  await sync()
  assert.deepEqual(calls, [])
  await options.save({ enabled: true })
  await assert.rejects(options.target(bot.id), /not yet registered/)
  await Promise.all([sync(), sync()])
  assert.equal(await options.target(bot.id), id)
  assert.equal((await options.registeredBots()).get(id), bot.id)
  await botStore(store).upsertBot({ ...bot, name: "Renamed" })
  await sync()
  await botStore(store).upsertBot({ ...bot, incognito: true })
  await sync()
  assert.equal((await options.registeredBots()).size, 0)
  await botStore(store).upsertBot(bot)
  await sync()
  await options.reset()
  await sync()
  assert.deepEqual(calls, ["POST /v1/agents", `PATCH /v1/agents/${id}`, `DELETE /v1/agents/${id}`,
    "POST /v1/agents", `DELETE /v1/agents/${id}`])
})

test("gateway agents use caller-scoped discovery, redact configuration and recheck access before each send", async () => {
  let allowed = true
  let sends = 0
  const request = async (path: string, init: RequestInit) => {
    if (path === "/v1/agents") return Response.json(allowed ? [
      { agent_id: "review", agent_name: "review", litellm_params: { api_key: "not-for-clients" },
        agent_card_params: { name: "Reviewer", description: "Check diffs", skills: [{ name: "Review" }], url: "https://private.example" } },
      { agent_id: "../bad", agent_name: "Invalid" }, { agent_id: "memory", agent_name: "Test (Moyai bot-1)" },
    ] : [])
    sends++
    assert.equal(path, "/a2a/review")
    const { params } = JSON.parse(String(init.body))
    assert.equal(params.message.metadata, undefined)
    assert.equal(params.message.parts[0].text, "Review this")
    return Response.json({ result: { parts: [{ kind: "text", text: "Done" }] } })
  }
  assert.deepEqual(await listGatewayAgents(request), [{ id: "review", name: "Reviewer", description: "Check diffs", skills: ["Review"] }])
  assert.equal((await sendAgentMessage(request, "review", "Review this")).text, "Done")
  allowed = false
  await assert.rejects(sendAgentMessage(request, "review", "Review this"), /not accessible/)
  assert.equal(sends, 1)
})


test("manual mode uses the routing name even with a deployment token and rejects unsigned local calls", async t => {
  const manual = { ...config, a2aRegistration: "manual" as const }
  const store = new MemoryStore()
  const settings = new GatewaySettings(manual, store)
  const options = new A2AGatewayOptions(manual, store, settings)
  await botStore(store).upsertBot(bot)
  await options.save({ enabled: true, agentTemplate: "team-{botId}" })
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json([]))
  await syncBotAgents(manual, store, settings, options)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal(await options.target(bot.id), undefined)
  await options.save({ agentTemplate: "new-{botId}" })
  await options.reset()
  const local = await options.localAgents()
  assert.equal(local("new-id", "new-bot-1"), bot.id)
  const request = async (path: string) => {
    assert.equal(path, "/v1/agents")
    return Response.json([{ agent_id: "manual", agent_name: "team-bot-1", agent_card_params: { name: "Reviewer" } }])
  }
  assert.equal((await listGatewayAgents(request, local))[0].botId, bot.id)
  await assert.rejects(sendAgentMessage(request, "manual", "hello", "msg", local), /not accessible/)
})

test("a lost create reply recovers only the marked registration and never posts twice", async t => {
  const store = new MemoryStore()
  const settings = new GatewaySettings(config, store)
  const options = new A2AGatewayOptions(config, store, settings)
  await botStore(store).upsertBot(bot)
  await options.save({ enabled: true })
  const id = randomUUID()
  let created: object | undefined
  let conflict = false
  const writes: string[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (init.method === "GET") return Response.json(conflict
      ? [{ agent_id: randomUUID(), agent_name: "moyai-bot-1" }] : created ? [created] : [])
    writes.push(`${init.method} ${url.pathname}`)
    if (init.method === "POST") {
      created = { ...JSON.parse(String(init.body)), agent_id: id }
      throw new Error("reply lost")
    }
    return Response.json({})
  })
  const sync = () => syncBotAgents(config, store, settings, options)
  await assert.rejects(sync())
  assert.deepEqual(await store.listGatewayGrants("a2a-registration:"), [])
  assert.equal((await store.listGatewayGrants("a2a-pending:")).length, 1)
  conflict = true
  await assert.rejects(sync())
  assert.equal((await options.registeredBots()).size, 0)
  conflict = false
  await sync()
  assert.equal(await options.target(bot.id), id)
  assert.deepEqual(await store.listGatewayGrants("a2a-pending:"), [])
  await options.reset()
  await sync()
  assert.deepEqual(writes, ["POST /v1/agents", `DELETE /v1/agents/${id}`])
})
