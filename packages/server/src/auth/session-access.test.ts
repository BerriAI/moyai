import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { describe, it, type TestContext } from "node:test"
import { ApprovalSchema, AutomationSchema, BotSchema, RunSchema, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { signSessionToken, type AuthUser } from "./auth.js"
import { botStore } from "../plugins/bots/store.js"

// Characterization tests for issue #2114: they pin who may read, steer and
// start a session through the HTTP API, and the orchestrator's owner-access
// rule, so a move into @moyai/core or @moyai/durable cannot loosen either.

const person = (id: string, teamId = "team-1"): AuthUser =>
  ({ id, email: `${id}@example.test`, name: id, role: "member", teamId })

async function fixture(t: TestContext) {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
  const server = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(() => server.close())
  const { app, store, orchestrator } = server
  const call = (user: AuthUser, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, payload, headers: { authorization: `Bearer ${signSessionToken(user, config.sessionSecret)}` } })
  const owner = person("alice")
  const session = await orchestrator.createSession({ userId: owner.id, teamId: owner.teamId, title: "Alice's work" })
  return { config, app, store, orchestrator, call, owner, session }
}

describe("who may read, steer and start a session", () => {
  it("lets the owner read their session and list it", async t => {
    const { call, owner, session } = await fixture(t)
    const read = await call(owner, "GET", `/api/sessions/${session.id}`)
    assert.equal(read.statusCode, 200, read.body)
    assert.equal(read.json().session.id, session.id)
    const listed = (await call(owner, "GET", "/api/sessions")).json().sessions as Session[]
    assert.deepEqual(listed.map(item => item.id), [session.id])
  })

  it("refuses another signed-in person on every route of a session they do not own, teammate or not", async t => {
    const { call, store, session } = await fixture(t)
    const path = `/api/sessions/${session.id}`
    const before = await store.getSession(session.id)
    const routes: ["GET" | "POST" | "PATCH" | "DELETE", string, object?][] = [
      ["GET", path],
      ["GET", `${path}/events`],
      ["GET", `${path}/git`],
      ["GET", `${path}/workspace/files`],
      ["GET", `${path}/pull-request`],
      ["PATCH", path, { title: "Taken over" }],
      ["PATCH", path, { pinned: true }],
      ["PATCH", `${path}/goal`, { action: "cancel" }],
      ["POST", `${path}/messages`, { content: "do what I say" }],
      ["POST", `${path}/interrupt`],
      ["POST", `${path}/send-now`, { runId: "run-1" }],
      ["POST", `${path}/checkpoint`],
      ["POST", `${path}/switch-harness`, { harnessId: "codex" }],
      ["POST", `${path}/pull-request`, {}],
      ["POST", `${path}/pull-requests`, {}],
      ["POST", `${path}/feedback`, { text: "hello" }],
      ["DELETE", path],
    ]
    for (const stranger of [person("mallory", "team-2"), person("teammate", "team-1")]) {
      for (const [method, url, payload] of routes) {
        const response = await call(stranger, method, url, payload)
        assert.equal(response.statusCode, 404, `${stranger.id} ${method} ${url}: ${response.body}`)
        assert.deepEqual(response.json(), { error: "Session not found" }, `${stranger.id} ${method} ${url}`)
      }
      const listed = (await call(stranger, "GET", "/api/sessions")).json().sessions as Session[]
      assert.deepEqual(listed, [], `${stranger.id} must not see the session in their list`)
    }
    // Nothing a refused caller sent reached the session.
    assert.deepEqual(await store.getSession(session.id), before)
    assert.deepEqual(await store.listRuns(session.id), [])
  })

  it("answers for someone else's session exactly as for one that does not exist", async t => {
    const { call, session } = await fixture(t)
    const stranger = person("mallory", "team-2")
    const theirs = await call(stranger, "GET", `/api/sessions/${session.id}`)
    const missing = await call(stranger, "GET", `/api/sessions/${randomUUID()}`)
    assert.equal(theirs.statusCode, 404)
    assert.equal(missing.statusCode, 404)
    assert.equal(theirs.body, missing.body)
  })

  it("does not let a person start a session under someone else's session or bot", async t => {
    const { call, store, owner, session } = await fixture(t)
    const now = new Date().toISOString()
    const bot = await botStore(store).upsertBot(BotSchema.parse({
      id: randomUUID(), ownerId: owner.id, name: "Alice's bot", visibility: "organization", createdAt: now, updatedAt: now,
    }))
    const stranger = person("mallory", "team-2")
    const child = await call(stranger, "POST", "/api/sessions", { parentSessionId: session.id })
    assert.equal(child.statusCode, 404, child.body)
    assert.deepEqual(child.json(), { error: "Parent session not found" })
    const botSession = await call(stranger, "POST", "/api/sessions", { botId: bot!.id })
    assert.equal(botSession.statusCode, 404, botSession.body)
    assert.deepEqual(botSession.json(), { error: "Bot not found" })
    assert.deepEqual(await store.listSessions(stranger.id), [])
    assert.deepEqual((await store.listSessions(owner.id)).map(item => item.id), [session.id])
  })

  it("does not let another person decide an approval on the owner's session", async t => {
    const { call, store, owner, session } = await fixture(t)
    const now = new Date().toISOString()
    await store.createRun(RunSchema.parse({
      id: "run-approval", sessionId: session.id, operationKey: "op-approval", status: "running", prompt: "work",
      harnessId: session.harnessId, modelId: session.modelId, writerEpoch: 1, initiatorUserId: owner.id, initiatorSource: "web", startedAt: now,
    }))
    const approval = await store.createApproval(ApprovalSchema.parse({
      id: randomUUID(), sessionId: session.id, runId: "run-approval", toolName: "bash", summary: "rm -rf build", createdAt: now,
    }))
    const refused = await call(person("mallory", "team-2"), "POST", `/api/approvals/${approval.id}/decide`, { approved: true })
    assert.equal(refused.statusCode, 404, refused.body)
    const saved = await store.getApproval(approval.id)
    assert.equal(saved?.status, "pending")
    assert.equal(saved?.decidedBy, null)
    const unknown = await call(owner, "POST", `/api/approvals/${randomUUID()}/decide`, { approved: true })
    assert.equal(unknown.statusCode, 404, unknown.body)
  })
})

