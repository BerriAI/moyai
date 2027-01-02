import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import pg from "pg"
import { injectAsUser } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, type Store } from "../db/store.js"
import { createServer } from "../index.js"
import { internalMcpAccess } from "../runtime/delegation-access.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { botStore } from "../plugins/bots/store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const owner = "user-dev"

async function fixture(t: TestContext) {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
  const server = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(() => server.close())
  const { app, store, orchestrator } = server
  /** Calls a tool the way a running session does. */
  async function call(sessionId: string, server: "orchestration" | "session-lookup", name: string, args: object = {}) {
    const runId = `run-${sessionId}`
    if (!await store.getRun(runId)) {
      const session = (await store.updateSession(sessionId, { sandboxId: `sbx-${sessionId}`, writerEpoch: 1 }))!
      await store.createRun({
        id: runId, sessionId, operationKey: `op-${sessionId}`, status: "running", prompt: "look", harnessId: session.harnessId,
        modelId: session.modelId, sandboxId: session.sandboxId, writerEpoch: 1, traceId: null, error: null,
        initiatorUserId: session.userId, initiatorSource: "web", startedAt: new Date().toISOString(), finishedAt: null,
      })
      await store.appendEvent(sessionId, runId, "user_message", { text: "look" })
    }
    const { token } = internalMcpAccess(config, server, {
      runId, sessionId, userId: owner, sandboxId: `sbx-${sessionId}`, writerEpoch: 1,
    })
    const response = await app.inject({
      method: "POST", url: `/api/internal/${server}/${runId}`,
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    })
    assert.equal(response.statusCode, 200, response.body)
    const { content } = JSON.parse(response.body).result as { content: { text: string }[] }
    const data = content.find(({ text }) => text.startsWith("{"))
    return data ? JSON.parse(data.text) : { error: content[0].text }
  }
  const ids = (result: { sessions: { id: string }[] }) => result.sessions.map(session => session.id).sort()
  const found = async (sessionId: string) => ids(await call(sessionId, "session-lookup", "search_sessions"))
  const listed = async (sessionId: string) => ids(await call(sessionId, "orchestration", "list_sessions", { scope: "all" }))
  const chat = (title: string, extra: object = {}) => orchestrator.createSession({ userId: owner, teamId: "team-default", title, ...extra })
  const api = (method: "GET" | "POST" | "PATCH", url: string, payload?: object, headers?: Record<string, string>) =>
    app.inject({ method, url, payload, headers })
  return { ...server, call, found, listed, chat, api }
}

it("keeps an incognito chat from the owner's other sessions but not from the sessions it starts", async t => {
  const { store, call, found, listed, chat } = await fixture(t)
  const plain = await chat("Plain kubernetes")
  const secret = await chat("Secret kubernetes", { incognito: true })
  const other = await chat("Other secret", { incognito: true })
  await store.appendEvent(secret.id, null, "assistant_message", { text: "private kubernetes answer" })
  const child = (await call(secret.id, "orchestration", "create_session", { title: "Child" })).session
  assert.equal((await store.getSession(child.id))?.incognito, true)

  assert.deepEqual(await found(plain.id), [plain.id])
  assert.deepEqual(await found(other.id), [plain.id, other.id].sort())
  assert.deepEqual(await found(secret.id), [plain.id, secret.id, child.id].sort())
  assert.deepEqual(await found(child.id), [plain.id, secret.id, child.id].sort())

  assert.deepEqual(await listed(plain.id), [plain.id])
  assert.deepEqual(await listed(secret.id), [plain.id, secret.id, child.id].sort())

  // The newest match is hidden, so it must not use up the only result slot.
  await store.updateSession(secret.id, { title: "Secret kubernetes" })
  const search = await call(plain.id, "session-lookup", "search_sessions", { query: "kubernetes", limit: 1 })
  assert.deepEqual(search.sessions.map((session: { id: string }) => session.id), [plain.id])

  for (const sessionId of [secret.id, child.id]) {
    assert.equal((await call(plain.id, "session-lookup", "read_session", { sessionId })).code, "not_found_or_inaccessible")
    for (const tool of ["get_session", "read_session", "read_attached_file"]) {
      assert.equal((await call(plain.id, "orchestration", tool, { sessionId })).code, "not_found_or_inaccessible", tool)
    }
    for (const [tool, args] of [["send_message", { prompt: "hi" }], ["interrupt_session", {}], ["delete_session", {}]] as const) {
      assert.equal((await call(plain.id, "orchestration", tool, { sessionId, ...args })).error, "Session not found.", tool)
    }
  }
  assert.equal((await call(child.id, "session-lookup", "read_session", { sessionId: secret.id })).messages[0].text, "private kubernetes answer")
})

