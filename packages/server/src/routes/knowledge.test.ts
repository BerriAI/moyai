import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import Fastify from "fastify"
import { AutomationSchema, BotSchema, RunSchema, SessionSchema } from "@moyai/shared"
import { AccountError } from "../auth/accounts.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { BotKnowledge } from "../gateway/bot-knowledge.js"
import { Knowledge, knowledgeFor } from "../gateway/knowledge.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SignInRequired, type DelegatedGatewayLogin } from "../gateway/login.js"
import { GatewaySettings } from "../gateway/settings.js"
import { readKnowledgeSkips, readResponsePreference, responsePreferencePrompt, writeKnowledgeSkip, writeResponsePreference } from "../response-preferences.js"
import { wakePrefix } from "../runtime/tasks.js"
import { SecretBox } from "../workspace/messages.js"
import { KNOWLEDGE_DIR, knowledgeAccess, knowledgeFiles, knowledgeFilesPrompt, knowledgeUnavailablePrompt, registerKnowledge } from "./knowledge.js"
import { botStore } from "../plugins/bots/store.js"

const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false" })
const bot = BotSchema.parse({
  id: "bot-one", name: "Support", ownerId: "owner", visibility: "organization", createdAt: "", updatedAt: "",
})
const personal = { scope: "personal", scope_id: "person", name: "Personal" }
const agent = { scope: "agent", scope_id: randomUUID(), name: "Agent" }
const team = { scope: "team", scope_id: "team", name: "Engineering" }
const fact = { memory_id: randomUUID(), value: "Bot Loop", can_edit: true, updated_at: new Date().toISOString() }
const page = (spaces: typeof personal[], memories: object[] = []) => Response.json({ spaces, memories, total: memories.length })

it("detects legacy and disabled memory without returning legacy contents", async () => {
  const legacy = new Knowledge(async () => Response.json({ memories: [{ key: "hidden" }], total: 1 }))
  assert.deepEqual(await legacy.search({}), { setup: "upgrade" })
  const disabled = new Knowledge(async () => Response.json({
    detail: "Content search requires a gateway user or an authenticated agent.",
  }, { status: 403 }))
  assert.deepEqual(await disabled.search({}), { setup: "enable" })
  const mixed = new Knowledge(async path => {
    const scope = new URL(path, "https://example.test").searchParams.get("scope")
    if (scope) return page([personal, agent], scope === "personal" ? [{ ...fact, ...personal }] : [])
    return Response.json({ spaces: [personal, agent], total: 51, memories: Array(50).fill({ ...fact, ...agent }) })
  })
  const all = await mixed.search({})
  assert.ok("spaces" in all)
  assert.equal(all.total, 1)
  assert.deepEqual(all.spaces, [personal])
  assert.deepEqual(all.memories.map(m => m.scope), ["personal"])
  await assert.rejects(() => legacy.save("test", "agent", agent.scope_id))
  await assert.rejects(() => mixed.search({ scope_id: team.scope_id }), { statusCode: 400 })
  await assert.rejects(() => mixed.save("test", undefined, team.scope_id), { statusCode: 400 })
})

it("keeps user notes separate from a bot even when a caller supplies a known fact ID", async () => {
  const user = async (path: string) => {
    if (path.includes("/fact/")) return Response.json({ ...fact, ...personal })
    return page([personal, team], path.includes("scope=team") ? [{ ...fact, ...team }] : [])
  }
  const other = { ...agent, scope_id: randomUUID() }
  const knowledge = new Knowledge(user, {
    id: agent.scope_id, name: bot.name, request: async (path, init) => {
      assert.equal(init.method, "GET")
      if (path.includes("/fact/")) return Response.json({ ...fact, ...other })
      assert.ok(path.includes("scope_id=" + agent.scope_id))
      return page([personal, agent, other], [{ ...fact, ...agent }])
    },
  })
  const data = await knowledge.search({ query: "Bot Loop" })
  assert.ok("spaces" in data)
  assert.deepEqual(data.spaces.map(s => s.name), [bot.name, team.name])
  assert.deepEqual(data.memories.map(m => m.scope), ["agent", "team"])
  await assert.rejects(() => knowledge.change(fact.memory_id, "new"))
  await assert.rejects(() => knowledge.change(fact.memory_id))
  await assert.rejects(() => knowledge.search({ scope_id: team.scope_id }), { statusCode: 400 })
  await assert.rejects(() => knowledge.save("test", "personal"))
  await assert.rejects(() => knowledge.search({ scope: "agent", scope_id: other.scope_id }))
  await assert.rejects(() => new Knowledge(async () => Response.json({ ...fact, ...agent })).change(fact.memory_id))
})

it("keeps work someone else wrote for a bot's automation to that bot's own memory", async () => {
  const user = async (path: string): Promise<Response> => { throw new Error(`the owner's sign-in was used for ${path}`) }
  const knowledge = new Knowledge(user, { id: agent.scope_id, name: bot.name, request: async () => page([agent], [{ ...fact, ...agent }]) },
    undefined, false, undefined, true)
  const data = await knowledge.search({ query: "Bot Loop" })
  assert.ok("spaces" in data)
  assert.deepEqual(data.spaces.map(s => s.scope), ["agent"])
  for (const scope of ["team", "org", "personal"] as const) {
    await assert.rejects(() => knowledge.search({ scope }), { statusCode: 403 })
    await assert.rejects(() => knowledge.save("test", scope), { statusCode: 403 })
  }
})

it("paginates unequal inherited sources as one ranked list", async () => {
  const org = { ...team, scope: "org", scope_id: "org" }
  const slices = [[agent, 2], [team, 7], [org, 1]] as const
  const request = async (path: string) => {
    const params = new URL(path, "https://example.test").searchParams
    const [space, total] = slices.find(([s]) => s.scope === params.get("scope"))!
    const start = (Number(params.get("page")) - 1) * 3
    const all = Array.from({ length: total }, (_, i) => ({ ...fact, ...space, value: space.scope + i }))
    return Response.json({ total, spaces: [space], memories: all.slice(start, start + 3) })
  }
  const knowledge = new Knowledge(request, { request, id: agent.scope_id, name: bot.name })
  const values = []
  for (let page = 1; page <= 4; page++) {
    const data = await knowledge.search({ page, page_size: 3 })
    assert.ok("memories" in data)
    assert.equal(data.total, 10)
    assert.equal(data.memories.length, page === 4 ? 1 : 3)
    values.push(...data.memories.map(m => m.value))
  }
  assert.deepEqual(values, ["agent0", "team0", "org0", "agent1", "team1", "team2", "team3", "team4", "team5", "team6"])
})

