// Characterization tests for bot storage, written before it moves into its own store
// slice (#2114). They go through the public Store interface only, on both backends.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it, type TestContext } from "node:test"
import pg from "pg"
import { AutomationSchema, BotSchema, SessionSchema, type Bot, type Session } from "@moyai/shared"
import { MemoryStore, PostgresStore, type Store } from "./store.js"
import { botStore } from "../plugins/bots/store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

// Every setting spelled out, so neither backend has a default left to fill in.
function fullBot(overrides: Partial<Bot> = {}): Bot {
  return BotSchema.parse({
    id: `bot-${randomUUID()}`,
    name: "Reviewer",
    description: "Reviews pull requests",
    avatarIcon: "owl",
    avatarColor: "original",
    ownerId: `owner-${randomUUID()}`,
    visibility: "groups",
    sharedTeamIds: ["team-a", "team-b"],
    sharedOrganizationId: null,
    chatGuests: [{ userId: "guest", email: "guest@example.test" }],
    workspaceEdit: null,
    incognito: false,
    mcpAccess: [{ serverId: "notion", tools: ["notion-search"] }],
    harnessId: "codex",
    blueprintId: "portable-default",
    modelId: "selected-model",
    systemPrompt: "Find concrete bugs.",
    maxChildSessions: 3,
    githubIdentity: "app",
    schedulePaused: false,
    enabled: true,
    createdAt: "2026-03-04T05:06:07.008Z",
    updatedAt: "2026-03-04T05:06:07.008Z",
    ...overrides,
  })
}

async function open(backend: string, t: TestContext) {
  const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 4 }) : undefined
  const store: Store = pool ? new PostgresStore(pool) : new MemoryStore()
  const made = { bots: new Set<string>(), sessions: new Set<string>(), automations: new Set<string>() }
  t.after(async () => {
    try {
      for (const id of made.sessions) await store.deleteSession(id)
      for (const id of made.automations) await store.deleteAutomation(id)
      for (const id of made.bots) await botStore(store).deleteBot(id)
    } finally { await store.close() }
  })
  await store.init()
  const save = async (bot: Bot) => {
    made.bots.add(bot.id)
    return botStore(store).upsertBot(bot)
  }
  const session = async (bot: Bot, overrides: Partial<Session> = {}) => {
    const now = new Date().toISOString()
    const created = await store.createSession(SessionSchema.parse({
      id: `sess-${randomUUID()}`, title: "Work", userId: bot.ownerId, botId: bot.id, harnessId: "h", blueprintId: "b", modelId: "m",
      createdAt: now, updatedAt: now, lastActiveAt: now, ...overrides,
    }))
    made.sessions.add(created.id)
    return created
  }
  const listed = async (ids: string[]) => (await botStore(store).listBots()).filter(bot => ids.includes(bot.id))
  return { store, made, save, session, listed }
}

