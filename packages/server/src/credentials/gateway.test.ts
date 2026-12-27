import assert from "node:assert/strict"
import { test } from "node:test"
import { AutomationSchema, BotSchema, RunSchema, SessionSchema, type Bot, type Run, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { ActingFor, AgentSessions } from "../gateway/agent-sessions.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import type { DelegatedGatewayLogin } from "../gateway/login.js"
import { GatewayCredentials } from "./gateway.js"

const now = new Date().toISOString()
const allTools: Bot["mcpAccess"] = "all"
const pickedTools: Bot["mcpAccess"] = [{ serverId: "files", tools: ["files-read"] }]

/** Alice owns an automation and a bot that she shares. LiteLLM lets everyone use one service, unless `refusal` is set. */
async function setup({ mcpAccess, refusal }: { mcpAccess?: Bot["mcpAccess"]; refusal?: number } = {}) {
  const store = new MemoryStore()
  for (const id of ["alice", "bob"]) {
    await store.createUser({
      id, email: `${id}@example.test`, name: id, role: "member", teamId: "team-1",
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
    })
  }
  await store.upsertAutomation(AutomationSchema.parse({
    id: "nightly", name: "Nightly", ownerId: "alice", triggerType: "cron", cronExpression: "0 9 * * *", prompt: "work", createdAt: now, updatedAt: now,
  }))
  const bot = BotSchema.parse({ id: "11111111-1111-4111-8111-111111111111", ownerId: "alice", name: "Helper", visibility: "organization", mcpAccess, createdAt: now, updatedAt: now })
  await store.upsertBot(bot)

  const askedAs: (string | undefined)[] = []
  const login = {
    publicUrl: "http://moyai.example.test",
    seal: (purpose: string) => purpose,
    account: async (id: string) => ({ revision: "1", user: { id, email: `${id}@example.test`, name: id, role: "member", teamId: "team-1" } }),
  } as unknown as DelegatedGatewayLogin
  const agentSessions = {
    services: async (_run: Run, acting: ActingFor) => {
      if (refusal) throw Object.assign(new Error("refused"), { statusCode: refusal })
      askedAs.push(acting.email)
      return [{ name: "stripe", type: "http", url: "https://api.stripe.test", extra_hosts: [], allow: [], how_to_use: "", status: "ready" }]
    },
  } as unknown as AgentSessions
  const credentials = new GatewayCredentials(store, new LiteLLMGateway(loadConfig({}), login, undefined, undefined, agentSessions))

  const turn = async (session: Partial<Session>, run: Partial<Run>, tools: boolean, mcp?: Parameters<GatewayCredentials["forTurn"]>[6]) => {
    const saved = await store.createSession(SessionSchema.parse({
      id: "session", userId: "alice", teamId: "team-1", title: "Work", harnessId: "codex", modelId: "model", blueprintId: "portable", sandboxId: "sandbox", writerEpoch: 1,
      status: "running", createdAt: now, updatedAt: now, lastActiveAt: now, ...session,
    }))
    const started = await store.createRun(RunSchema.parse({
      id: "run", sessionId: saved.id, operationKey: "turn-1", status: "running", prompt: "work", harnessId: "codex", modelId: "model", sandboxId: "sandbox", writerEpoch: 1,
      initiatorUserId: "alice", initiatorSource: "web", traceId: null, error: null, startedAt: now, finishedAt: null, ...run,
    }))
    return credentials.forTurn(started, saved, "", tools, undefined, undefined, mcp)
  }
  return { turn, askedAs, botId: bot.id }
}

const automation = { initiatorSource: "automation" } as const
const task = { automationId: "nightly", taskKey: "turn-1" }

test("a run gets services whenever it gets the person's connectors, whoever started it", async t => {
  await t.test("a chat", async () => {
    const { turn, askedAs } = await setup()
    assert.equal((await turn({}, {}, true)).gatewayServices?.available[0]?.name, "stripe")
    assert.deepEqual(askedAs, ["alice@example.test"])
  })
  await t.test("an automation, as the person who made it", async () => {
    const { turn, askedAs } = await setup()
    assert.equal((await turn(task, automation, true, "task")).gatewayServices?.available[0]?.name, "stripe")
    assert.deepEqual(askedAs, ["alice@example.test"])
  })
  await t.test("a child session", async () => {
    const { turn } = await setup()
    assert.ok((await turn({ parentSessionId: "parent" }, {}, false, "inherited")).gatewayServices)
  })
  for (const mcpAccess of [undefined, allTools]) {
    await t.test(`a bot with ${mcpAccess ?? "default"} tools, in its owner's chat`, async () => {
      const { turn, botId } = await setup({ mcpAccess })
      assert.ok((await turn({ botId, isBotChat: true }, {}, true)).gatewayServices)
    })
    await t.test(`a bot with ${mcpAccess ?? "default"} tools, in an automation`, async () => {
      const { turn, botId } = await setup({ mcpAccess })
      assert.ok((await turn({ ...task, botId }, automation, false, "task")).gatewayServices)
    })
  }
})

test("a run without the person's connectors gets no services", async t => {
  await t.test("a later turn of an automation's session", async () => {
    const { turn } = await setup()
    assert.equal((await turn(task, { ...automation, operationKey: "wake" }, false)).gatewayServices, undefined)
  })
  await t.test("a teammate's chat with a shared bot", async () => {
    const { turn, botId } = await setup()
    assert.equal((await turn({ botId, isBotChat: true, userId: "bob" }, { initiatorUserId: "bob" }, false)).gatewayServices, undefined)
  })
})

test("a bot whose owner picked its tools gets no services", async () => {
  const chat = await setup({ mcpAccess: pickedTools })
  const inChat = await chat.turn({ botId: chat.botId, isBotChat: true }, {}, true)
  assert.ok(inChat.gatewayMcpToken)
  assert.equal(inChat.gatewayServices, undefined)

  const scheduled = await setup({ mcpAccess: pickedTools })
  const inAutomation = await scheduled.turn({ ...task, botId: scheduled.botId }, automation, false, "task")
  assert.ok(inAutomation.gatewayMcpToken)
  assert.equal(inAutomation.gatewayServices, undefined)
})

test("an automation still runs when LiteLLM refuses its creator, and fails when LiteLLM is down", async () => {
  const refused = await (await setup({ refusal: 403 })).turn(task, automation, true, "task")
  assert.ok(refused.gatewayApiKey && refused.gatewayMcpToken)
  assert.equal(refused.gatewayServices, undefined)
  await assert.rejects((await setup({ refusal: 502 })).turn(task, automation, true, "task"), /refused/)
})