it("backfills once, preserves the agent through renames, and updates only the dedicated identity", async () => {
  const store = new MemoryStore()
  const settings = new GatewaySettings(config, store)
  settings.current = async () => ({ url: "https://gateway.example.test", method: "service-account", token: randomUUID() })
  let issued = ""
  let registrations = 0
  let registered: object[] = []
  let identity = ""
  let deleted = false
  let denied = false
  settings.request = async (connection, path, init) => {
    const body = init.body && JSON.parse(String(init.body))
    if (path === "/memory/settings") return Response.json({ enabled: true })
    if (path === "/v1/agents" && !body) return Response.json(registered)
    if (path === "/v1/agents") {
      registrations++
      registered = [{ agent_id: agent.scope_id, agent_name: body.agent_name }]
    }
    if (path === "/key/generate") {
      assert.equal(body.user_id, identity)
      assert.deepEqual(body.allowed_routes, ["/v1/memory", "/v1/memory/*"])
      if (!issued) {
        issued = body.key
        throw new Error("Interrupted")
      }
      assert.equal(body.key, issued)
      return Response.json({ key: issued })
    }
    if (path === "/user/update") {
      if (!identity) identity = body.user_id
      assert.equal(body.user_id, identity)
      assert.deepEqual(body.object_permission.agents, deleted ? [] : [agent.scope_id])
      return Response.json({})
    }
    if (path.includes("/v1/memory?")) return Response.json({}, { status: 401 })
    if (path === "/v1/memory") {
      assert.equal(connection.token, issued)
      return page([agent])
    }
    if (init.method === "DELETE") { deleted = true; return Response.json({}) }
    return Response.json({ agent_id: agent.scope_id, agent_name: body.agent_name })
  }
  const box = new SecretBox(randomUUID())
  const registry = new BotKnowledge(store, settings, box)
  await botStore(store).upsertBot(bot)
  await assert.rejects(registry.sync())
  await Promise.all([registry.sync(), registry.forBot(bot.id)])
  await botStore(store).upsertBot({ ...bot, name: "Renamed" })
  await registry.sync()
  const grant = await registry.forBot(bot.id)
  assert.equal(grant.id, agent.scope_id)
  await grant.request("/v1/memory", {})
  assert.equal(registrations, 1)
  assert.ok(!(await store.listGatewayGrants("bot-memory:"))[0].encrypted.includes(issued))
  await botStore(store).deleteBot(bot.id)
  await registry.sync()
  assert.ok(deleted)
  await assert.rejects(() => registry.forBot(bot.id))
})

it("uses the deployment connection for native LiteLLM sign-in", async () => {
  const url = "https://gateway.example.test"
  const settings = new GatewaySettings({ ...config, authMode: "litellm", litellmApiUrl: url, litellmApiKey: randomUUID() }, new MemoryStore())
  assert.equal((await settings.botConnection())?.url, url)
})

it("provisions bot memory with the deployment credential when the saved connection stores no service token", async () => {
  const url = "https://gateway.example.test"
  const deployment = randomUUID()
  const store = new MemoryStore()
  const settings = new GatewaySettings({ ...config, authMode: "accounts", litellmApiUrl: url, litellmApiKey: deployment }, store)
  // People sign in to this gateway themselves, so the saved connection holds no token.
  settings.current = async () => ({ url, method: "token-exchange" })
  let reader = ""
  settings.request = async (connection, path, init) => {
    assert.equal(connection.url, url)
    const body = init.body && JSON.parse(String(init.body))
    if (path === "/v1/memory") {
      assert.equal(connection.token, reader)
      return page([agent])
    }
    assert.equal(connection.token, deployment)
    if (path === "/memory/settings") return Response.json({ enabled: true })
    if (path === "/v1/agents" && !body) return Response.json([])
    if (path === "/user/update") return Response.json({})
    if (path === "/key/generate") {
      reader = body.key
      return Response.json({ key: reader })
    }
    return Response.json({ agent_id: agent.scope_id, agent_name: body.agent_name })
  }
  const registry = new BotKnowledge(store, settings, new SecretBox(randomUUID()))
  await botStore(store).upsertBot(bot)
  const grant = await registry.forBot(bot.id)
  assert.equal(grant.id, agent.scope_id)
  await grant.request("/v1/memory", {})
  // The deployment credential never follows the connection to another gateway.
  settings.current = async () => ({ url: "https://other.example.test", method: "token-exchange" })
  await assert.rejects(() => registry.forBot(bot.id), { statusCode: 503 })
})

it("keeps one bot's saved facts out of another bot's reach on the shared reader credential", async () => {
  const other = { ...agent, scope_id: randomUUID(), name: "Other" }
  const rows = [
    { ...fact, ...agent, value: "First bot's fact" },
    { ...fact, ...other, memory_id: randomUUID(), value: "Second bot's fact" },
  ]
  const theirs = rows[1].memory_id
  let leak = false
  // The reader credential can reach every registered agent, as it does on the gateway.
  const reader = async (path: string, init: RequestInit) => {
    const target = new URL(path, "https://example.test")
    const method = init.method ?? "GET"
    if (target.pathname.includes("/fact/")) {
      const row = rows.find(r => target.pathname.endsWith(r.memory_id))
      if (!row) return new Response("", { status: 404 })
      if (method === "PUT") row.value = JSON.parse(String(init.body)).content
      if (method === "DELETE") rows.splice(rows.indexOf(row), 1)
      return Response.json(row)
    }
    if (method === "POST") {
      const body = JSON.parse(String(init.body))
      const row = { ...fact, ...[agent, other].find(s => s.scope_id === body.scope_id)!, memory_id: randomUUID(), value: body.content }
      rows.push(row)
      return Response.json(row)
    }
    const memories = rows.filter(r => leak || r.scope_id === target.searchParams.get("scope_id"))
    return Response.json({ spaces: [agent, other], memories, total: memories.length })
  }
  const user = async () => page([])
  const first = new Knowledge(user, { id: agent.scope_id, name: "First", request: reader })
  const second = new Knowledge(user, { id: other.scope_id, name: "Second", request: reader })
  const values = async (knowledge: Knowledge) => {
    const data = await knowledge.search({})
    assert.ok("memories" in data)
    return data.memories.map(m => m.value)
  }
  assert.deepEqual(await values(first), ["First bot's fact"])
  assert.deepEqual(await values(second), ["Second bot's fact"])
  await assert.rejects(() => first.search({ scope: "agent", scope_id: other.scope_id }), { statusCode: 403 })
  await assert.rejects(() => first.save("Planted", "agent", other.scope_id), { statusCode: 403 })
  await assert.rejects(() => first.change(theirs, "Rewritten"), { statusCode: 403 })
  await assert.rejects(() => first.change(theirs, "Moved", "agent", agent.scope_id), { statusCode: 403 })
  await assert.rejects(() => first.change(theirs), { statusCode: 403 })
  await first.save("Learned by the first bot")
  assert.deepEqual(await values(first), ["First bot's fact", "Learned by the first bot"])
  assert.deepEqual(await values(second), ["Second bot's fact"])
  // A gateway that answers with another agent's rows is refused, not passed through.
  leak = true
  await assert.rejects(() => first.search({}), { statusCode: 403 })
  await assert.rejects(() => second.search({ scope: "agent" }), { statusCode: 403 })
})

