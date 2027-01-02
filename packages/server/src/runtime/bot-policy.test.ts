import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { describe, it } from "node:test"
import { AutomationSchema, BotSchema, RunSchema, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { BotPolicy, type BotSessionKind } from "./bot-policy.js"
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
  const bot = BotSchema.parse({
    id: randomUUID(), ownerId: owner, name: "What If", visibility: "organization", createdAt: now, updatedAt: now,
  })
  await botStore(store).upsertBot(bot)
  const automation = AutomationSchema.parse({ id: "automation-1", name: "Nightly", ownerId: owner, botId: bot.id, triggerType: "cron", prompt: "work", createdAt: now, updatedAt: now })
  await store.upsertAutomation(automation)
  const base = await sessions.createSession({ userId: owner, botId: bot.id })
  const session = async (overrides: Partial<Session>) =>
    store.createSession({ ...base, id: `sess-${randomUUID()}`, ...overrides })
  /** The automation's admitted run, as it is recorded when it starts. */
  const start = async (taskKey: string, facts: object | null = { othersWork: false }) => {
    const on = await session({ taskKey, automationId: automation.id })
    await store.createRun(RunSchema.parse({ id: `run-${taskKey}`, sessionId: on.id, operationKey: taskKey, status: "running", prompt: "work", harnessId: "h", modelId: "m", writerEpoch: 1, initiatorUserId: owner, initiatorSource: "automation", startedAt: now }))
    if (facts) await store.appendEvent(on.id, `run-${taskKey}`, "user_message", { text: "work", ...facts })
    return on
  }
  return { store, sessions, bot, automation, base, session, start }
}