for (const backend of ["memory", "postgres"]) {
  const options = { skip: backend === "postgres" && !databaseUrl }

  it(`reads a saved bot back with every setting unchanged, by id and in the list (${backend})`, options, async t => {
    const { store, save, listed } = await open(backend, t)
    const bot = fullBot()
    assert.equal(await botStore(store).getBot(bot.id), null, "unknown before it is saved")
    assert.deepEqual(await save(bot), bot, "the save answers with the bot it was given")
    assert.deepEqual(await botStore(store).getBot(bot.id), bot)
    assert.deepEqual(await listed([bot.id]), [bot])
    assert.equal(await botStore(store).getBot(`bot-${randomUUID()}`), null)
  })

  it(`keeps a bot's edited workspace text, organization share and empty connector list (${backend})`, options, async t => {
    const { store, save } = await open(backend, t)
    const bot = fullBot({
      visibility: "groups_edit", sharedTeamIds: [], sharedOrganizationId: "org-1", chatGuests: [], mcpAccess: [],
      workspaceEdit: { name: "Edited", description: "By a member", avatarIcon: "fox", avatarColor: "original", systemPrompt: "Member text", updatedAt: "2026-03-05T00:00:00.000Z" },
      incognito: true, schedulePaused: true, enabled: false, maxChildSessions: 0, githubIdentity: "owner",
    })
    await save(bot)
    assert.deepEqual(await botStore(store).getBot(bot.id), bot)
  })

  it(`reads a bot saved without a visibility or connector choice as private with all connectors (${backend})`, options, async t => {
    const { store, save } = await open(backend, t)
    const { visibility: _visibility, mcpAccess: _mcpAccess, githubIdentity: _githubIdentity, ...unset } = fullBot()
    await save(unset)
    const read = await botStore(store).getBot(unset.id)
    assert.equal(read?.visibility, "private")
    assert.equal(read?.mcpAccess, "all")
    // Only a bot whose owner picked the Moyai GitHub App is ever lent to other people's work.
    assert.notEqual(read?.githubIdentity, "app")
  })

  it(`replaces every setting of a saved bot on the next save and keeps a single bot (${backend})`, options, async t => {
    const { store, save, listed } = await open(backend, t)
    const bot = await save(fullBot())
    // Every setting a save may change differs from the first save, including the ones that are cleared.
    const changed: Bot = {
      ...bot, name: "Renamed", description: "", avatarIcon: "fox", avatarColor: "violet", visibility: "groups_edit", sharedTeamIds: [],
      sharedOrganizationId: "org-1", chatGuests: [], mcpAccess: "all", harnessId: "claude-code", blueprintId: "other-sandbox",
      modelId: "other-model", systemPrompt: "New text", maxChildSessions: 9, githubIdentity: "owner", schedulePaused: true, enabled: false,
      incognito: true, updatedAt: "2026-03-04T05:06:08.009Z",
      workspaceEdit: { name: "Edited", description: "By a member", avatarIcon: "owl", avatarColor: "original", systemPrompt: "Member text", updatedAt: "2026-03-04T05:06:08.000Z" },
    }
    for (const key of Object.keys(bot) as (keyof Bot)[]) {
      if (!["id", "ownerId", "createdAt"].includes(key)) assert.notDeepEqual(changed[key], bot[key], key)
    }
    assert.deepEqual(await save(changed), changed)
    assert.deepEqual(await botStore(store).getBot(bot.id), changed)
    assert.deepEqual(await listed([bot.id]), [changed])
    // And back again, so a setting that was set is cleared too.
    const restored = { ...bot, updatedAt: "2026-03-04T05:06:09.010Z" }
    await save(restored)
    assert.deepEqual(await botStore(store).getBot(bot.id), restored)
    assert.deepEqual(await listed([bot.id]), [restored])
  })

  it(`deletes a bot once and then no longer reads or lists it (${backend})`, options, async t => {
    const { store, save, listed } = await open(backend, t)
    const [bot, other] = [await save(fullBot()), await save(fullBot())]
    assert.equal(await botStore(store).deleteBot(bot.id), true)
    assert.equal(await botStore(store).deleteBot(bot.id), false, "already gone")
    assert.equal(await botStore(store).deleteBot(`bot-${randomUUID()}`), false, "never existed")
    assert.equal(await botStore(store).getBot(bot.id), null)
    assert.deepEqual(await listed([bot.id, other.id]), [other], "other bots stay")
  })

  it(`counts a bot as in use only while a chat, a task or an automation points at it (${backend})`, options, async t => {
    const { store, made, save, session } = await open(backend, t)
    const [bot, bystander] = [await save(fullBot()), await save(fullBot())]
    const inUse = () => botStore(store).botInUse(bot.id)
    assert.equal(await inUse(), false)
    assert.equal(await botStore(store).botInUse(`bot-${randomUUID()}`), false, "a bot that does not exist")

    // A session the owner opened for the bot that is neither its chat nor a task.
    await session(bot)
    assert.equal(await inUse(), false)

    const chat = await session(bot, { isBotChat: true })
    assert.equal(await inUse(), true)
    await store.deleteSession(chat.id)
    assert.equal(await inUse(), false)

    const task = await session(bot, { taskKey: `task-${randomUUID()}` })
    assert.equal(await inUse(), true)
    await store.deleteSession(task.id)
    assert.equal(await inUse(), false)

    const now = new Date().toISOString()
    const automation = AutomationSchema.parse({
      id: `auto-${randomUUID()}`, name: "Nightly", ownerId: bot.ownerId, botId: bot.id, triggerType: "cron", prompt: "work", createdAt: now, updatedAt: now,
    })
    made.automations.add(automation.id)
    await store.upsertAutomation(automation)
    assert.equal(await inUse(), true)
    assert.equal(await botStore(store).botInUse(bystander.id), false, "another bot is not in use because of it")
    await store.deleteAutomation(automation.id)
    assert.equal(await inUse(), false)
  })

  it(`reads, saves, checks and deletes bots inside the bot lock on the same data (${backend})`, options, async t => {
    const { store, save, session } = await open(backend, t)
    const bot = await save(fullBot())
    const renamed = { ...bot, name: "Inside", updatedAt: "2026-03-04T05:06:09.000Z" }
    const seen = await store.withTaskLock(bot.id, null, async tx => {
      const before = await botStore(tx).getBot(bot.id)
      await botStore(tx).upsertBot(renamed)
      return { before, after: await botStore(tx).getBot(bot.id), inUse: await botStore(tx).botInUse(bot.id) }
    })
    assert.deepEqual(seen, { before: bot, after: renamed, inUse: false }, "the lock answers with what its callback returned")
    assert.deepEqual(await botStore(store).getBot(bot.id), renamed, "and the save is there after it")

    const chat = await session(bot, { isBotChat: true })
    assert.equal(await store.withTaskLock(bot.id, null, tx => botStore(tx).botInUse(bot.id)), true)
    await store.deleteSession(chat.id)
    assert.equal(await store.withTaskLock(bot.id, null, tx => botStore(tx).deleteBot(bot.id)), true)
    assert.equal(await botStore(store).getBot(bot.id), null)
    assert.equal(await store.withTaskLock(bot.id, null, tx => botStore(tx).getBot(bot.id)), null, "locking a bot that is gone still runs")
  })

  it(`passes a failure inside the bot lock to the caller and stays usable (${backend})`, options, async t => {
    const { store, save } = await open(backend, t)
    const bot = await save(fullBot())
    const refusal = Object.assign(new Error("Only the bot owner can change these settings."), { statusCode: 403 })
    await assert.rejects(store.withTaskLock(bot.id, null, async () => { throw refusal }), refusal)
    assert.deepEqual(await store.withTaskLock(bot.id, null, tx => botStore(tx).getBot(bot.id)), bot)
  })

  it(`applies concurrent read-then-save edits under the bot lock one after another (${backend})`, options, async t => {
    const { store, save } = await open(backend, t)
    const bot = await save(fullBot({ maxChildSessions: 0 }))
    const bump = () => store.withTaskLock(bot.id, null, async tx => {
      const current = (await botStore(tx).getBot(bot.id))!
      // Give the other edits time to read the same value if the lock did not hold them back.
      await new Promise(resolve => setTimeout(resolve, 10))
      await botStore(tx).upsertBot({ ...current, maxChildSessions: current.maxChildSessions + 1 })
    })
    await Promise.all([bump(), bump(), bump()])
    assert.equal((await botStore(store).getBot(bot.id))?.maxChildSessions, 3)
  })
}