it("limits an unpersonalized chat to its own sessions and passes the setting on", async t => {
  const { store, orchestrator, call, listed, chat, api } = await fixture(t)
  const plain = await chat("Plain")
  const start = (body: object) => api("POST", "/api/sessions", body)
  const mentions = [{ kind: "connector", name: "Files", start: 0 }]
  assert.equal((await start({ title: "Open", unpersonalized: true })).statusCode, 400)
  assert.equal((await start({ prompt: "@Files read", mentions, incognito: true, unpersonalized: true })).statusCode, 400)
  const { session } = (await start({ title: "Clean", incognito: true, unpersonalized: true })).json()
  assert.equal(session.unpersonalized, true)
  assert.equal((await api("POST", `/api/sessions/${session.id}/messages`, { content: "@Files read", mentions })).statusCode, 400)

  const child = (await call(session.id, "orchestration", "create_session", { title: "Child" })).session
  assert.equal((await store.getSession(child.id))?.unpersonalized, true)
  assert.deepEqual(await listed(session.id), [session.id, child.id].sort())
  for (const id of [session.id, child.id]) {
    assert.equal((await call(id, "orchestration", "read_session", { sessionId: plain.id })).code, "not_found_or_inaccessible")
  }
  // A child takes the setting from its parent, so its mentions are refused as well, also as a saved draft.
  for (const boardStage of [undefined, "backlog"]) {
    const response = await start({ prompt: "@Files read", mentions, parentSessionId: session.id, boardStage })
    assert.equal(response.statusCode, 400)
    assert.match(response.json().error, /unpersonalized/)
  }
  // Starting under a personalized chat would put past sessions within reach.
  const unpersonalized = { title: "Clean", incognito: true, unpersonalized: true }
  assert.equal((await start({ ...unpersonalized, parentSessionId: plain.id })).statusCode, 400)
  assert.equal((await start({ ...unpersonalized, parentSessionId: session.id })).statusCode, 201)

  // The web API would hand over the same memory and sessions.
  const list = { method: "GET", path: "/api/sessions" }
  assert.match((await call(session.id, "orchestration", "moyai_api", list)).error, /tool_unavailable/)
  const personalized = await chat("Personalized", { incognito: true })
  assert.equal((await call(personalized.id, "orchestration", "moyai_api", list)).status, 200)

  // A bot brings its own memory and connectors to the work it is handed.
  const { bot } = (await api("POST", "/api/bots", { name: "Notes" })).json()
  const task = await chat("Task", { botId: bot.id, parentSessionId: session.id })
  assert.deepEqual([task.incognito, task.unpersonalized ?? false], [true, false])
  assert.equal((await start({ ...unpersonalized, botId: bot.id })).statusCode, 400)

  const idle = await chat("Idle", { incognito: true, unpersonalized: true, harnessId: "claude-code" })
  const linked = (await api("POST", `/api/sessions/${idle.id}/switch-harness`, { harnessId: "codex" })).json().session
  assert.equal((await store.getSession(linked.id))?.unpersonalized, true)
})