describe("BotPolicy", () => {
  it("classifies each kind of bot session", async () => {
    const { store, base, session } = await setup()
    const chat = await session({ isBotChat: true })
    const sharedChat = await session({ isBotChat: true, userId: teammate })
    const automationTask = await session({ taskKey: "auto", automationId: "automation-1" })
    const plain = await session({ botId: null })
    const webParent = await session({ botId: null, isBotChat: false })
    const cases: [string, Session, BotSessionKind][] = [
      ["owner's private chat", chat, "private-chat"],
      ["owner's managed-bot thread", base, "owner-thread"],
      ["worker under the owner's thread", await session({ taskKey: "t1", parentSessionId: base.id }), "owner-thread"],
      ["worker under the owner's chat", await session({ taskKey: "t2", parentSessionId: chat.id }), "private-chat"],
      ["teammate's chat with a shared bot", sharedChat, "shared-chat"],
      ["automation task", automationTask, "automation"],
      ["task delegated from a non-bot session", await session({ taskKey: "t3", parentSessionId: webParent.id }), "delegated"],
    ]
    for (const [name, value, kind] of cases) {
      assert.equal((await BotPolicy.load(store, value))?.kind, kind, name)
    }
    assert.equal(await BotPolicy.load(store, plain), undefined, "session without a bot")
  })

  it("refuses bot context it cannot trust", async () => {
    const { store, bot, base, session } = await setup()
    const cases: [string, Session][] = [
      ["bot session nested under another session", await session({ parentSessionId: base.id })],
      ["bot session tied to an automation without a task", await session({ automationId: "automation-1" })],
      ["non-chat bot session opened by a teammate", await session({ userId: teammate })],
    ]
    for (const [name, value] of cases) assert.equal(await BotPolicy.load(store, value), undefined, name)
    await botStore(store).upsertBot({ ...bot, enabled: false, updatedAt: new Date(Date.now() + 1000).toISOString() })
    assert.equal(await BotPolicy.load(store, base), undefined, "disabled bot")
  })

  it("grants each kind only what the table allows", async () => {
    const { store, base, session, start } = await setup()
    const load = async (value: Session) => (await BotPolicy.load(store, value))!
    const chat = await load(await session({ isBotChat: true }))
    const thread = await load(base)
    const shared = await load(await session({ isBotChat: true, userId: teammate }))
    const automation = await load(await start("auto"))
    const grants = (policy: BotPolicy, principal: string | null) => ({
      tools: policy.canUseTools(principal),
      models: policy.canCallModels(principal),
      mcp: policy.canUseMcp(principal),
      taskMcp: policy.canUseMcp(principal, true),
      delegate: policy.canDelegateOwnerAccess(principal),
      mode: policy.taskMcpMode(principal),
      images: policy.canGenerateImages,
      manage: policy.canManageGateway,
      lookup: policy.canSearchSessions,
      slack: policy.canUseSlackTools(principal),
      slackAsBot: policy.canUseSlackToolsAsBot(principal),
      testServices: policy.allowsTestServices,
      crossBot: policy.canDelegateAcrossBots,
      wake: policy.keepsOwnerAccessOnScheduledWake,
      secrets: policy.canHoldSecrets(principal),
      taskSecrets: policy.canHoldSecrets(principal, true),
    })
    const none = { secrets: false, taskSecrets: false, tools: false, models: false, mcp: false, taskMcp: false, delegate: false, mode: "task" }
    assert.deepEqual(grants(chat, owner), {
      tools: true, models: true, mcp: true, taskMcp: true, delegate: false, mode: "task", images: true, manage: true, lookup: true, slack: true, slackAsBot: false, testServices: true, crossBot: true, wake: true, secrets: true, taskSecrets: false,
    })
    assert.deepEqual(grants(thread, owner), {
      tools: true, models: true, mcp: true, taskMcp: true, delegate: true, mode: "owner-task", images: false, manage: false, lookup: false, slack: true, slackAsBot: false, testServices: false, crossBot: true, wake: true, secrets: true, taskSecrets: false,
    })
    assert.deepEqual(grants(automation, owner), { ...none, taskMcp: true, taskSecrets: true, images: false, manage: false, lookup: false, slack: false, slackAsBot: true, testServices: true, crossBot: true, wake: false })
    assert.deepEqual(grants(shared, teammate), { ...none, images: false, manage: false, lookup: false, slack: false, slackAsBot: false, testServices: false, crossBot: false, wake: false })
    // The owner's task from outside the bot's own chats keeps its secrets out, however it was admitted.
    const outside = await session({ botId: null })
    const delegated = await load(await session({ taskKey: "outside", parentSessionId: outside.id }))
    assert.equal(delegated.canHoldSecrets(owner, true), false)
    // A different or missing principal never gets the owner's grants.
    for (const policy of [chat, thread, automation]) {
      for (const principal of [teammate, null]) {
        const { images, manage, lookup, slack, slackAsBot, testServices, crossBot, wake, ...rest } = grants(policy, principal)
        assert.deepEqual(rest, none)
        // Slack checks the person separately; only the private chat keeps its pre-policy rule here.
        assert.equal(slack, policy === chat)
        // The bot's own Slack app serves only its owner's automation task turn.
        assert.equal(slackAsBot, false)
      }
    }
  })

  it("keeps work someone else wrote for a bot's automation inside that bot", async () => {
    const { store, bot, automation, session, start } = await setup()
    const task = await start("auto", { othersWork: true })
    const mine = await start("mine")
    const child = await session({ taskKey: "child", parentSessionId: task.id })
    const chat = await session({ isBotChat: true })
    const crosses = async () => Promise.all([task, child, mine, chat].map(async on => {
      const policy = await BotPolicy.load(store, on)
      return [policy?.lentOut, policy?.canDelegateAcrossBots]
    }))
    const inside = [[true, false], [true, false], [false, true], [false, true]]
    assert.deepEqual(await crosses(), inside)
    // The owner taking the automation back, someone changing it or deleting it says nothing about a run already going.
    await store.upsertAutomation({ ...automation, editedBy: teammate })
    assert.deepEqual(await crosses(), inside)
    await store.deleteAutomation(automation.id)
    assert.deepEqual(await crosses(), inside)
    // Its own record keeps a task inside even once the run that started it is deleted.
    await store.createRun(RunSchema.parse({ ...(await store.findRunByOperationKey(task.id, "auto")), id: "run-child", sessionId: child.id, operationKey: "child" }))
    await store.appendEvent(child.id, "run-child", "user_message", { text: "work", othersWork: true })
    await store.deleteSession(task.id)
    assert.equal((await BotPolicy.load(store, child))?.lentOut, true)
    const again = await start("again", { othersWork: true })
    assert.deepEqual(await Promise.all([again, mine].map(async on => {
      const policy = await BotPolicy.load(store, on)
      return [bot.id, "another-bot", undefined].map(id => policy?.canUseGatewayFor(id))
    })), [[true, false, false], [true, true, true]])
    await botStore(store).upsertBot({ ...bot, mcpAccess: "all" })
    assert.deepEqual((await BotPolicy.load(store, again))?.mcpSelection, [], "a bot widened meanwhile lends it nothing more")
    assert.equal((await BotPolicy.load(store, mine))?.mcpSelection, "all")
  })

  it("won't carry someone else's work into a session without the bot", async () => {
    const { store, sessions, start } = await setup()
    const move = async (on: Session) => {
      await store.updateRun(`run-${on.taskKey}`, { status: "completed", finishedAt: new Date().toISOString() })
      return sessions.switchHarness({ sessionId: (await store.updateSession(on.id, { status: "idle" }))!.id, userId: owner, harnessId: "codex" })
    }
    await assert.rejects(move(await start("theirs", { othersWork: true })), { statusCode: 409, message: /Someone else wrote the work/ })
    const mine = await start("own")
    assert.equal((await move(mine)).linkedFromSessionId, mine.id)
  })

  it("treats an automation's run as someone else's when its start can't say", async () => {
    const { store, automation, session, start } = await setup()
    const lent = async (on: Session) => (await BotPolicy.load(store, on))?.lentOut
    assert.equal(await lent(await session({ taskKey: "no-run", automationId: automation.id })), true)
    assert.equal(await lent(await start("no-start", null)), true)
    // An older server started this one, so the automation answers.
    const unsaid = await start("unsaid", {})
    assert.equal(await lent(unsaid), false)
    await store.upsertAutomation({ ...automation, editedBy: teammate })
    assert.equal(await lent(unsaid), true)
  })

  it("lends only a bot whose connectors and GitHub identity its owner picked", () => {
    const tools = [{ serverId: "notion", tools: ["notion-search"] }]
    for (const mcpAccess of [tools, []]) assert.equal(BotPolicy.lends({ mcpAccess, githubIdentity: "app" }), true)
    for (const settings of [{ mcpAccess: "all", githubIdentity: "app" }, { githubIdentity: "app" }, { mcpAccess: tools, githubIdentity: "owner" }, { mcpAccess: tools }] as const) {
      assert.equal(BotPolicy.lends(settings as Parameters<typeof BotPolicy.lends>[0]), false)
    }
  })

  it("withholds issued credentials that the relay would refuse", async () => {
    const { store, base, session } = await setup()
    const access = { gatewayApiKey: "key", gatewayImageToken: "images", skills: { token: "skills", management: "manage" } }
    const thread = (await BotPolicy.load(store, base))!
    assert.deepEqual(thread.withholdUnusable(access), {
      gatewayApiKey: "key", gatewayImageToken: undefined, skills: { token: "skills", management: undefined },
    })
    const chat = (await BotPolicy.load(store, await session({ isBotChat: true })))!
    assert.deepEqual(chat.withholdUnusable(access), access)
  })
})