it("withholds the knowledge connector from delegated bot task runs", async () => {
  const store = new MemoryStore()
  const login = {
    account: async (id: string) => ({ user: { id, teamId: null }, revision: "one" }),
    connectorRequest: async () => page([personal, team]),
  } as unknown as DelegatedGatewayLogin
  const gateway = new LiteLLMGateway(config, login)
  gateway.botKnowledge = { forBot: async () => ({
    id: agent.scope_id, request: async () => page([agent]),
  }) } as unknown as BotKnowledge
  await botStore(store).upsertBot(bot)
  const session = await store.createSession(SessionSchema.parse({
    id: "session-delegated", title: "", userId: "owner", botId: bot.id, taskKey: "task", sandboxId: "box",
    harnessId: "claude-code", blueprintId: "example", modelId: "example", createdAt: "", updatedAt: "", lastActiveAt: "",
  }))
  // A delegated bot task records its creator for owner-checked grants only;
  // the same run with a human source would receive the connector below.
  const run = await store.createRun(RunSchema.parse({
    id: "run-delegated", initiatorUserId: "owner", initiatorSource: "delegation", sessionId: session.id, sandboxId: "box",
    writerEpoch: 0, prompt: "", operationKey: "task", status: "running", startedAt: "", harnessId: "claude-code", modelId: "example",
  }))
  assert.equal(await knowledgeAccess(config, store, gateway, session, run), undefined)
  const human = await store.createRun(RunSchema.parse({
    id: "run-human", initiatorUserId: "owner", initiatorSource: "web", sessionId: session.id, sandboxId: "box",
    writerEpoch: 0, prompt: "", operationKey: "task-2", status: "running", startedAt: "", harnessId: "claude-code", modelId: "example",
  }))
  const attached = await knowledgeAccess(config, store, gateway, session, human)
  assert.ok(attached && "token" in attached)
  // A stalled gateway read starts the turn without the connector at the turn budget.
  gateway.botKnowledge = { forBot: async () => ({
    id: agent.scope_id, request: () => new Promise<Response>(() => {}),
  }) } as unknown as BotKnowledge
  const stalledAt = performance.now()
  assert.deepEqual(await knowledgeAccess(config, store, gateway, session, human, undefined, 50), { unavailable: "budget_exceeded" })
  assert.ok(performance.now() - stalledAt < 2_000)
})