describe("the owner-access rule (orchestrator.keepsOwnerAccess)", () => {
  async function setup(t: TestContext) {
    const { store, orchestrator, owner, session } = await fixture(t)
    const now = new Date().toISOString()
    const bot = (await botStore(store).upsertBot(BotSchema.parse({
      id: randomUUID(), ownerId: owner.id, name: "Helper", visibility: "organization", createdAt: now, updatedAt: now,
    })))!
    await store.upsertAutomation(AutomationSchema.parse({
      id: "automation-1", name: "Nightly", ownerId: owner.id, botId: bot.id, triggerType: "cron", prompt: "work", createdAt: now, updatedAt: now,
    }))
    const variant = (overrides: Partial<Session>) => store.createSession({ ...session, id: `sess-${randomUUID()}`, ...overrides })
    const keeps = (value: Session) => orchestrator.keepsOwnerAccess(store, value)
    return { store, owner, session, bot, variant, keeps }
  }

  it("holds for the owner's own conversation and for their own chat or thread with their bot", async t => {
    const { session, bot, variant, keeps } = await setup(t)
    assert.equal(await keeps(session), true, "a person's own session")
    assert.equal(await keeps(await variant({ botId: bot.id, isBotChat: true })), true, "the owner's private chat with their bot")
    assert.equal(await keeps(await variant({ botId: bot.id })), true, "the owner's own non-chat bot session")
  })

  it("is refused to tasks, automation runs and child sessions, whoever owns them", async t => {
    const { session, bot, variant, keeps } = await setup(t)
    const botThread = await variant({ botId: bot.id })
    const cases: [string, Partial<Session>][] = [
      ["a task session", { taskKey: "task-1" }],
      ["an automation run", { automationId: "automation-1" }],
      ["an automation's task", { automationId: "automation-1", taskKey: "task-2" }],
      ["a child session", { parentSessionId: session.id }],
      ["a child task", { parentSessionId: session.id, taskKey: "task-3" }],
      ["a bot worker under the owner's thread", { botId: bot.id, parentSessionId: botThread.id, taskKey: "task-4" }],
      ["a bot's automation task", { botId: bot.id, automationId: "automation-1", taskKey: "task-5" }],
      ["a bot session that claims a parent", { botId: bot.id, parentSessionId: session.id }],
    ]
    for (const [name, overrides] of cases) assert.equal(await keeps(await variant(overrides)), false, name)
  })

  it("is refused to another person's chat with the bot, and to a bot chat with no usable bot", async t => {
    const { store, bot, variant, keeps } = await setup(t)
    assert.equal(await keeps(await variant({ botId: bot.id, isBotChat: true, userId: "teammate" })), false, "a teammate's chat with a shared bot")
    assert.equal(await keeps(await variant({ botId: bot.id, userId: "teammate" })), false, "a teammate's non-chat session naming the bot")
    assert.equal(await keeps(await variant({ botId: null, isBotChat: true })), false, "a bot chat whose bot is gone")
    assert.equal(await keeps(await variant({ botId: "no-such-bot", isBotChat: true })), false, "a bot chat naming an unknown bot")
    const chat = await variant({ botId: bot.id, isBotChat: true })
    assert.equal(await keeps(chat), true)
    await botStore(store).upsertBot({ ...bot, enabled: false })
    assert.equal(await keeps(chat), false, "the owner's chat once the bot is disabled")
  })
})
