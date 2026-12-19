import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { BotSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { WarmEndpointPoolProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { botContext, ownerBotTurn } from "./tasks.js"

it("grants owner bot context to the owner's bot thread and its tasks only", async () => {
  const store = new MemoryStore()
  await store.init()
  const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local" })
  const sessions = new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
    createCheckpointStorage(config), new LiteLLMGateway(config))
  const owner = randomUUID()
  const other = randomUUID()
  const now = new Date().toISOString()
  const bot = BotSchema.parse({ id: randomUUID(), ownerId: owner, name: "What If", createdAt: now, updatedAt: now })
  await store.upsertBot(bot)

  // A managed-bot Slack thread: a bot session that is neither a chat nor a task.
  const thread = await sessions.createSession({ userId: owner, botId: bot.id })
  const context = await botContext(store, thread)
  assert.equal(context?.personal, false)
  assert.equal(context?.ownerThread, true)
  assert.equal(ownerBotTurn(context, owner), true)
  assert.equal(ownerBotTurn(context, other), false)
  assert.equal(ownerBotTurn(context, null), false)

  // A worker the thread starts inherits owner context through the task chain.
  const { harnessId, blueprintId, modelId } = thread
  const worker = await sessions.prepareBotChild(thread, bot, { harnessId, blueprintId, modelId, title: "Worker" })
  const workerContext = await botContext(store, worker)
  assert.equal(workerContext?.personal, false)
  assert.equal(workerContext?.ownerThread, true)
  assert.equal(ownerBotTurn(workerContext, owner), true)

  // A bot session nested under another session is not an owner thread.
  const nested = await sessions.createSession({ userId: owner, botId: bot.id, parentSessionId: thread.id })
  assert.equal(await botContext(store, nested), undefined)

  // A disabled bot grants nothing.
  await store.upsertBot({ ...bot, enabled: false, updatedAt: new Date(Date.now() + 1000).toISOString() })
  assert.equal(await botContext(store, thread), undefined)

  // Private chats keep their existing personal context.
  await store.upsertBot(bot)
  const chat = await sessions.createSession({ userId: owner, botId: bot.id, isBotChat: true })
  const chatContext = await botContext(store, chat)
  assert.equal(chatContext?.personal, true)
  assert.equal(chatContext?.ownerThread, false)
  assert.equal(ownerBotTurn(chatContext, owner), true)
  await store.close()
})
