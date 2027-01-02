import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { AutomationSchema, BotSchema, type RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { createSandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { taskFollowupPrefix, wakePrefix } from "./tasks.js"
import { botStore } from "../plugins/bots/store.js"

async function fixture(t: TestContext) {
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_SESSION_SECRET: randomUUID(),
  })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async (sessionId: string) => ({
    endpoint: "http://runner.test", sandboxId: sessionId, fromWarmPool: false, profile: "portable" as const,
  }))
  const requests = new Map<string, RunnerTurnRequest>()
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/activity")) return Response.json({ canRelease: true })
    if (url.endsWith("/checkpoint") || url.endsWith("/reset")) return Response.json({ ok: true })
    assert.equal(url, "http://runner.test/turns")
    const request = JSON.parse(String(init?.body)) as RunnerTurnRequest
    requests.set(request.runId, request)
    return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
  })
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config))
  async function submitted(runId: string) {
    for (let attempt = 0; attempt < 400 && !(await store.getRun(runId))?.finishedAt; attempt++) await delay(5)
    const run = await store.getRun(runId)
    assert.equal(run?.status, "completed", run?.error ?? undefined)
    const request = requests.get(runId)
    assert.ok(request, "the admitted turn must reach the runner")
    return request
  }
  async function createSession(overrides: Partial<Parameters<SessionOrchestrator["createSession"]>[0]> = {}) {
    return sessions.createSession({ userId: "owner", harnessId: "codex", ...overrides })
  }
  return { store, sessions, createSession, submitted }
}

test("direct owner messages sent through the web/CLI admission path can use the local computer", async t => {
  const { sessions, createSession, submitted } = await fixture(t)
  const session = await createSession()
  // Both clients POST to the sessions message route, which uses startWebTurn.
  const started = await sessions.startWebTurn({
    sessionId: session.id, userId: "owner", prompt: "Use my browser", userAuthored: true,
    operationKey: randomUUID(), interactive: true, initiator: { source: "web", userId: "owner" },
  })
  assert.ok(started)
  const request = await submitted(started.run.id)
  assert.equal(request.localComputer, true)
  assert.ok(request.computerKey)
})

test("an eligible owner turn still needs a harness that supports computer use", async t => {
  const { sessions, createSession, submitted } = await fixture(t)
  const session = await createSession({ harnessId: "hermes" })
  const { run } = await sessions.startTurn({
    sessionId: session.id, userId: "owner", prompt: "Use my browser", interactive: true,
    initiator: { source: "web", userId: "owner" },
  })
  const request = await submitted(run.id)
  assert.equal(request.harness.capabilities.supportsComputerUse, false)
  assert.equal(request.localComputer, true, "the flag describes the turn's principal, not its harness")
  assert.equal(request.computerKey, undefined, "the runner requires both eligibility and the computer grant")
})

test("other participants and chat surfaces keep ordinary tools without local desktop access", async t => {
  const { sessions, createSession, submitted } = await fixture(t)
  const session = await createSession()
  for (const [userId, source] of [["participant", "web"], ["owner", "slack"]] as const) {
    const { run } = await sessions.startTurn({
      sessionId: session.id, userId, prompt: "Use the browser", interactive: true,
      initiator: { source, userId },
    })
    const request = await submitted(run.id)
    assert.ok(request.computerKey, "the generic computer grant must not authorize the host desktop")
    assert.equal(request.localComputer, false)
  }
})

test("background and agent-started child turns cannot inherit local desktop access", async t => {
  const { sessions, createSession, submitted } = await fixture(t)
  const parent = await createSession()
  const child = await createSession({ parentSessionId: parent.id })
  const scenarios: Array<Partial<Parameters<SessionOrchestrator["startTurn"]>[0]>> = [
    { background: true },
    { interactive: false },
    { taskOrigin: { parentRunId: "parent-run", delegateMcp: true, agentStarted: true } },
    { background: true, taskOrigin: { parentRunId: "parent-run", delegateMcp: true, agentStarted: true } },
  ]
  for (const scenario of scenarios) {
    const { run } = await sessions.startTurn({
      sessionId: child.id, userId: "owner", prompt: "Continue the work", interactive: true,
      initiator: { source: "web", userId: "owner" }, ...scenario,
    })
    const request = await submitted(run.id)
    assert.equal(request.localComputer, false, JSON.stringify(scenario))
    if (scenario.taskOrigin && !scenario.background) assert.ok(request.computerKey)
  }
})

test("owner-authorized timer and task-result followups do not regain the local desktop", async t => {
  const { sessions, createSession, submitted } = await fixture(t)
  const session = await createSession()
  for (const prefix of [wakePrefix, taskFollowupPrefix]) {
    const { run } = await sessions.startTurn({
      sessionId: session.id, userId: "owner", prompt: "Continue automatically", followup: true,
      operationKey: prefix + randomUUID(), interactive: true,
      initiator: { source: "web", userId: "owner" },
    })
    const request = await submitted(run.id)
    assert.ok(request.computerKey, "owner-authorized followups can retain their ordinary tools")
    assert.equal(request.localComputer, false)
  }
})

test("bot chats and scheduled automation tasks do not get local desktop access", async t => {
  const { store, sessions, createSession, submitted } = await fixture(t)
  const now = new Date().toISOString()
  const bot = await botStore(store).upsertBot(BotSchema.parse({
    id: "bot", name: "Bot", ownerId: "owner", harnessId: "codex", createdAt: now, updatedAt: now,
  }))
  const botChat = await createSession({ botId: bot.id, isBotChat: true })
  const { run: botRun } = await sessions.startTurn({
    sessionId: botChat.id, userId: "owner", prompt: "Use my browser", interactive: true,
    initiator: { source: "web", userId: "owner" },
  })
  const botRequest = await submitted(botRun.id)
  assert.ok(botRequest.computerKey)
  assert.equal(botRequest.localComputer, false)

  await store.createUser({
    id: "owner", email: "owner@example.test", name: "Owner", role: "member", teamId: "team-default",
    passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
  })
  const automation = await store.upsertAutomation(AutomationSchema.parse({
    id: "automation", name: "Morning work", ownerId: "owner", triggerType: "cron", cronExpression: "0 9 * * *",
    prompt: "Continue the work", harnessId: "codex", createdAt: now, updatedAt: now,
  }))
  assert.ok(automation)
  const task = await sessions.startTask({ automation, userId: "owner", prompt: automation.prompt })
  assert.ok(task)
  assert.equal(task.run.initiatorSource, "automation")
  const automationRequest = await submitted(task.run.id)
  assert.ok(automationRequest.computerKey, "automation's creator grant does not authorize the host desktop")
  assert.equal(automationRequest.localComputer, false)

  // A person continuing that task in the UI still cannot expose the host.
  const { run: followup } = await sessions.startTurn({
    sessionId: task.session.id, userId: "owner", prompt: "Continue", interactive: true,
    initiator: { source: "web", userId: "owner" },
  })
  assert.equal((await submitted(followup.id)).localComputer, false)
})