it("reads the owner's team memory in a bot's automation only while the work is the owner's own", async t => {
  const app = Fastify()
  t.after(() => app.close())
  const store = new MemoryStore()
  const asked: string[] = []
  const gateway = new LiteLLMGateway(config, {
    account: async (id: string) => ({ user: { id, teamId: null }, revision: "one" }),
    connectorRequest: async (_id: string, path: string) => { asked.push(path); return page([team]) },
  } as unknown as DelegatedGatewayLogin)
  gateway.botKnowledge = { forBot: async () => ({ id: agent.scope_id, request: async () => page([agent]) }) } as unknown as BotKnowledge
  registerKnowledge(app, config, gateway, store)
  const owned = await botStore(store).upsertBot({ ...bot, ownerId: "owner" })
  const now = new Date().toISOString()
  await store.createUser({ id: "owner", email: "owner@example.test", name: "Owner", role: "member", teamId: null, passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null })
  const automation = AutomationSchema.parse({ id: "auto", name: "Nightly", ownerId: "owner", botId: owned.id, triggerType: "cron", prompt: "work", createdAt: now, updatedAt: now })
  await store.upsertAutomation(automation)
  const session = await store.createSession(SessionSchema.parse({
    id: "session", title: "", userId: "owner", botId: owned.id, automationId: automation.id, taskKey: "task", sandboxId: "box",
    harnessId: "claude-code", blueprintId: "example", modelId: "example", createdAt: "", updatedAt: "", lastActiveAt: "",
  }))
  const run = await store.createRun(RunSchema.parse({
    id: "run", initiatorUserId: "owner", initiatorSource: "automation", sessionId: session.id, sandboxId: "box",
    writerEpoch: 0, prompt: "", operationKey: "task", status: "running", startedAt: "", harnessId: "claude-code", modelId: "example",
  }))
  const access = await knowledgeAccess(config, store, gateway, session, run)
  assert.ok(access && "token" in access)
  const { seq } = await store.appendEvent(session.id, run.id, "user_message", { text: "work" })
  const search = async () => {
    asked.length = 0
    const { result } = (await app.inject({
      method: "POST", url: new URL(access.url).pathname, headers: { authorization: "Bearer " + access.token, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_knowledge", arguments: { scope: "team" } } },
    })).json()
    return [result.isError === true, asked.length]
  }
  assert.deepEqual(await search(), [false, 1])
  const start = t.mock.method(store, "turnStart", async () => ({ seq, mentions: undefined, othersWork: true }))
  assert.deepEqual(await search(), [true, 0])
  // Nor do the files written for a message its owner types into that run.
  await knowledgeFiles(store, gateway, session, "owner")
  assert.equal(asked.length, 0)
  start.mock.restore()
  await knowledgeFiles(store, gateway, session, "owner")
  assert.ok(asked.length > 0)
})

it("names why a turn starts without memory instead of looking unconfigured", async t => {
  const store = new MemoryStore()
  let memory = () => page([personal, team])
  const login = {
    account: async (id: string) => ({ user: { id, teamId: null }, revision: "one" }),
    connectorRequest: async () => memory(),
  } as unknown as DelegatedGatewayLogin
  const gateway = new LiteLLMGateway(config, login)
  await botStore(store).upsertBot(bot)
  const session = await store.createSession(SessionSchema.parse({
    id: "session-reason", title: "", userId: "owner", botId: bot.id, isBotChat: true, sandboxId: "box",
    harnessId: "claude-code", blueprintId: "example", modelId: "example", createdAt: "", updatedAt: "", lastActiveAt: "",
  }))
  const run = await store.createRun(RunSchema.parse({
    id: "run-reason", initiatorUserId: "owner", initiatorSource: "web", sessionId: session.id, sandboxId: "box",
    writerEpoch: 0, prompt: "", operationKey: "turn", status: "running", startedAt: "", harnessId: "claude-code", modelId: "example",
  }))
  const recorded: Record<string, unknown> = {}
  t.mock.method(trace, "getActiveSpan", () => ({ setAttribute(key: string, value: unknown) { recorded[key] = value } }))
  const outcome = async () => {
    delete recorded["moyai.knowledge.outcome"]
    const result = await knowledgeAccess(config, store, gateway, session, run)
    assert.equal(recorded["moyai.knowledge.outcome"], result && "unavailable" in result ? result.unavailable : undefined)
    return result
  }
  // The bot was never registered with the gateway: the silent case this guards against.
  const secret = randomUUID()
  gateway.botKnowledge = { forBot: async () => { throw new AccountError("Not ready " + secret, 503) } } as unknown as BotKnowledge
  assert.deepEqual(await outcome(), { unavailable: "not_provisioned" })
  assert.ok(!JSON.stringify(recorded).includes(secret))
  gateway.botKnowledge = undefined
  assert.deepEqual(await outcome(), { unavailable: "denied" })
  const space = (request: () => Promise<Response>) => {
    gateway.botKnowledge = { forBot: async () => ({ id: agent.scope_id, request }) } as unknown as BotKnowledge
  }
  space(async () => new Response("", { status: 500 }))
  assert.deepEqual(await outcome(), { unavailable: "unreachable" })
  space(async () => { throw new SignInRequired() })
  assert.deepEqual(await outcome(), { unavailable: "sign_in_required" })
  space(async () => page([agent]))
  assert.ok("token" in (await outcome() ?? {}))
  // A gateway with no memory to set up is not a failure, and neither is a turn that is not offered memory.
  space(async () => new Response("", { status: 404 }))
  assert.equal(await outcome(), undefined)
  const personalSession = await store.createSession(SessionSchema.parse({ ...session, id: "session-personal", botId: null, isBotChat: false }))
  const personalRun = await store.createRun(RunSchema.parse({ ...run, id: "run-personal", sessionId: personalSession.id }))
  assert.ok("token" in (await knowledgeAccess(config, store, gateway, personalSession, personalRun) ?? {}))
  memory = () => page([team])
  assert.deepEqual(await knowledgeAccess(config, store, gateway, personalSession, personalRun), { unavailable: "space_missing" })
  assert.equal(recorded["moyai.knowledge.outcome"], "space_missing")
  assert.match(knowledgeUnavailablePrompt, /Never say a fact was saved/)
  // The memory files load separately, so the notice must not talk the agent out of reading them.
  assert.doesNotMatch(knowledgeUnavailablePrompt, /recall|unavailable/i)
})

it("binds the four MCP tools to the current bot, principal and active turn", async t => {
  const app = Fastify()
  t.after(() => app.close())
  const store = new MemoryStore()
  const login = {
    account: async (id: string) => ({ user: { id, teamId: null }, revision: "one" }),
    connectorRequest: async () => page([personal, team]),
  } as unknown as DelegatedGatewayLogin
  const gateway = new LiteLLMGateway(config, login)
  let saved
  let outage: number | undefined
  gateway.botKnowledge = { forBot: async () => ({
    id: agent.scope_id, request: async (_path: string, init: RequestInit) => {
      if (outage) return new Response("", { status: outage })
      if (init.method === "POST") {
        saved = JSON.parse(String(init.body))
        return Response.json(fact)
      }
      return page([agent])
    },
  }) } as unknown as BotKnowledge
  registerKnowledge(app, config, gateway, store)
  await botStore(store).upsertBot(bot)
  const session = await store.createSession(SessionSchema.parse({
    id: "session", title: "", userId: "peer", botId: bot.id, isBotChat: true, sandboxId: "box",
    harnessId: "claude-code", blueprintId: "example", modelId: "example", createdAt: "", updatedAt: "", lastActiveAt: "",
  }))
  const run = await store.createRun(RunSchema.parse({
    id: "run", initiatorUserId: "peer", initiatorSource: "web", sessionId: session.id, sandboxId: "box",
    writerEpoch: 0, prompt: "", operationKey: "test", status: "running", startedAt: "", harnessId: "claude-code", modelId: "example",
  }))
  const access = await knowledgeAccess(config, store, gateway, session, run)
  assert.ok(access && "token" in access)
  const call = (method: string, params = {}, token = access.token) => app.inject({
    method: "POST", url: new URL(access.url).pathname,
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    payload: { jsonrpc: "2.0", id: 1, method, params },
  })
  assert.equal((await call("tools/list", {}, "invalid")).statusCode, 401)
  const listed = (await call("tools/list")).json().result.tools
  assert.deepEqual(listed.map((t: { name: string }) => t.name).sort(),
    ["delete_knowledge", "save_knowledge", "search_knowledge", "update_knowledge"])
  const save = { name: "save_knowledge", arguments: { content: fact.value } }
  assert.equal((await call("tools/call", save)).statusCode, 200)
  assert.deepEqual(saved, { content: fact.value, scope: "agent", scope_id: agent.scope_id })
  // A failed call names its cause, so an outage is not mistaken for a tool bug.
  for (const [status, errorClass] of [
    [502, "knowledge.unavailable"], [403, "knowledge.access_denied"],
    [400, "knowledge.invalid_arguments"], [422, "knowledge.invalid_arguments"],
  ] as const) {
    outage = status
    const recorded: Record<string, unknown> = {}
    const span = t.mock.method(trace, "getActiveSpan", () => ({
      setAttribute(key: string, value: unknown) { recorded[key] = value },
      setAttributes(values: Record<string, unknown>) { Object.assign(recorded, values) },
    }))
    const failed = (await call("tools/call", { name: "search_knowledge", arguments: {} })).json().result
    span.mock.restore()
    assert.equal(failed.isError, true)
    assert.ok(failed.content[0].text.startsWith(`Moyai tool error: ${errorClass}\n`), failed.content[0].text)
    // The span keeps what the shared message hides: which status the gateway answered with.
    assert.deepEqual(recorded, {
      "moyai.knowledge.upstream_status": status, "moyai.knowledge.error_class": errorClass, "moyai.knowledge.error_name": "Error",
    })
  }
  // A refusal Moyai handles is not a failure, so it leaves no status behind.
  outage = 404
  const handled: Record<string, unknown> = {}
  const quiet = t.mock.method(trace, "getActiveSpan", () => ({
    setAttribute(key: string, value: unknown) { handled[key] = value },
    setAttributes(values: Record<string, unknown>) { Object.assign(handled, values) },
  }))
  const upgrade = (await call("tools/call", { name: "search_knowledge", arguments: {} })).json().result
  quiet.mock.restore()
  assert.notEqual(upgrade.isError, true)
  assert.deepEqual(handled, {})
  outage = undefined
  const rejected = (await call("tools/call", { name: "search_knowledge", arguments: { scope_id: "anything" } })).json().result
  assert.ok(rejected.content[0].text.startsWith("Moyai tool error: knowledge.invalid_arguments\n"), rejected.content[0].text)
  // Every mid-turn refusal is the same empty 403 to the agent, so the span says which one it was.
  const refused = async (method: string, params = {}) => {
    const recorded: Record<string, unknown> = {}
    const span = t.mock.method(trace, "getActiveSpan", () => ({
      setAttribute(key: string, value: unknown) { recorded[key] = value },
      setAttributes(values: Record<string, unknown>) { Object.assign(recorded, values) },
    }))
    const response = await call(method, params)
    span.mock.restore()
    assert.equal(response.statusCode, 403)
    assert.equal(response.body, "")
    return recorded
  }
  await botStore(store).upsertBot({ ...bot, visibility: "private" })
  assert.deepEqual(await refused("tools/call", save), { "moyai.knowledge.outcome": "not_offered" })
  await botStore(store).upsertBot(bot)
  const account = login.account
  login.account = async () => { throw new SignInRequired() }
  assert.deepEqual(await refused("tools/call", save), { "moyai.knowledge.outcome": "sign_in_required" })
  login.account = async () => { throw new Error("socket hang up") }
  assert.deepEqual(await refused("tools/call", save), { "moyai.knowledge.outcome": "unreachable" })
  login.account = account
  assert.equal((await call("tools/list")).statusCode, 200)
  await store.updateSession(session.id, { botId: null })
  assert.deepEqual(await refused("tools/list"), { "moyai.knowledge.outcome": "bot_changed" })
  await store.updateSession(session.id, { botId: bot.id, writerEpoch: 1 })
  assert.deepEqual(await refused("tools/list"), { "moyai.knowledge.outcome": "grant_inactive" })
})

it("saves to the person's team by default and personal when the gateway lists no such team", async () => {
  const saved: { scope: string }[] = []
  const gateway = (spaces: typeof personal[]) => async (_path: string, init: RequestInit) => {
    if (init.method === "POST") {
      saved.push(JSON.parse(String(init.body)))
      return Response.json(fact)
    }
    return page(spaces)
  }
  await new Knowledge(gateway([personal, team]), undefined, team.scope_id).save("Run the bot loop on PRs")
  await new Knowledge(gateway([personal]), undefined, team.scope_id).save("Run the bot loop on PRs")
  await new Knowledge(gateway([personal, team])).save("Run the bot loop on PRs")
  await new Knowledge(gateway([personal, team]), undefined, team.scope_id).save("Mine", "personal")
  assert.deepEqual(saved[0], { content: "Run the bot loop on PRs", scope: "team", scope_id: team.scope_id })
  assert.deepEqual(saved.map(s => s.scope), ["team", "personal", "personal", "personal"])
})

it("writes the sender's readable memories as files that rotate with every turn", async t => {
  const exporter = new InMemorySpanExporter()
  const tracer = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  t.after(() => tracer.shutdown())
  const span = tracer.getTracer("test").startSpan("knowledge_files")
  t.mock.method(trace, "getActiveSpan", () => span)
  const store = new MemoryStore()
  const org = { ...team, scope: "org", scope_id: "org" }
  const readable: Record<string, object[]> = {
    owner: [
      { ...fact, ...team, value: "Run the bot loop (concernloop-mini) on every PR." },
      { ...fact, ...org, value: "Ship on\nFridays only." },
      { ...fact, ...personal, value: "Owner prefers short replies." },
    ],
    peer: [{ ...fact, ...personal, value: "Peer's private note." }, { ...fact, ...team, value: "Peer team fact." }],
  }
  const login = {
    account: async (id: string) => ({ user: { id, teamId: team.scope_id }, revision: "one" }),
    connectorRequest: async (id: string, path: string) => {
      const memories = readable[id] ?? []
      const number = Number(new URL(path, "https://example.test").searchParams.get("page"))
      return Response.json({ spaces: [personal, team, org], memories: number === 1 ? memories : [], total: memories.length })
    },
  } as unknown as DelegatedGatewayLogin
  const gateway = new LiteLLMGateway(config, login)
  const session = SessionSchema.parse({
    id: "session", title: "", userId: "owner", sandboxId: "box",
    harnessId: "claude-code", blueprintId: "example", modelId: "example", createdAt: "", updatedAt: "", lastActiveAt: "",
  })
  const owner = await knowledgeFiles(store, gateway, session, "owner")
  assert.deepEqual(Object.keys(owner.files).sort(), ["agent", "org", "personal", "team"].map(s => `${KNOWLEDGE_DIR}/${s}.md`))
  assert.match(owner.files[`${KNOWLEDGE_DIR}/team.md`], /^- Run the bot loop \(concernloop-mini\) on every PR\. \(memory_id /)
  assert.match(owner.files[`${KNOWLEDGE_DIR}/org.md`], /^- Ship on Fridays only\./)
  assert.match(owner.files[`${KNOWLEDGE_DIR}/personal.md`], /Owner prefers short replies/)
  assert.equal(owner.count, 3)
  assert.match(knowledgeFilesPrompt(owner) ?? "", /\.moyai\/memories\/ at the Moyai workspace root/)

  // A teammate's turn in the owner's thread replaces the files with what that teammate
  // can read, minus their personal notes, which would otherwise land in the owner's sandbox.
  const peer = await knowledgeFiles(store, gateway, session, "peer")
  assert.equal(peer.files[`${KNOWLEDGE_DIR}/personal.md`], "")
  assert.match(peer.files[`${KNOWLEDGE_DIR}/team.md`], /Peer team fact/)
  assert.doesNotMatch(Object.values(peer.files).join(""), /bot loop|Owner prefers/)

  // No sender, or a gateway failure, still blanks every file.
  const none = await knowledgeFiles(store, gateway, session, null)
  assert.ok(Object.values(none.files).every(text => text === ""))
  assert.equal(knowledgeFilesPrompt(none), undefined)
  login.connectorRequest = async () => { throw new Error("down") }
  assert.ok(Object.values((await knowledgeFiles(store, gateway, session, "owner")).files).every(text => text === ""))

  // A stalled gateway read gives up at the turn budget instead of holding admission,
  // and says so on the span around it. Reads that answer leave the span unmarked.
  login.connectorRequest = () => new Promise<Response>(() => {})
  const stalledAt = performance.now()
  const stalled = await knowledgeFiles(store, gateway, session, "owner", undefined, 50)
  assert.ok(performance.now() - stalledAt < 2_000)
  assert.deepEqual(Object.keys(stalled.files).sort(), ["agent", "org", "personal", "team"].map(s => `${KNOWLEDGE_DIR}/${s}.md`))
  assert.ok(Object.values(stalled.files).every(text => text === ""))
  assert.deepEqual(exporter.getFinishedSpans().map(s => s.attributes), [])
  span.end()
  assert.deepEqual(exporter.getFinishedSpans()[0]?.attributes, { "moyai.knowledge.outcome": "budget_exceeded" })

  // A page that lands after the budget does not fetch the pages behind it.
  const pages: number[] = []
  login.connectorRequest = async (_id: string, path: string) => {
    pages.push(Number(new URL(path, "https://example.test").searchParams.get("page")))
    await sleep(100)
    return Response.json({ spaces: [team], memories: [{ ...fact, ...team }], total: 500 })
  }
  assert.ok(Object.values((await knowledgeFiles(store, gateway, session, "owner", undefined, 50)).files).every(text => text === ""))
  await sleep(300)
  assert.deepEqual(pages, [1])
})

it("keeps team knowledge out of the turns of a person who turned it off", async t => {
  const app = Fastify()
  t.after(() => app.close())
  const store = new MemoryStore()
  const org = { ...team, scope: "org", scope_id: "org" }
  const skippable = "33333333-3333-4333-8333-333333333333"
  const facts = [
    { ...fact, ...team, memory_id: skippable, value: "Team fact." }, { ...fact, ...org, value: "Org fact." }, { ...fact, ...personal, value: "Own fact." },
  ]
  const saved: { scope: string }[] = []
  const login = {
    account: async (id: string) => ({ user: { id, teamId: team.scope_id }, revision: "one" }),
    connectorRequest: async (_id: string, path: string, init: RequestInit) => {
      if (init.method === "POST") {
        saved.push(JSON.parse(String(init.body)))
        return Response.json(fact)
      }
      const scope = new URL(path, "https://example.test").searchParams.get("scope")
      return page([personal, team, org], facts.filter(m => !scope || m.scope === scope))
    },
  } as unknown as DelegatedGatewayLogin
  const gateway = new LiteLLMGateway(config, login)
  gateway.botKnowledge = { forBot: async () => ({
    id: agent.scope_id, request: async () => page([agent], [{ ...fact, ...agent, value: "Bot fact." }]),
  }) } as unknown as BotKnowledge
  await botStore(store).upsertBot(bot)
  registerKnowledge(app, config, gateway, store)
  const session = await store.createSession(SessionSchema.parse({
    id: "session", title: "", userId: "owner", teamId: team.scope_id, sandboxId: "box",
    harnessId: "claude-code", blueprintId: "example", modelId: "example", createdAt: "", updatedAt: "", lastActiveAt: "",
  }))
  const run = await store.createRun(RunSchema.parse({
    id: "run", initiatorUserId: "owner", initiatorSource: "web", sessionId: session.id, sandboxId: "box",
    writerEpoch: 0, prompt: "", operationKey: "test", status: "running", startedAt: "", harnessId: "claude-code", modelId: "example",
  }))
  const access = await knowledgeAccess(config, store, gateway, session, run)
  assert.ok(access && "token" in access)
  const tool = async (name: string, args: object) => JSON.parse((await app.inject({
    method: "POST", url: new URL(access.url).pathname,
    headers: { authorization: "Bearer " + access.token, accept: "application/json, text/event-stream" },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  })).json().result.content[0].text)
  const scopes = async (args = {}) => (await tool("search_knowledge", args)).memories.map((m: { scope: string }) => m.scope).sort()
  const files = async (sender: string, target = session) => Object.values((await knowledgeFiles(store, gateway, target, sender)).files).join("")

  assert.deepEqual(await scopes(), ["org", "personal", "team"])
  assert.match(await files("owner"), /Team fact/)

  await writeKnowledgeSkip(store, "owner", { team: true })
  assert.deepEqual(await scopes(), ["org", "personal"])
  assert.deepEqual(await scopes({ scope: "team" }), ["team"])
  const own = await files("owner")
  assert.match(own, /Own fact/)
  assert.match(own, /Org fact/)
  assert.doesNotMatch(own, /Team fact/)
  const withBot = await files("owner", { ...session, botId: bot.id })
  assert.match(withBot, /Bot fact/)
  assert.doesNotMatch(withBot, /Team fact/)
  assert.match(await files("peer"), /Team fact/)

  // One entry off: even a team search leaves it out.
  await writeKnowledgeSkip(store, "owner", { entry: skippable, skip: true })
  assert.deepEqual(await scopes({ scope: "team" }), [])
  await writeKnowledgeSkip(store, "owner", { entry: skippable, skip: false })

  await tool("save_knowledge", { content: "Default" })
  await tool("save_knowledge", { content: "Asked", scope: "team", scope_id: team.scope_id })
  assert.deepEqual(saved.map(s => s.scope), ["personal", "team"])

  await writeKnowledgeSkip(store, "owner", { team: false })
  assert.match(await files("owner"), /Team fact/)
})

it("keeps single skipped entries out of a person's turns, however many come first", async () => {
  const store = new MemoryStore()
  const org = { ...team, scope: "org", scope_id: "org" }
  const uuid = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`
  // The first 60 entries fill a whole page of the memory files and more than a tool search returns.
  const facts = Array.from({ length: 72 }, (_, n) => ({ ...fact, ...(n % 2 ? team : org), memory_id: uuid(n), value: `Fact ${n}.` }))
  const login = {
    account: async (id: string) => ({ user: { id, teamId: team.scope_id }, revision: "one" }),
    connectorRequest: async (_id: string, path: string) => {
      const params = new URL(path, "https://example.test").searchParams
      const [number, size, scope] = [Number(params.get("page")), Number(params.get("page_size")), params.get("scope")]
      const all = facts.filter(m => !scope || m.scope === scope)
      return Response.json({ spaces: [personal, team, org], memories: all.slice((number - 1) * size, number * size), total: all.length })
    },
  } as unknown as DelegatedGatewayLogin
  const gateway = new LiteLLMGateway(config, login)
  const session = SessionSchema.parse({
    id: "session", title: "", userId: "owner", sandboxId: "box",
    harnessId: "claude-code", blueprintId: "example", modelId: "example", createdAt: "", updatedAt: "", lastActiveAt: "",
  })
  for (const m of facts.slice(0, 60)) await writeKnowledgeSkip(store, "owner", { entry: m.memory_id, skip: true })

  const own = await knowledgeFiles(store, gateway, session, "owner")
  assert.equal(own.count, 12)
  assert.equal(own.omitted, 0)
  assert.doesNotMatch(Object.values(own.files).join(""), /Fact [0-5]?\d\./)
  assert.equal((await knowledgeFiles(store, gateway, session, "peer")).count, 72)

  const recall = async (filters = {}) => {
    const knowledge = await knowledgeFor(store, gateway, "owner", undefined, undefined, false, await readKnowledgeSkips(store, "owner"))
    const result = await knowledge.recall(filters, 10)
    assert.ok("memories" in result)
    return { total: result.total, values: result.memories.map(m => m.value) }
  }
  assert.deepEqual(await recall(), { total: 12, values: facts.slice(60, 70).map(m => m.value) })
  assert.deepEqual((await recall({ scope: "team" })).values, facts.slice(60).filter(m => m.scope === "team").map(m => m.value))

  // Turning a whole team off and on again keeps the single choices.
  await writeKnowledgeSkip(store, "owner", { team: true })
  assert.deepEqual((await recall()).values, facts.slice(60).filter(m => m.scope === "org").map(m => m.value))
  await writeKnowledgeSkip(store, "owner", { team: false })
  await writeKnowledgeSkip(store, "owner", { entry: uuid(0), skip: false })
  assert.equal((await knowledgeFiles(store, gateway, session, "owner")).count, 13)
})

it("blanks memory files when a later page fails and caps them below the turn body limit", async () => {
  const store = new MemoryStore()
  let pages: (n: number) => Response | Promise<Response>
  const login = {
    account: async (id: string) => ({ user: { id, teamId: team.scope_id }, revision: "one" }),
    connectorRequest: async (_id: string, path: string) => pages(Number(new URL(path, "https://example.test").searchParams.get("page"))),
  } as unknown as DelegatedGatewayLogin
  const gateway = new LiteLLMGateway(config, login)
  const session = SessionSchema.parse({
    id: "session", title: "", userId: "owner", sandboxId: "box",
    harnessId: "claude-code", blueprintId: "example", modelId: "example", createdAt: "", updatedAt: "", lastActiveAt: "",
  })
  const facts = (n: number, value: string) => Array.from({ length: n }, () => ({ ...fact, ...team, value }))

  pages = n => {
    if (n === 2) throw new Error("timeout")
    return Response.json({ spaces: [personal, team], memories: facts(50, "First page fact."), total: 100 })
  }
  const failed = await knowledgeFiles(store, gateway, session, "owner")
  assert.ok(Object.values(failed.files).every(text => text === ""))
  assert.equal(failed.count, 0)

  pages = n => Response.json({ spaces: [personal, team], memories: n <= 20 ? facts(50, '"\\'.repeat(500)) : [], total: 1000 })
  const big = await knowledgeFiles(store, gateway, session, "owner")
  // Quotes and backslashes double once the files are JSON-encoded into the /turns body.
  const bytes = Object.values(big.files).reduce((sum, text) => sum + Buffer.byteLength(JSON.stringify(text)) - 2, 0)
  assert.ok(bytes <= 256 * 1024, `${bytes} bytes`)
  assert.ok(big.count > 0)
  assert.equal(big.count + big.omitted, 1000)
  assert.match(knowledgeFilesPrompt(big) ?? "", new RegExp(`${big.omitted} facts did not fit\\.$`))
})

it("moves a fact to another space by saving a copy there and removing the original", async () => {
  const copy = randomUUID()
  let calls: [string, string, unknown][] = []
  let failDelete = false
  let failCleanup = false
  let deleted = false
  let denied = false
  const knowledge = new Knowledge(async (path, init) => {
    const method = init.method ?? "GET"
    calls.push([method, path, init.body ? JSON.parse(String(init.body)) : undefined])
    if (method === "POST") return Response.json({ memory_id: copy })
    if (method === "DELETE") return (path.endsWith(copy) ? failCleanup : failDelete) ? Response.json({}, { status: 500 }) : Response.json({})
    if (path.endsWith(copy)) return Response.json({ ...fact, ...team, memory_id: copy })
    // The original is gone once a delete went through, even when its response was lost.
    if (denied && calls.some(([m]) => m === "DELETE")) return Response.json({}, { status: 403 })
    if (deleted && calls.some(([m, p]) => m === "DELETE" && p.endsWith(fact.memory_id))) return Response.json({}, { status: 404 })
    return Response.json({ ...fact, ...personal })
  })
  const written = () => calls.filter(([method]) => method !== "GET")
  assert.deepEqual(await knowledge.change(fact.memory_id, "new", "team", team.scope_id), { ok: true, memory_id: copy })
  assert.deepEqual(written(), [
    ["POST", "/v1/memory", { content: "new", scope: "team", scope_id: team.scope_id }],
    ["DELETE", "/v1/memory/fact/" + fact.memory_id, undefined],
  ])
  // Naming the space it is already in is a plain edit.
  calls = []
  assert.deepEqual(await knowledge.change(fact.memory_id, "new", "personal", personal.scope_id), { ok: true })
  assert.deepEqual(written(), [["PUT", "/v1/memory/fact/" + fact.memory_id, { content: "new" }]])
  // When the original cannot be removed, the copy goes too so the fact is never in both spaces.
  calls = []
  failDelete = true
  await assert.rejects(() => knowledge.change(fact.memory_id, "new", "team", team.scope_id), { statusCode: 502 })
  assert.deepEqual(written().map(([method, path]) => [method, path]), [
    ["POST", "/v1/memory"], ["DELETE", "/v1/memory/fact/" + fact.memory_id], ["DELETE", "/v1/memory/fact/" + copy],
  ])
  // When the copy cannot be removed either, the caller learns the fact is in both spaces.
  calls = []
  failCleanup = true
  await assert.rejects(() => knowledge.change(fact.memory_id, "new", "team", team.scope_id), { statusCode: 502, message: /both spaces/ })
  // A delete that went through behind a failed response is a finished move, so the copy stays.
  calls = []
  failCleanup = false
  deleted = true
  assert.deepEqual(await knowledge.change(fact.memory_id, "new", "team", team.scope_id), { ok: true, memory_id: copy })
  assert.deepEqual(written().map(([method, path]) => [method, path]), [["POST", "/v1/memory"], ["DELETE", "/v1/memory/fact/" + fact.memory_id]])
  // A denied read does not prove the original is gone, so the move is not reported as done.
  calls = []
  denied = true
  await assert.rejects(() => knowledge.change(fact.memory_id, "new", "team", team.scope_id), { statusCode: 502, message: /both spaces/ })
  assert.deepEqual(written().map(([method, path]) => [method, path]), [["POST", "/v1/memory"], ["DELETE", "/v1/memory/fact/" + fact.memory_id]])
  await assert.rejects(() => knowledge.change(fact.memory_id, "new", undefined, team.scope_id), { statusCode: 400 })
})

it("lets a person make a preference always on from a message they typed in their own chat", async t => {
  const app = Fastify()
  t.after(() => app.close())
  const store = new MemoryStore()
  const gateway = new LiteLLMGateway(config, {
    account: async (id: string) => ({ user: { id, teamId: null }, revision: "one" }),
    connectorRequest: async () => page([personal]),
  } as unknown as DelegatedGatewayLogin)
  registerKnowledge(app, config, gateway, store)
  const session = await store.createSession(SessionSchema.parse({
    id: "session", title: "", userId: "owner", sandboxId: "box",
    harnessId: "claude-code", blueprintId: "example", modelId: "example", createdAt: "", updatedAt: "", lastActiveAt: "",
  }))
  const turn = async (id: string, operationKey: string, taskOrigin?: object) => {
    const run = await store.createRun(RunSchema.parse({
      id, initiatorUserId: "owner", initiatorSource: "web", sessionId: session.id, sandboxId: "box",
      writerEpoch: 0, prompt: "", operationKey, status: "running", startedAt: "", harnessId: "claude-code", modelId: "example",
    }))
    await store.appendEvent(session.id, run.id, "user_message", { text: "hello", taskOrigin })
    const access = await knowledgeAccess(config, store, gateway, session, run)
    assert.ok(access && "token" in access)
    return async (method: string, params = {}) => (await app.inject({
      method: "POST", url: new URL(access.url).pathname,
      headers: { authorization: "Bearer " + access.token, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method, params },
    })).json().result
  }
  const names = async (call: Awaited<ReturnType<typeof turn>>) => (await call("tools/list")).tools.map((tool: { name: string }) => tool.name)
  const typed = await turn("run-typed", "message-1")
  assert.ok((await names(typed)).includes("set_always_on"))
  const set = async (content: string, on?: boolean) => {
    const result = await typed("tools/call", { name: "set_always_on", arguments: { content, on } })
    return result.isError ? result.content[0].text as string : JSON.parse(result.content[0].text)
  }

  await writeResponsePreference(store, "owner", "Lead with the verdict.")
  assert.deepEqual(await set("Drive every fix\nto a merged PR."), { ok: true, always_on: true, changed: true })
  // It lands where the turn prompt reads standing preferences from, after what the person wrote themselves.
  assert.equal(await readResponsePreference(store, "owner"), "Lead with the verdict.\nDrive every fix to a merged PR.")
  assert.match(await responsePreferencePrompt(store, "owner") ?? "", /Standing preferences saved by the person[^\n]*\nLead with the verdict\.\nDrive every fix to a merged PR\.$/)
  assert.deepEqual(await set("Drive every fix to a merged PR."), { ok: true, always_on: true, changed: false })
  assert.equal(await readResponsePreference(store, "owner"), "Lead with the verdict.\nDrive every fix to a merged PR.")

  // One that does not fit changes nothing and says so.
  assert.deepEqual(await set("x".repeat(2000)), { ok: true, always_on: true, changed: true })
  assert.match(await set("y".repeat(2000)), /^Moyai tool error: knowledge\.invalid_arguments\n.*4000 characters/s)
  assert.doesNotMatch(await readResponsePreference(store, "owner") ?? "", /yyy/)
  assert.deepEqual(await set("x".repeat(2000), false), { ok: true, always_on: false, changed: true })

  assert.deepEqual(await set("Drive every fix to a merged PR.", false), { ok: true, always_on: false, changed: true })
  assert.deepEqual(await set("Never set.", false), { ok: true, always_on: false, changed: false })
  assert.equal(await readResponsePreference(store, "owner"), "Lead with the verdict.")
  assert.deepEqual(await set("Lead with the verdict.", false), { ok: true, always_on: false, changed: true })
  assert.equal(await readResponsePreference(store, "owner"), null)

  // A line typed in Settings is found whatever its spacing or length, and the lines around it keep theirs.
  const long = "z".repeat(2500)
  await writeResponsePreference(store, "owner", `Use  short\treplies.\nKeep  this  one.\n${long}`)
  assert.deepEqual(await set("Use short replies."), { ok: true, always_on: true, changed: false })
  assert.deepEqual(await set("Use short replies.", false), { ok: true, always_on: false, changed: true })
  assert.deepEqual(await set(long, false), { ok: true, always_on: false, changed: true })
  assert.equal(await readResponsePreference(store, "owner"), "Keep  this  one.")
  await writeResponsePreference(store, "owner", null)

  // Text the person did not type cannot leave a standing instruction behind: a wake, or a turn another agent started.
  assert.ok(!(await names(await turn("run-wake", wakePrefix + "later"))).includes("set_always_on"))
  assert.ok(!(await names(await turn("run-agent", "message-2", { agentStarted: true }))).includes("set_always_on"))
})