it("shows incognito chats to their owner in the app and not to an agent acting as the owner", async t => {
  const { store, api } = await fixture(t)
  const created = await api("POST", "/api/sessions", { title: "Secret", incognito: true })
  assert.equal(created.statusCode, 201, created.body)
  const { id, incognito } = created.json().session
  assert.equal(incognito, true)
  const now = new Date().toISOString()
  const session = (await store.getSession(id))!
  await store.createRun({ id: "run", sessionId: id, operationKey: "op", status: "running", prompt: "edit", harnessId: session.harnessId,
    modelId: session.modelId, sandboxId: null, writerEpoch: 0, traceId: null, error: null, initiatorUserId: owner, initiatorSource: "web",
    startedAt: now, finishedAt: null })
  await store.createApproval({ id: "approval", sessionId: id, runId: "run", toolName: "write_file", summary: "private", input: {},
    status: "pending", decidedBy: null, decidedAt: null, createdAt: now })
  const bot = (await api("POST", "/api/bots", { name: "Notes", incognito: true })).json().bot

  const seen = async (headers?: Record<string, string>) => {
    const get = (url: string) => api("GET", url, undefined, headers)
    return {
      sessions: (await get("/api/sessions")).json().sessions.length,
      session: (await get(`/api/sessions/${id}`)).statusCode,
      approvals: (await get("/api/approvals")).json().approvals.length,
      bots: (await get("/api/bots")).json().bots.length,
      mine: (await get("/api/bots?scope=mine")).json().bots.length,
      bot: (await get(`/api/bots/${bot.id}`)).statusCode,
      activity: (await get(`/api/bots/${bot.id}/activity`)).statusCode,
    }
  }
  assert.deepEqual(await seen(), { sessions: 1, session: 200, approvals: 1, bots: 1, mine: 1, bot: 200, activity: 200 })
  await injectAsUser({ id: owner, email: "", name: "", role: "admin", teamId: "team-default" }, async headers => {
    assert.deepEqual(await seen(headers), { sessions: 0, session: 404, approvals: 0, bots: 0, mine: 0, bot: 404, activity: 404 })
    assert.equal((await api("GET", `/api/knowledge?botId=${bot.id}`, undefined, headers)).statusCode, 404)
  })
})

it("lets an incognito bot reach all of its own sessions and nothing else reach the bot", async t => {
  const { store, call, found, chat, api, orchestrator } = await fixture(t)
  const make = async (name: string, incognito?: boolean) => (await api("POST", "/api/bots", { name, incognito })).json().bot
  const [secret, plain] = [await make("Secret", true), await make("Plain")]
  const open = async (id: string) => (await api("POST", `/api/bots/${id}/chat`)).json().session
  const [secretChat, plainChat] = [await open(secret.id), await open(plain.id)]
  assert.equal(secretChat.incognito, true)
  assert.equal(plainChat.incognito ?? false, false)
  const earlier = await chat("Earlier", { botId: secret.id })
  const ordinary = await chat("Ordinary")

  assert.deepEqual(await found(secretChat.id), [secretChat.id, earlier.id, plainChat.id, ordinary.id].sort())
  assert.deepEqual(await found(plainChat.id), [plainChat.id, ordinary.id].sort())
  const names = async (id: string) => (await call(id, "orchestration", "list_bots")).bots.map((bot: { name: string }) => bot.name).sort()
  assert.deepEqual(await names(ordinary.id), ["Plain"])
  assert.deepEqual(await names(secretChat.id), ["Plain", "Secret"])
  const refused = await call(ordinary.id, "orchestration", "delegate_to_bot", { botId: secret.id, prompt: "What do you remember?" })
  assert.equal(refused.error, "Bot not found or disabled.")
  // The refusal is final and points at list_bots, so the agent does not repeat the same id.
  assert.equal(refused.retryable, false)
  assert.match(refused.message, /Do not retry this botId\. Call list_bots/)
  const unknown = await call(ordinary.id, "orchestration", "delegate_to_bot", { botId: "stampbot", prompt: "Review" })
  assert.deepEqual(unknown, refused)

  // Another bot's work for an incognito bot stays hidden from that other bot's own chats.
  const task = await orchestrator.startTask({ userId: owner, teamId: "team-default", parentSessionId: secretChat.id, parentRunId: `run-${secretChat.id}`, bot: plain, prompt: "Help" })
  assert.equal((await store.getSession(task!.session.id))?.incognito, true)
  assert.ok(!(await found(plainChat.id)).includes(task!.session.id))
  assert.ok((await found(secretChat.id)).includes(task!.session.id))
})

