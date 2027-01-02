// Characterization tests for how BotPolicy reads a bot and its task chain from the store,
// written before bot storage moves into its own store slice (#2114). They complement
// bot-policy.test.ts, which covers what each kind of session is granted.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { describe, it } from "node:test"
import { AutomationSchema, BotSchema, RunSchema, type Bot, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { BotPolicy } from "./bot-policy.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { WarmEndpointPoolProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { botStore } from "../plugins/bots/store.js"

const owner = "owner"
const teammate = "teammate"

async function setup() {
  const store = new MemoryStore()
  await store.init()
  const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local" })
  const sessions = new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
    createCheckpointStorage(config), new LiteLLMGateway(config))
  const now = new Date().toISOString()
  const addBot = (overrides: Partial<Bot> = {}) => botStore(store).upsertBot(BotSchema.parse({
    id: randomUUID(), ownerId: owner, name: "Scout", visibility: "organization", createdAt: now, updatedAt: now, ...overrides,
  }))
  const bot = await addBot()
  const base = await sessions.createSession({ userId: owner, botId: bot.id })
  const session = (overrides: Partial<Session>) => store.createSession({ ...base, id: `sess-${randomUUID()}`, ...overrides })
  const load = (on: Session) => BotPolicy.load(store, on)
  return { store, bot, addBot, base, session, load, now }
}

