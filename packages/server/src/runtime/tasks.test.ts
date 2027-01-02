import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { describe, it } from "node:test"
import { AutomationSchema, BotSchema, type Run, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { WarmEndpointPoolProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { admitTask } from "./tasks.js"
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
  const bot = (ownerId: string) => BotSchema.parse({
    id: randomUUID(), ownerId, name: "Bot", createdAt: now, updatedAt: now,
  })
  const author = bot(owner)
  const specialist = bot(owner)
  await botStore(store).upsertBot(author)
  await botStore(store).upsertBot(specialist)
  const base = await sessions.createSession({ userId: owner, botId: author.id })
  const session = (overrides: Partial<Session>) =>
    store.createSession({ ...base, id: `sess-${randomUUID()}`, ...overrides })
  const run = async (sessionId: string, overrides: Partial<Run> = {}) => store.createRun({
    id: `run-${randomUUID()}`, sessionId, operationKey: `op-${randomUUID()}`, status: "running",
    prompt: "p", harnessId: base.harnessId, modelId: base.modelId, sandboxId: null, writerEpoch: 1,
    traceId: null, error: null, startedAt: now, finishedAt: null, ...overrides,
  } as Run)
  return { store, author, specialist, base, session, run }
}

describe("admitTask cross-bot delegation", () => {
  it("admits delegation to another owned bot from the owner's own contexts", async () => {
    const { store, author, specialist, base, session, run } = await setup()
    const now = new Date().toISOString()
    const automation = AutomationSchema.parse({ id: "automation-1", name: "Nightly", ownerId: owner, botId: author.id, triggerType: "cron", prompt: "work", createdAt: now, updatedAt: now })
    await store.upsertAutomation(automation)
    const own = await session({ automationId: automation.id })
    const opening = await run(own.id)
    Object.assign(own, await store.updateSession(own.id, { taskKey: opening.operationKey }))
    await store.appendEvent(own.id, opening.id, "user_message", { text: "work", othersWork: false })
    const parents = [
      base, // owner's thread
      await session({ isBotChat: true }), // owner's private chat
      own, // automation task
      await session({ taskKey: "t1", parentSessionId: base.id }), // worker under the owner's thread
    ]
    for (const parent of parents) {
      const live = await run(parent.id)
      assert.equal(await admitTask(store, {
        userId: owner, bot: specialist, parentSessionId: parent.id, parentRunId: live.id, prompt: "go",
      }), "admitted", `parent ${parent.taskKey ?? (parent.isBotChat ? "chat" : "thread")}`)
      // Same-bot delegation stays allowed too.
      assert.equal(await admitTask(store, {
        userId: owner, bot: author, parentSessionId: parent.id, parentRunId: live.id, prompt: "go",
      }), "admitted")
    }
    // Once someone else wrote the automation's work, it stays with its own bot.
    const lent = await session({ automationId: automation.id })
    const live = await run(lent.id)
    await store.updateSession(lent.id, { taskKey: live.operationKey })
    await store.appendEvent(lent.id, live.id, "user_message", { text: "work", othersWork: true })
    const input = { userId: owner, parentSessionId: lent.id, parentRunId: live.id, prompt: "go" }
    await assert.rejects(() => admitTask(store, { ...input, bot: specialist }), { statusCode: 409 })
    assert.equal(await admitTask(store, { ...input, bot: author }), "admitted")
  })

  it("refuses cross-bot delegation from shared or foreign contexts, or without a live turn", async () => {
    const { store, author, specialist, base, session, run } = await setup()
    const refused = async (input: Parameters<typeof admitTask>[1], statusCode = 409) =>
      assert.rejects(() => admitTask(store, input), (error: Error & { statusCode?: number }) => {
        assert.equal(error.statusCode, statusCode)
        return true
      })
    // A teammate chatting with the shared bot can only use their own bots, and
    // even then the shared chat may not route work across bots.
    const now = new Date().toISOString()
    const theirs = BotSchema.parse({ id: randomUUID(), ownerId: teammate, name: "Theirs", createdAt: now, updatedAt: now })
    await botStore(store).upsertBot(theirs)
    await botStore(store).upsertBot({ ...author, visibility: "organization", updatedAt: author.updatedAt })
    const sharedChat = await session({ isBotChat: true, userId: teammate })
    await refused({
      userId: teammate, bot: theirs, parentSessionId: sharedChat.id,
      parentRunId: (await run(sharedChat.id)).id, prompt: "go",
    })
    // A task chain that started outside the owner's bot contexts is "delegated".
    const webParent = await session({ botId: null })
    const delegated = await session({ taskKey: "t2", parentSessionId: webParent.id })
    await refused({
      userId: owner, bot: specialist, parentSessionId: delegated.id,
      parentRunId: (await run(delegated.id)).id, prompt: "go",
    })
    // Delegation from a bot thread always needs the live originating turn.
    await refused({ userId: owner, bot: specialist, parentSessionId: base.id, prompt: "go" }, 403)
    // A bot with no task capacity cannot be delegated from.
    const capped = BotSchema.parse({ ...author, id: randomUUID(), maxChildSessions: 0 })
    await botStore(store).upsertBot(capped)
    const cappedThread = await session({ botId: capped.id })
    await refused({
      userId: owner, bot: specialist, parentSessionId: cappedThread.id,
      parentRunId: (await run(cappedThread.id)).id, prompt: "go",
    })
  })
})