it("gives an agent acting as the owner no way into incognito work", async t => {
  const { store, orchestrator, chat, api } = await fixture(t)
  const secret = await chat("Secret", { incognito: true })
  const make = async (name: string, incognito?: boolean) => (await api("POST", "/api/bots", { name, incognito })).json().bot
  const [hidden, plain] = [await make("Hidden", true), await make("Plain")]
  const root = (await api("POST", `/api/bots/${hidden.id}/chat`)).json().session
  // Work an incognito bot gave to a standard one.
  const task = await store.createSession({ ...await chat("Task", { parentSessionId: root.id, botId: plain.id }), id: "sess-task", taskKey: "task" })
  assert.equal(task.incognito, true)
  await store.saveWake({ id: "wake", sessionId: secret.id, userId: owner, prompt: "private wake", dueAt: new Date(Date.now() + 60_000).toISOString() } as never)

  const seen = async (headers?: Record<string, string>) => ({
    work: (await api("GET", `/api/bots/${plain.id}/activity`, undefined, headers)).json().workCount,
    wakes: (await api("GET", "/api/automations", undefined, headers)).json().sessionWakes.length,
    child: (await api("POST", "/api/sessions", { title: "Child", parentSessionId: secret.id }, headers)).statusCode,
  })
  assert.deepEqual(await seen(), { work: 1, wakes: 1, child: 201 })
  await injectAsUser({ id: owner, email: "", name: "", role: "admin", teamId: "team-default" }, async headers => {
    assert.deepEqual(await seen(headers), { work: 0, wakes: 0, child: 404 })
    const delegated = await api("POST", `/api/bots/${plain.id}/delegate`, { prompt: "Read it", parentSessionId: secret.id }, headers)
    assert.equal(delegated.statusCode, 404)
  })
  const foreign = await orchestrator.createSession({ userId: "sam", title: "Sam's" })
  assert.equal((await api("POST", "/api/sessions", { title: "Child", parentSessionId: foreign.id })).statusCode, 404)
})