describe("BotPolicy task chains and bot lookups", () => {
  it("gives a task another of the owner's bots handed over its origin's kind, without this bot's secrets", async () => {
    const { bot, addBot, session, load } = await setup()
    const specialist = await addBot({ name: "Specialist" })
    const chat = await session({ isBotChat: true })
    const handed = await load(await session({ botId: specialist.id, taskKey: "handed", parentSessionId: chat.id }))
    assert.equal(handed?.kind, "private-chat")
    assert.equal(handed?.bot.id, specialist.id)
    assert.equal(handed?.canUseTools(owner), true)
    assert.equal(handed?.canHoldSecrets(owner), false)
    // The same bot's own worker under the same chat keeps them.
    const own = await load(await session({ botId: bot.id, taskKey: "own", parentSessionId: chat.id }))
    assert.deepEqual([own?.kind, own?.canHoldSecrets(owner)], ["private-chat", true])
    // One bot anywhere up the chain is enough to withhold them further down.
    const worker = await session({ botId: specialist.id, taskKey: "worker", parentSessionId: chat.id })
    const below = await load(await session({ botId: specialist.id, taskKey: "below", parentSessionId: worker.id }))
    assert.deepEqual([below?.kind, below?.canHoldSecrets(owner)], ["private-chat", false])
  })

  it("stops a task chain at a parent it cannot trust and treats the task as delegated", async () => {
    const { store, addBot, session, load } = await setup()
    const disabled = await addBot({ name: "Retired", enabled: false })
    const theirs = await addBot({ name: "Theirs", ownerId: teammate })
    const cases: [string, Partial<Session>][] = [
      ["a parent that belongs to someone else", { isBotChat: true, userId: teammate }],
      ["a parent in another team", { isBotChat: true, teamId: "another-team" }],
      ["a parent without a bot", { botId: null }],
      ["a parent whose bot is disabled", { isBotChat: true, botId: disabled.id }],
      ["a parent whose bot the owner does not own", { isBotChat: true, botId: theirs.id }],
    ]
    for (const [name, parent] of cases) {
      const task = await session({ taskKey: `task-${randomUUID()}`, parentSessionId: (await session(parent)).id })
      const policy = await load(task)
      assert.equal(policy?.kind, "delegated", name)
      assert.deepEqual([policy?.canUseTools(owner), policy?.canHoldSecrets(owner), policy?.canDelegateAcrossBots], [false, false, false], name)
    }
    const orphan = await session({ taskKey: "orphan", parentSessionId: "sess-deleted" })
    assert.equal((await load(orphan))?.kind, "delegated", "a parent that no longer exists")
    assert.equal(await store.getSession("sess-deleted"), null)
  })

  it("gives no authority to a task chain that loops back on itself", async () => {
    const { store, session, load } = await setup()
    const first = await session({ taskKey: "first" })
    const second = await session({ taskKey: "second", parentSessionId: first.id })
    await store.updateSession(first.id, { parentSessionId: second.id })
    assert.equal(await load((await store.getSession(second.id))!), undefined)
    assert.equal(await load((await store.getSession(first.id))!), undefined)
  })

  it("follows the saved bot: a deleted, disabled or no longer shared bot ends the session's authority", async () => {
    const { store, bot, base, session, load } = await setup()
    const chat = await session({ isBotChat: true })
    const shared = await session({ isBotChat: true, userId: teammate })
    const kinds = async () => Promise.all([base, chat, shared].map(async on => (await load(on))?.kind))
    assert.deepEqual(await kinds(), ["owner-thread", "private-chat", "shared-chat"])
    // The owner keeps a bot they stopped sharing. The teammate's chat loses it.
    await botStore(store).upsertBot({ ...bot, visibility: "private" })
    assert.deepEqual(await kinds(), ["owner-thread", "private-chat", undefined])
    await botStore(store).upsertBot({ ...bot, enabled: false })
    assert.deepEqual(await kinds(), [undefined, undefined, undefined])
    await botStore(store).upsertBot(bot)
    assert.deepEqual(await kinds(), ["owner-thread", "private-chat", "shared-chat"])
    await botStore(store).deleteBot(bot.id)
    assert.deepEqual(await kinds(), [undefined, undefined, undefined])
  })

  it("runs a teammate's chat on the text members saved and the owner's chat on the owner's own", async () => {
    const { store, bot, session, load } = await setup()
    const edit = { name: "Edited", description: "By a member", avatarIcon: bot.avatarIcon, avatarColor: bot.avatarColor, systemPrompt: "Member text", updatedAt: new Date().toISOString() }
    await botStore(store).upsertBot({ ...bot, systemPrompt: "Owner text", visibility: "public", workspaceEdit: edit })
    const mine = await load(await session({ isBotChat: true }))
    const theirs = await load(await session({ isBotChat: true, userId: teammate }))
    assert.deepEqual([mine?.kind, mine?.bot.name, mine?.bot.systemPrompt], ["private-chat", "Scout", "Owner text"])
    assert.deepEqual([theirs?.kind, theirs?.bot.name, theirs?.bot.systemPrompt], ["shared-chat", "Edited", "Member text"])
    assert.equal(theirs?.bot.id, bot.id)
    // A bot that members may only chat with never runs a member's text.
    await botStore(store).upsertBot({ ...bot, systemPrompt: "Owner text", visibility: "organization", workspaceEdit: edit })
    assert.equal((await load(await session({ isBotChat: true, userId: teammate })))?.bot.systemPrompt, "Owner text")
  })

  it("lets a session see all of the owner's bots unless someone else wrote the work it began with", async () => {
    const { store, bot, base, session, now } = await setup()
    const automation = AutomationSchema.parse({ id: "automation-1", name: "Nightly", ownerId: owner, botId: bot.id, triggerType: "cron", prompt: "work", createdAt: now, updatedAt: now })
    await store.upsertAutomation(automation)
    const start = async (taskKey: string, othersWork: boolean) => {
      const on = await session({ taskKey, automationId: automation.id })
      await store.createRun(RunSchema.parse({ id: `run-${taskKey}`, sessionId: on.id, operationKey: taskKey, status: "running", prompt: "work", harnessId: "h", modelId: "m", writerEpoch: 1, initiatorUserId: owner, initiatorSource: "automation", startedAt: now }))
      await store.appendEvent(on.id, `run-${taskKey}`, "user_message", { text: "work", othersWork })
      return on
    }
    const sees = async (on: Session) => {
      const inSight = await BotPolicy.botsInSight(store, on)
      return [bot.id, "another-bot", null].map(id => inSight(id))
    }
    const lent = await start("lent", true)
    assert.deepEqual(await sees(lent), [true, false, false])
    assert.deepEqual(await sees(await session({ taskKey: "child", parentSessionId: lent.id })), [true, false, false], "and so does the work it starts")
    assert.deepEqual(await sees(await start("mine", false)), [true, true, true])
    assert.deepEqual(await sees(base), [true, true, true])
    assert.deepEqual(await sees(await session({ isBotChat: true })), [true, true, true])
    assert.deepEqual(await sees(await session({ botId: null })), [true, true, true], "a session without a bot")
  })
})
