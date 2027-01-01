// Characterization tests for the bot routes, written before bot storage moves into its
// own store slice (#2114). They call the HTTP routes only and run on both store backends.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, describe, it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { AutomationSchema, type Bot, type Session } from "@moyai/shared"
import pg from "pg"
import { signSessionToken, type AuthUser } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { PostgresStore } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { botStore } from "../plugins/bots/store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const notFound = { error: "Bot not found" }
// New bots name their harness and model, so the workspace default does not decide them.
const settings = { harnessId: "codex", modelId: "selected-model" }

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE"

// A server on Postgres sweeps the whole database for abandoned runs when it starts, so it
// gets a database of its own and never touches a run another test file left unfinished.
async function ownDatabase() {
  const admin = new pg.Pool({ connectionString: databaseUrl })
  const database = `moyai_bots_${randomUUID().replaceAll("-", "")}`
  await admin.query(`CREATE DATABASE "${database}"`)
  const url = new URL(databaseUrl!)
  url.pathname = `/${database}`
  const drop = async () => {
    try { await admin.query(`DROP DATABASE "${database}"`) } finally { await admin.end() }
  }
  return { store: new PostgresStore(url.toString()), drop }
}

async function serve(backend: string) {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
  const database = backend === "postgres" ? await ownDatabase() : undefined
  // No sandbox is available, so a started task fails as soon as it is dispatched.
  const { app, store, close } = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]), store: database?.store })
    .catch(async error => {
      await database?.drop().catch(() => {})
      throw error
    })
  const people: AuthUser[] = []
  const person = (name: string): AuthUser => {
    const id = `${name}-${randomUUID()}`
    people.push({ id, email: `${id}@example.test`, name, role: "member", teamId: null })
    return people.at(-1)!
  }
  const call = (as: AuthUser, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${signSessionToken(as, config.sessionSecret)}` }, payload })
  const create = async (as: AuthUser, payload: object = {}) => {
    const created = await call(as, "POST", "/api/bots", { name: "Reviewer", ...settings, ...payload })
    assert.equal(created.statusCode, 201, created.body)
    return created.json().bot as Bot
  }
  const sessionsOf = async (as: AuthUser) => (await store.listSessions(as.id)).filter(session => session.userId === as.id)
  /** Wait until nothing these people started is still running, so the server can close cleanly. */
  const settled = async () => {
    for (let retry = 0; retry < 400; retry++) {
      const sessions = (await Promise.all(people.map(sessionsOf))).flat()
      const runs = (await Promise.all(sessions.map(session => store.listRuns(session.id)))).flat()
      if (runs.every(run => run.finishedAt)) return
      await delay(10)
    }
    assert.fail("Started work did not finish")
  }
  const cleanup = async () => {
    try {
      await settled()
    } finally {
      try { await close() } finally { await database?.drop() }
    }
  }
  return { app, store, person, call, create, sessionsOf, settled, cleanup }
}

it("answers every bot route with 401 and saves nothing when nobody is signed in", async t => {
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: "test-proxy-secret-32-characters-long", MOYAI_TEMPORAL_ENABLED: "false",
  })
  const { app, store, close } = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(close)
  const routes: [Method, string, object?][] = [
    ["GET", "/api/bots"], ["GET", "/api/bots?scope=mine"], ["GET", "/api/bots/bot-1"], ["GET", "/api/bots/bot-1/activity"],
    ["GET", "/api/people?q=al"], ["GET", "/api/sharing-groups"],
    ["POST", "/api/bots", { name: "Reviewer" }], ["PATCH", "/api/bots/bot-1", { name: "Renamed" }], ["DELETE", "/api/bots/bot-1"],
    ["GET", "/api/bots/bot-1/secrets"], ["PUT", "/api/bots/bot-1/secrets", { name: "API_KEY", value: "made-up-value" }],
    ["POST", "/api/bots/bot-1/chat"], ["POST", "/api/bots/bot-1/delegate", { prompt: "Review" }],
  ]
  for (const [method, url, payload] of routes) {
    assert.equal((await app.inject({ method, url, payload })).statusCode, 401, `${method} ${url}`)
  }
  assert.deepEqual(await botStore(store).listBots(), [])
  assert.deepEqual(await store.listSessions(), [])
})

// One server per backend. Every test signs in as people of its own, so tests share no bots or sessions.
for (const backend of ["memory", "postgres"]) describe(`bot routes (${backend})`, { skip: backend === "postgres" && !databaseUrl }, () => {
  let server: Awaited<ReturnType<typeof serve>>
  before(async () => { server = await serve(backend) })
  after(() => server.cleanup())

  it("creates a bot owned by the caller with the default settings and reads back what it answered", async () => {
    const { store, person, call } = server
    const owner = person("owner")
    const before = Date.now()
    const created = await call(owner, "POST", "/api/bots", { name: "  Reviewer  ", ...settings })
    assert.equal(created.statusCode, 201)
    const { bot } = created.json()
    assert.match(bot.id, /^bot-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.equal(bot.createdAt, bot.updatedAt)
    assert.ok(Date.parse(bot.createdAt) >= before && Date.parse(bot.createdAt) <= Date.now())
    const { id, createdAt, updatedAt, ...rest } = bot
    assert.deepEqual(rest, {
      name: "Reviewer", description: "", avatarIcon: "moyai", avatarColor: "original", systemPrompt: "", ownerId: owner.id,
      visibility: "private", mcpAccess: [], ...settings, blueprintId: "portable-default", maxChildSessions: 5, githubIdentity: "app", enabled: true,
    })
    // The store may fill in more columns, but never changes one the route answered with.
    assert.partialDeepStrictEqual(await botStore(store).getBot(id), bot)
    const read = await call(owner, "GET", `/api/bots/${id}`)
    assert.equal(read.statusCode, 200)
    assert.partialDeepStrictEqual(read.json().bot, bot)
    const mine = (await call(owner, "GET", "/api/bots?scope=mine")).json()
    assert.deepEqual(Object.keys(mine), ["bots"])
    assert.equal(mine.bots.length, 1)
    assert.partialDeepStrictEqual(mine.bots[0], bot)
  })

  it("keeps the settings a new bot was given instead of the defaults", async () => {
    const { person, call, create } = server
    const owner = person("owner")
    const chosen = {
      name: "Scout", description: "Watches releases", avatarIcon: "owl", systemPrompt: "Report regressions.", maxChildSessions: 0,
      githubIdentity: "owner", enabled: false, mcpAccess: [{ serverId: "notion", tools: ["notion-search"] }],
    }
    const bot = await create(owner, chosen)
    assert.partialDeepStrictEqual(bot, { ...chosen, ...settings, ownerId: owner.id })
    assert.partialDeepStrictEqual((await call(owner, "GET", `/api/bots/${bot.id}`)).json().bot, chosen)
  })

  it("shows a private bot to its owner only, in lists and by id", async () => {
    const { person, call, create } = server
    const [owner, other] = [person("owner"), person("other")]
    const [first, second] = [await create(owner, { name: "First" }), await create(owner, { name: "Second" })]
    const ids = async (as: AuthUser, query = "") => {
      const listed = await call(as, "GET", "/api/bots" + query)
      assert.equal(listed.statusCode, 200)
      return (listed.json().bots as Bot[]).map(bot => bot.id)
    }
    assert.deepEqual((await ids(owner, "?scope=mine")).sort(), [first.id, second.id].sort())
    for (const id of [first.id, second.id]) assert.ok((await ids(owner)).includes(id))
    assert.equal(typeof (await call(owner, "GET", "/api/bots")).json().canShareWithTeam, "boolean")
    assert.deepEqual(await ids(other, "?scope=mine"), [])
    for (const id of await ids(other)) assert.ok(![first.id, second.id].includes(id))
    const hidden = await call(other, "GET", `/api/bots/${first.id}`)
    assert.deepEqual([hidden.statusCode, hidden.json()], [404, notFound])
    const missing = await call(owner, "GET", `/api/bots/bot-${randomUUID()}`)
    assert.deepEqual([missing.statusCode, missing.json()], [404, notFound])
  })

  it("refuses an unknown sandbox on create and on update without saving anything", async () => {
    const { store, person, call, create } = server
    const owner = person("owner")
    const refused = await call(owner, "POST", "/api/bots", { name: "Reviewer", ...settings, blueprintId: "no-such-sandbox" })
    assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "Unknown sandbox 'no-such-sandbox'." }])
    assert.deepEqual((await call(owner, "GET", "/api/bots?scope=mine")).json().bots, [])
    const bot = await create(owner)
    const saved = await botStore(store).getBot(bot.id)
    const changed = await call(owner, "PATCH", `/api/bots/${bot.id}`, { name: "Renamed", blueprintId: "no-such-sandbox" })
    assert.deepEqual([changed.statusCode, changed.json()], [400, { error: "Unknown sandbox 'no-such-sandbox'." }])
    assert.deepEqual(await botStore(store).getBot(bot.id), saved)
  })

  it("saves an owner's edit under a newer version and leaves the bot's identity alone", async () => {
    const { store, person, call, create } = server
    const [owner, other] = [person("owner"), person("other")]
    const bot = await create(owner)
    const path = `/api/bots/${bot.id}`
    const edit = { name: "Renamed", description: "New job", systemPrompt: "Check migrations.", maxChildSessions: 2, modelId: "other-model", schedulePaused: true }
    const saved = await call(owner, "PATCH", path, edit)
    assert.equal(saved.statusCode, 200)
    const updated = saved.json().bot
    assert.partialDeepStrictEqual(updated, { ...edit, id: bot.id, ownerId: owner.id, createdAt: bot.createdAt, harnessId: bot.harnessId, visibility: "private", enabled: true })
    assert.ok(updated.updatedAt > bot.updatedAt, "every save gets a later version, even within the same millisecond")
    assert.partialDeepStrictEqual(await botStore(store).getBot(bot.id), { ...edit, updatedAt: updated.updatedAt, createdAt: bot.createdAt, ownerId: owner.id })
    assert.partialDeepStrictEqual((await call(owner, "GET", path)).json().bot, updated)
    // An edit that changes nothing still saves a new version.
    const again = (await call(owner, "PATCH", path, {})).json().bot
    assert.ok(again.updatedAt > updated.updatedAt)
    assert.partialDeepStrictEqual(again, { ...updated, updatedAt: again.updatedAt })

    // A save made from an older copy is refused and changes nothing.
    const stale = await call(owner, "PATCH", path, { name: "From an old tab", expectedUpdatedAt: bot.updatedAt })
    assert.deepEqual([stale.statusCode, stale.json()], [409, { error: "This bot changed while you were editing. Review the latest version, then save again." }])
    assert.equal((await call(owner, "PATCH", path, { name: "Current tab", expectedUpdatedAt: again.updatedAt })).statusCode, 200)

    // Someone who cannot use the bot gets the same answer as for a bot that does not exist.
    for (const [as, url] of [[other, path], [owner, `/api/bots/bot-${randomUUID()}`]] as const) {
      const refused = await call(as, "PATCH", url, { name: "Taken over" })
      assert.deepEqual([refused.statusCode, refused.json()], [404, notFound])
    }
    assert.equal((await botStore(store).getBot(bot.id))?.name, "Current tab")
  })

  it("deletes a bot for its owner only, and only once no chat or automation uses it", async () => {
    const { store, person, call, create, sessionsOf } = server
    const [owner, other] = [person("owner"), person("other")]
    const bot = await create(owner)
    const keep = await create(owner, { name: "Bystander" })
    const path = `/api/bots/${bot.id}`
    const inUse = { error: "This bot is still used by a chat, task, or automation. Remove those links before deleting it." }
    for (const [as, url] of [[other, path], [owner, `/api/bots/bot-${randomUUID()}`]] as const) {
      const refused = await call(as, "DELETE", url)
      assert.deepEqual([refused.statusCode, refused.json()], [404, notFound])
    }

    const opened = await call(owner, "POST", `${path}/chat`)
    assert.equal(opened.statusCode, 200)
    const chat = opened.json().session as Session
    let refused = await call(owner, "DELETE", path)
    assert.deepEqual([refused.statusCode, refused.json()], [409, inUse])
    assert.equal(await store.deleteSession(chat.id), true)

    const now = new Date().toISOString()
    const automation = AutomationSchema.parse({
      id: `auto-${randomUUID()}`, name: "Nightly", ownerId: owner.id, botId: bot.id, triggerType: "cron", prompt: "work", createdAt: now, updatedAt: now,
    })
    await store.upsertAutomation(automation)
    refused = await call(owner, "DELETE", path)
    assert.deepEqual([refused.statusCode, refused.json()], [409, inUse])
    assert.ok(await botStore(store).getBot(bot.id), "a refused delete keeps the bot")
    await store.deleteAutomation(automation.id)

    const deleted = await call(owner, "DELETE", path)
    assert.deepEqual([deleted.statusCode, deleted.json()], [200, { ok: true }])
    assert.equal(await botStore(store).getBot(bot.id), null)
    assert.equal((await call(owner, "GET", path)).statusCode, 404)
    assert.deepEqual((await call(owner, "GET", "/api/bots?scope=mine")).json().bots.map((listed: Bot) => listed.id), [keep.id])
    const twice = await call(owner, "DELETE", path)
    assert.deepEqual([twice.statusCode, twice.json()], [404, notFound])
    for (const action of ["chat", "delegate"]) {
      const gone = await call(owner, "POST", `${path}/${action}`, { prompt: "Review" })
      assert.deepEqual([gone.statusCode, gone.json()], [404, notFound])
    }
    assert.deepEqual(await sessionsOf(owner), [])
  })

  it("opens one chat per person for a bot, on the bot's own settings", async () => {
    const { person, call, create, sessionsOf } = server
    const owner = person("owner")
    const bot = await create(owner, { name: "Scout" })
    const open = async () => {
      const opened = await call(owner, "POST", `/api/bots/${bot.id}/chat`)
      assert.equal(opened.statusCode, 200)
      assert.deepEqual(Object.keys(opened.json()), ["session"])
      return opened.json().session as Session
    }
    const chat = await open()
    assert.partialDeepStrictEqual(chat, {
      title: "Scout", userId: owner.id, botId: bot.id, isBotChat: true, parentSessionId: null, ...settings, blueprintId: "portable-default",
    })
    assert.ok(!chat.taskKey)
    assert.equal((await open()).id, chat.id)
    assert.deepEqual((await sessionsOf(owner)).map(session => session.id), [chat.id])

    assert.equal((await call(owner, "PATCH", `/api/bots/${bot.id}`, { enabled: false })).statusCode, 200)
    for (const action of ["chat", "delegate"]) {
      const disabled = await call(owner, "POST", `/api/bots/${bot.id}/${action}`, { prompt: "Review" })
      assert.deepEqual([disabled.statusCode, disabled.json()], [400, { error: "This bot is disabled. Enable it before starting a session." }])
    }
    assert.equal((await sessionsOf(owner)).length, 1)
  })

  it("starts a delegated task as a child session of the bot's chat and answers a retry with the same task", async () => {
    const { store, person, call, create, sessionsOf, settled } = server
    const [owner, other] = [person("owner"), person("other")]
    const bot = await create(owner, { name: "Scout" })
    const delegate = (payload: object, as = owner) => call(as, "POST", `/api/bots/${bot.id}/delegate`, payload)

    const hidden = await delegate({ prompt: "Review" }, other)
    assert.deepEqual([hidden.statusCode, hidden.json()], [404, notFound])
    assert.deepEqual(await sessionsOf(owner), [])

    const started = await delegate({ prompt: "  Review PR 941 and list the affected files  ", operationKey: "review-941" })
    assert.equal(started.statusCode, 201, started.body)
    const { session, run, ...extra } = started.json()
    assert.deepEqual(extra, { deduplicated: false })
    assert.partialDeepStrictEqual(session, {
      title: "Scout: Review PR 941 and list the affected files", userId: owner.id, botId: bot.id, automationId: null,
      ...settings, blueprintId: "portable-default",
    })
    assert.ok(!session.isBotChat)
    assert.partialDeepStrictEqual(run, {
      sessionId: session.id, operationKey: session.taskKey, prompt: "Review PR 941 and list the affected files",
      initiatorUserId: owner.id, initiatorSource: "web", ...settings,
    })
    assert.match(session.taskKey, /^[0-9a-f]{64}$/)

    // With no parent named, the task reports to the owner's chat with the bot, opened for it if needed.
    const chat = await store.getSession(session.parentSessionId)
    assert.partialDeepStrictEqual(chat, { userId: owner.id, botId: bot.id, isBotChat: true, title: "Scout", parentSessionId: null })
    assert.equal((await call(owner, "POST", `/api/bots/${bot.id}/chat`)).json().session.id, chat!.id)
    assert.deepEqual((await sessionsOf(owner)).map(row => row.id).sort(), [chat!.id, session.id].sort())
    assert.deepEqual((await store.getSession(session.id))?.taskKey, session.taskKey)

    // The same request again is the same task, not a second one.
    const retried = await delegate({ prompt: "Review PR 941 and list the affected files", operationKey: "review-941" })
    assert.equal(retried.statusCode, 200, retried.body)
    assert.partialDeepStrictEqual(retried.json(), { deduplicated: true, session: { id: session.id }, run: { id: run.id } })
    const reused = await delegate({ prompt: "Something else entirely", operationKey: "review-941" })
    assert.deepEqual([reused.statusCode, reused.json()], [409, { error: "Task key already used for a different request." }])
    assert.equal((await sessionsOf(owner)).length, 2)

    // The chat hears about the task when it starts and when it ends.
    const reports = async () => (await store.listEvents(chat!.id)).filter(event => event.kind === "task_started" || event.kind === "task_result")
    for (let retry = 0; retry < 400 && (await reports()).length < 2; retry++) await delay(10)
    assert.deepEqual((await reports()).map(event => [event.kind, event.payload.taskId]), [["task_started", session.id], ["task_result", session.id]])
    // The task belongs to the bot: it shows as the bot's work and keeps the bot from being deleted.
    await settled()
    const activity = (await call(owner, "GET", `/api/bots/${bot.id}/activity`)).json()
    assert.equal(activity.workCount, 1)
    assert.partialDeepStrictEqual(activity.work, [{ id: session.id, title: session.title, status: "failed" }])
    assert.deepEqual(activity.pendingApprovals, [])
    assert.equal((await call(owner, "DELETE", `/api/bots/${bot.id}`)).statusCode, 409)
  })

  it("answers 429 and starts nothing when the bot has no background task slot", async () => {
    const { person, call, create, sessionsOf } = server
    const owner = person("owner")
    const bot = await create(owner, { maxChildSessions: 0 })
    const refused = await call(owner, "POST", `/api/bots/${bot.id}/delegate`, { prompt: "Review" })
    assert.deepEqual([refused.statusCode, refused.json()], [429, { error: "This bot has reached its background task limit." }])
    assert.deepEqual(await sessionsOf(owner), [])
    for (const payload of [{}, { prompt: "   " }]) {
      const empty = await call(owner, "POST", `/api/bots/${bot.id}/delegate`, payload)
      assert.equal(empty.statusCode, 400)
    }
    const blank = await call(owner, "POST", `/api/bots/${bot.id}/delegate`, { prompt: "   " })
    assert.deepEqual(blank.json(), { error: "Enter a task for this bot." })
  })

  it("answers an empty work page for a bot with no work and refuses a page outside the limits", async () => {
    const { person, call, create } = server
    const [owner, other] = [person("owner"), person("other")]
    const bot = await create(owner)
    const path = `/api/bots/${bot.id}/activity`
    const empty = await call(owner, "GET", path)
    assert.deepEqual([empty.statusCode, empty.json()], [200, { work: [], workCount: 0, pendingApprovals: [] }])
    for (const query of ["?limit=0", "?limit=101", "?offset=-1", "?limit=many"]) {
      const refused = await call(owner, "GET", path + query)
      assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "Invalid work page." }], query)
    }
    const hidden = await call(other, "GET", path)
    assert.deepEqual([hidden.statusCode, hidden.json()], [404, notFound])
  })
})