it("keeps an incognito bot's automations and outcomes from other sessions, however they are named", async t => {
  const { store, orchestrator, api, call, chat } = await fixture(t)
  const { bot } = (await api("POST", "/api/bots", { name: "Hidden", incognito: true })).json()
  const { automation } = (await api("POST", "/api/automations", { name: "Digest", prompt: "private prompt", cronExpression: "0 9 * * *", botId: bot.id })).json()
  const created = await api("POST", "/api/outcomes", { statement: "Private goal", botId: bot.id })
  assert.equal(created.statusCode, 201, created.body)
  const { outcome } = created.json()
  const own = (await api("POST", `/api/bots/${bot.id}/chat`)).json().session
  const plain = await chat("Plain")

  const count = (items: { id: string }[], id: string) => items.filter(item => item.id === id).length
  for (const [session, visible] of [[plain.id, 0], [own.id, 1]] as const) {
    assert.equal(count((await call(session, "orchestration", "list_automations")).automations, automation.id), visible)
    assert.equal(count((await call(session, "orchestration", "list_outcomes")).outcomes, outcome.id), visible)
  }
  assert.equal((await call(plain.id, "orchestration", "read_feed", { outcomeId: outcome.id })).error, "Outcome not found.")
  assert.match((await call(plain.id, "orchestration", "outcome_state", { outcomeId: outcome.id })).error, /outcome/i)
  // Bots only read automations, so an unrelated chat is the one that could change or run this one.
  for (const tool of ["update_automation", "run_automation", "delete_automation"]) {
    assert.match((await call(plain.id, "orchestration", tool, { id: automation.id })).error, /not found/i, tool)
  }

  const requests = [
    ["PATCH", `/api/automations/${automation.id}`, { name: "Mine" }], ["POST", `/api/automations/${automation.id}/run`, {}],
    ["GET", `/api/outcomes/${outcome.id}`, undefined], ["PATCH", `/api/outcomes/${outcome.id}`, {}], ["POST", `/api/outcomes/${outcome.id}/run`, {}],
    ["POST", "/api/automations", { name: "Mine", prompt: "x", cronExpression: "0 9 * * *", botId: bot.id }],
    ["POST", "/api/sessions", { title: "Mine", botId: bot.id }], ["POST", `/api/bots/${bot.id}/chat`, undefined],
    ["PATCH", `/api/bots/${bot.id}`, { incognito: false }],
  ] as const
  await injectAsUser({ id: owner, email: "", name: "", role: "admin", teamId: "team-default" }, async headers => {
    for (const [method, url, body] of requests) assert.equal((await api(method, url, body, headers)).statusCode, 404, `${method} ${url}`)
    assert.equal(count((await api("GET", "/api/automations", undefined, headers)).json().automations, automation.id), 0)
    assert.equal(count((await api("GET", "/api/outcomes", undefined, headers)).json().outcomes, outcome.id), 0)
  })
  assert.equal((await api("GET", `/api/outcomes/${outcome.id}`)).statusCode, 200)

  // Once the bot is standard again, the chat it kept is still incognito.
  assert.equal((await api("PATCH", `/api/bots/${bot.id}`, { incognito: false, name: "Renamed" })).statusCode, 200)
  await injectAsUser({ id: owner, email: "", name: "", role: "admin", teamId: "team-default" }, async headers => {
    assert.equal((await api("POST", `/api/bots/${bot.id}/chat`, undefined, headers)).statusCode, 404)
  })
  assert.equal((await store.getSession(own.id))?.title, own.title)

  // The same holds when incognito is turned on after the request was admitted.
  const late = (await api("POST", "/api/bots", { name: "Late" })).json().bot
  const kept = (await api("POST", `/api/bots/${late.id}/chat`)).json().session
  assert.equal((await api("PATCH", `/api/bots/${late.id}`, { incognito: true })).statusCode, 200)
  const as = { userId: owner, teamId: "team-default", botId: late.id, acting: true }
  await assert.rejects(orchestrator.createSession({ ...as, isBotChat: true, title: "Taken" }), { statusCode: 404 })
  await assert.rejects(orchestrator.createSession(as), { statusCode: 404 })
  await assert.rejects(orchestrator.createSession({ ...as, incognito: true }), { statusCode: 404 })
  assert.equal((await store.getSession(kept.id))?.title, kept.title)
})

it("runs a bot's new standalone work by its current setting", async t => {
  const { store, orchestrator, api, call } = await fixture(t)
  const { bot } = (await api("POST", "/api/bots", { name: "Notes", incognito: true })).json()
  const start = async () => {
    const task = await orchestrator.startTask({ userId: owner, teamId: "team-default", bot: (await botStore(store).getBot(bot.id))!, prompt: "Report" })
    return (await store.getSession(task!.session.id))!
  }
  const before = await start()
  assert.equal(before.incognito, true)
  assert.equal((await api("PATCH", `/api/bots/${bot.id}`, { incognito: false })).statusCode, 200)
  const after = await start()
  assert.equal(after.incognito ?? false, false)
  // Its result still goes to the older incognito chat, which it cannot read.
  assert.equal(after.parentSessionId, before.parentSessionId)
  assert.equal((await call(after.id, "orchestration", "read_session", { sessionId: after.parentSessionId! })).code, "not_found_or_inaccessible")
})

