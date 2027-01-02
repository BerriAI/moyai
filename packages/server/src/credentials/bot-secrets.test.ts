import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test } from "node:test"
import { AutomationSchema, BotSchema, RunSchema, SessionSchema, type Run, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { CredentialBroker } from "./broker.js"
import { githubPrincipal, runPrincipal } from "./grants.js"
import { botStore } from "../plugins/bots/store.js"

const botSecret = "made-up-bot-value"
const ownerSecret = "made-up-owner-value"
const teammateSecret = "made-up-teammate-value"
const now = new Date().toISOString()

async function fixture(authMode = "accounts") {
  const store = new MemoryStore()
  const config = loadConfig({ MOYAI_AUTH_MODE: authMode, MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url") })
  const broker = new CredentialBroker(config, store, {} as never, {} as never)
  for (const id of ["owner", "teammate"]) {
    await store.createUser({
      id, email: `${id}@example.test`, name: id, role: "member", teamId: "team-1",
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
    })
  }
  const bot = await botStore(store).upsertBot(BotSchema.parse({ id: "bot-1", name: "Reporter", ownerId: "owner", visibility: "organization", createdAt: now, updatedAt: now }))
  const automation = await store.upsertAutomation(AutomationSchema.parse({
    id: "auto-1", name: "Nightly", ownerId: "owner", botId: bot.id, triggerType: "cron", cronExpression: "0 9 * * *",
    prompt: "report", createdAt: now, updatedAt: now,
  }))
  assert.ok(automation)
  await broker.botSecrets.change(bot.id, "API_KEY", botSecret)
  await broker.personalSecrets.change("owner", "MINE", ownerSecret)
  await broker.personalSecrets.change("teammate", "THEIRS", teammateSecret)
  let count = 0
  const session = (overrides: Partial<Session>) => store.createSession(SessionSchema.parse({
    id: `session-${++count}`, userId: "owner", teamId: "team-1", botId: bot.id, title: "Work", harnessId: "codex", modelId: "model",
    blueprintId: "portable", sandboxId: "sandbox", writerEpoch: 1, status: "running", createdAt: now, updatedAt: now, lastActiveAt: now, ...overrides,
  }))
  const run = async (on: Session, overrides: Partial<Run> = {}, start: Record<string, unknown> = {}) => {
    const id = `run-${++count}`
    const saved = await store.createRun(RunSchema.parse({
      id, sessionId: on.id, operationKey: id, status: "running", prompt: "work", harnessId: "codex", modelId: "model",
      sandboxId: "sandbox", writerEpoch: 1, initiatorUserId: on.userId, initiatorSource: "web",
      traceId: null, error: null, startedAt: now, finishedAt: null, ...overrides,
    }))
    await store.appendEvent(on.id, id, "user_message", { text: "work", ...start })
    return saved
  }
  const bundle = (on: Session, turn: Run) => broker.turnBundle(on, turn, "codex",
    { promptPrefix: "", workspaceFiles: {}, env: {}, repositories: [] } as never, { gatewayApiKey: "", gatewayBaseUrl: "https://gateway.example" }, undefined, undefined)
  const held = async (on: Session, turn: Run) => (await bundle(on, turn)).credentials.personalSecrets
  const task = async (key = `task-${++count}`) => {
    const on = await session({ automationId: automation.id, taskKey: key })
    return { on, turn: await run(on, { operationKey: key, initiatorSource: "automation" }, { background: true }) }
  }
  return { store, broker, bot, automation, session, run, bundle, held, task }
}

test("a bot's automation run holds the bot's secrets, redacted, and none of its owner's", async () => {
  const { bundle, task } = await fixture()
  const { on, turn } = await task()
  const { credentials, redactions } = await bundle(on, turn)
  assert.deepEqual(credentials.personalSecrets, { API_KEY: botSecret })
  assert.ok(redactions.includes(botSecret))
})

test("the owner's own chats with the bot hold its secrets, which win over the owner's of the same name", async () => {
  const { broker, session, run, bundle, held } = await fixture()
  const chat = await session({ isBotChat: true })
  const thread = await session({})
  for (const on of [chat, thread]) {
    assert.deepEqual(await held(on, await run(on)), { API_KEY: botSecret, MINE: ownerSecret })
  }
  await broker.personalSecrets.change("owner", "API_KEY", "made-up-hidden-value")
  const { credentials, redactions } = await bundle(chat, await run(chat))
  assert.equal(credentials.personalSecrets.API_KEY, botSecret)
  assert.ok(redactions.includes(botSecret) && redactions.includes("made-up-hidden-value"), "an earlier turn may have left the other value behind")
})

test("nobody else's turn holds a bot's secrets", async () => {
  const { store, broker, bot, session, run, held, task } = await fixture()
  const sharedChat = await session({ userId: "teammate", isBotChat: true })
  assert.deepEqual(await held(sharedChat, await run(sharedChat)), { THEIRS: teammateSecret }, "a teammate's chat with a shared bot")

  const thread = await session({})
  assert.deepEqual(await held(thread, await run(thread, { initiatorUserId: "teammate", initiatorSource: "slack" })), { THEIRS: teammateSecret }, "a teammate in the owner's thread")
  assert.deepEqual(await held(thread, await run(thread, { initiatorUserId: null, initiatorSource: "system" })), {}, "an automatic turn")

  const parent = await session({ userId: "teammate", botId: null })
  const delegated = await session({ userId: "teammate", parentSessionId: parent.id, taskKey: "delegated" })
  assert.deepEqual(await held(delegated, await run(delegated, { operationKey: "delegated" })), { THEIRS: teammateSecret }, "a task another person delegated")
  const plain = await session({ botId: null })
  const ownersTask = await session({ parentSessionId: plain.id, taskKey: "from-elsewhere" })
  assert.equal((await held(ownersTask, await run(ownersTask, { operationKey: "from-elsewhere" }))).API_KEY, undefined, "a task from outside the owner's chats with it")

  const chat = await session({ isBotChat: true })
  await botStore(store).upsertBot({ ...bot, id: "bot-2", name: "Deployer" })
  await broker.botSecrets.change("bot-2", "DEPLOY_KEY", "made-up-other-bot-value")
  for (const from of [chat, thread]) {
    const handed = await session({ botId: "bot-2", parentSessionId: from.id, taskKey: `handed-${from.id}` })
    assert.deepEqual(await held(handed, await run(handed, { operationKey: `handed-${from.id}` })), { MINE: ownerSecret }, "a task another of the owner's bots handed over")
    const back = await session({ parentSessionId: handed.id, taskKey: `back-${from.id}` })
    assert.deepEqual(await held(back, await run(back, { operationKey: `back-${from.id}` })), { MINE: ownerSecret }, "a task the other bot hands back")
    const delegated = await session({ parentSessionId: from.id, taskKey: `delegated-${from.id}` })
    assert.deepEqual(await held(delegated, await run(delegated, { operationKey: `delegated-${from.id}`, initiatorSource: "delegation" })), {}, "a task recorded for the owner without acting as them")
    const same = await session({ parentSessionId: from.id, taskKey: `same-${from.id}` })
    assert.equal((await held(same, await run(same, { operationKey: `same-${from.id}` }))).API_KEY, botSecret, "a task the owner's own chat with it started")
  }
  const worker = await session({ parentSessionId: chat.id, taskKey: "worker" })
  const inherited = await run(worker, { operationKey: "worker" }, { background: true, taskOrigin: { delegateMcp: true } })
  assert.deepEqual(await held(worker, inherited), {}, "a background task that holds only connector access")

  const { on } = await task()
  for (const later of [
    await run(on, { initiatorSource: "automation" }),
    await run(on, { initiatorSource: "system", initiatorUserId: null }),
    await run(on, { initiatorSource: "web" }),
  ]) assert.equal((await held(on, later)).API_KEY, undefined, "a later wake or result turn in an automation session")
  const child = await session({ parentSessionId: on.id, taskKey: "child" })
  assert.deepEqual(await held(child, await run(child, { operationKey: "child", initiatorSource: "delegation" })), {}, "a task the automation run started")
})

test("a run whose automation, bot or owner stopped being valid holds nothing", async () => {
  const { store, bot, automation, session, run, held, task } = await fixture()
  const { on, turn } = await task()
  const check = async (expected: object, why: string) => assert.deepEqual(await held(on, turn), expected, why)
  await check({ API_KEY: botSecret }, "valid")

  await store.upsertAutomation({ ...automation, ownerId: "teammate" })
  await check({}, "the automation runs as someone else")
  await store.upsertAutomation({ ...automation, botId: null })
  await check({}, "the automation no longer runs this bot")
  await store.upsertAutomation(automation)

  await botStore(store).upsertBot({ ...bot, enabled: false })
  await check({}, "the bot is archived")
  await botStore(store).upsertBot({ ...bot, ownerId: "teammate" })
  await check({}, "the bot belongs to someone else")
  await botStore(store).upsertBot(bot)

  const chat = await session({ isBotChat: true })
  const timer = await run(chat, {}, { background: true, interactive: true })
  assert.equal((await held(chat, timer)).API_KEY, botSecret)
  await store.updateUser("owner", { disabled: true })
  await check({}, "the owner is disabled")
  assert.equal((await held(chat, timer)).API_KEY, undefined, "a saved timer outlasts the owner's account")
  await store.updateUser("owner", { disabled: false })
  await check({ API_KEY: botSecret }, "valid again")
  await store.deleteUser("teammate")
  await store.deleteUser("owner")
  await check({}, "the owner is gone")
  assert.equal((await held(chat, timer)).API_KEY, undefined, "even once nobody is left in the directory")
  await store.deleteAutomation(automation.id)
  await check({}, "the automation is gone")
})

test("a run whose work someone else wrote holds the bot's secrets, and its owner's reply there holds none of their own", async () => {
  const { store, broker, bot, automation, session, run, held } = await fixture()
  for (const othersWork of [true, false]) {
    const key = `task-${othersWork}`
    const on = await session({ automationId: automation.id, taskKey: key })
    const turn = await run(on, { operationKey: key, initiatorSource: "automation" }, { background: true, ownerSchedule: true, othersWork })
    assert.deepEqual(await held(on, turn), { API_KEY: botSecret })
    const reply = await run(on)
    assert.equal(await runPrincipal(store, reply), othersWork ? null : "owner")
    await botStore(store).upsertBot({ ...bot, enabled: false })
    assert.equal(await runPrincipal(store, reply), othersWork ? null : "owner", "the same while its bot is archived")
    await botStore(store).upsertBot(bot)
    assert.deepEqual(await held(on, reply), othersWork ? {} : { MINE: ownerSecret })
    assert.deepEqual(await broker.submittedSecrets(reply), [ownerSecret, botSecret], "a turn that began with them stays covered")
    await botStore(store).upsertBot({ ...bot, githubIdentity: "owner" })
    assert.equal(await githubPrincipal(store, turn), othersWork ? null : "owner", "nor their GitHub, had they switched the bot to it since")
  }
})

test("a deployment without accounts still gives the owner's chat its bot's secrets", async () => {
  const { store, session, run, held } = await fixture("dev")
  for (const id of ["owner", "teammate"]) await store.deleteUser(id)
  const chat = await session({ isBotChat: true })
  assert.equal((await held(chat, await run(chat))).API_KEY, botSecret)
})

test("a turn picked up after a restart redacts the bot's secrets even once they would be withheld", async () => {
  const { store, broker, automation, session, run, task } = await fixture()
  const { turn } = await task()
  await store.deleteAutomation(automation.id)
  assert.deepEqual(await broker.submittedSecrets(turn), [ownerSecret, botSecret])
  // Without a bot the run held its owner's own secrets, even if someone has taken the automation over since.
  await store.upsertAutomation({ ...automation, botId: null, ownerId: "teammate" })
  const own = await session({ botId: null, automationId: automation.id, taskKey: "own" })
  assert.deepEqual(await broker.submittedSecrets(await run(own, { operationKey: "own", initiatorSource: "automation" })), [ownerSecret])
  const chat = await session({ isBotChat: true })
  assert.deepEqual(await broker.submittedSecrets(await run(chat)), [ownerSecret, botSecret])
  const theirs = await session({ isBotChat: true, userId: "teammate" })
  assert.deepEqual(await broker.submittedSecrets(await run(theirs)), [teammateSecret])
})