it("undoes a bot save made inside a bot lock that then fails (postgres)", { skip: !databaseUrl }, async t => {
  const { store, save } = await open("postgres", t)
  const bot = await save(fullBot())
  await assert.rejects(store.withTaskLock(bot.id, null, async tx => {
    await botStore(tx).upsertBot({ ...bot, name: "Never saved" })
    throw new Error("refused after the save")
  }), /refused after the save/)
  assert.deepEqual(await botStore(store).getBot(bot.id), bot)
})

it("keeps a bot's owner and creation time when it is saved again (postgres)", { skip: !databaseUrl }, async t => {
  const { store, save } = await open("postgres", t)
  const bot = await save(fullBot())
  await save({ ...bot, name: "Renamed", ownerId: "someone-else", createdAt: "2027-01-01T00:00:00.000Z" })
  assert.deepEqual(await botStore(store).getBot(bot.id), { ...bot, name: "Renamed" })
})

it("lists bots most recently changed first (postgres)", { skip: !databaseUrl }, async t => {
  const { save, listed } = await open("postgres", t)
  const at = (second: number) => `2026-03-04T05:06:0${second}.000Z`
  const [first, second, third] = [
    await save(fullBot({ updatedAt: at(1) })), await save(fullBot({ updatedAt: at(2) })), await save(fullBot({ updatedAt: at(3) })),
  ]
  const ids = [first.id, second.id, third.id]
  assert.deepEqual((await listed(ids)).map(bot => bot.id), [third.id, second.id, first.id])
  await save({ ...first, updatedAt: at(4) })
  assert.deepEqual((await listed(ids)).map(bot => bot.id), [first.id, third.id, second.id])
})

it("lists bots in the order they were first saved (memory)", async t => {
  const { save, listed } = await open("memory", t)
  const at = (second: number) => `2026-03-04T05:06:0${second}.000Z`
  const [first, second, third] = [
    await save(fullBot({ updatedAt: at(3) })), await save(fullBot({ updatedAt: at(2) })), await save(fullBot({ updatedAt: at(1) })),
  ]
  const ids = [first.id, second.id, third.id]
  assert.deepEqual((await listed(ids)).map(bot => bot.id), ids)
  await save({ ...first, updatedAt: at(4) })
  assert.deepEqual((await listed(ids)).map(bot => bot.id), ids, "a later save keeps its place")
})