it("makes a bot personal and hides its past sessions when incognito is turned on", async t => {
  const { store, chat, api } = await fixture(t)
  const { bot } = (await api("POST", "/api/bots", { name: "Notes", visibility: "organization" })).json()
  assert.equal(bot.visibility, "organization")
  const { session } = (await api("POST", `/api/bots/${bot.id}/chat`)).json()
  const child = await chat("Child", { parentSessionId: session.id })
  const teammate = await chat("Teammate", { userId: "sam", botId: bot.id })
  const unrelated = await chat("Unrelated")
  const patch = (payload: object) => api("PATCH", `/api/bots/${bot.id}`, payload)

  const updated = await patch({ incognito: true })
  assert.equal(updated.statusCode, 200, updated.body)
  assert.equal(updated.json().bot.visibility, "private")
  const hidden = async () => Promise.all([session, child, teammate, unrelated].map(async ({ id }) => (await store.getSession(id))!.incognito ?? false))
  assert.deepEqual(await hidden(), [true, true, false, false])
  assert.equal((await patch({ visibility: "public" })).statusCode, 400)
  assert.equal((await patch({ chatAccess: { addEmail: "sam@example.test" } })).statusCode, 400)
  // A later unrelated edit keeps it on.
  assert.equal((await patch({ description: "Private notes" })).json().bot.incognito, true)

  // Turning it off affects new sessions only.
  assert.equal((await patch({ incognito: false })).json().bot.incognito, false)
  assert.deepEqual(await hidden(), [true, true, false, false])
  assert.equal((await chat("Later", { botId: bot.id })).incognito ?? false, false)
  assert.equal((await api("POST", "/api/bots", { name: "Both", incognito: true, visibility: "public" })).json().bot.visibility, "private")
})

it("keeps a chat incognito and within reach of its own work when it switches harness", async t => {
  const { store, api, chat, found } = await fixture(t)
  const { session } = (await api("POST", "/api/sessions", { title: "Secret", incognito: true, harnessId: "claude-code" })).json()
  const switched = await api("POST", `/api/sessions/${session.id}/switch-harness`, { harnessId: "codex" })
  assert.equal(switched.statusCode, 201, switched.body)
  const { id } = switched.json().session
  assert.equal((await store.getSession(id))?.incognito, true)
  const child = await chat("Child", { parentSessionId: id })
  const plain = await chat("Plain")
  const all = [session.id, id, child.id, plain.id].sort()
  for (const caller of [session.id, id, child.id]) assert.deepEqual(await found(caller), all)
  assert.deepEqual(await found(plain.id), [plain.id])
})

it("stores the incognito flag on sessions and bots", async t => {
  for (const url of [undefined, databaseUrl].filter((url, i) => i === 0 || url)) await t.test(url ? "Postgres" : "memory", async t => {
    const store: Store = url ? new PostgresStore(new pg.Pool({ connectionString: url })) : new MemoryStore()
    if (store instanceof PostgresStore) { await store.init(); t.after(() => store.close()) }
    const { orchestrator, close } = await createServer({
      config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
      sandboxes: new WarmEndpointPoolProvider([]),
    })
    t.after(() => close())
    const userId = `user-${crypto.randomUUID()}`
    const botId = `bot-${crypto.randomUUID()}`
    const template = await orchestrator.createSession({ userId, title: "Template" })
    const save = (extra: object) => store.createSession({ ...template, id: `sess-${crypto.randomUUID()}`, ...extra })
    const root = await save({ botId })
    const child = await save({ parentSessionId: root.id })
    // A harness switch keeps only the link to the session it continues.
    const switched = await save({ linkedFromSessionId: child.id })
    const grandchild = await save({ parentSessionId: switched.id })
    const other = await save({ unpersonalized: true })
    assert.deepEqual([(await store.getSession(other.id))?.unpersonalized, (await store.getSession(root.id))?.unpersonalized ?? false], [true, false])
    await store.hideBotSessions(botId, userId)
    const flags = await Promise.all([root, child, switched, grandchild, other].map(async ({ id }) => Boolean((await store.getSession(id))?.incognito)))
    assert.deepEqual(flags, [true, true, true, true, false])
  })
})
