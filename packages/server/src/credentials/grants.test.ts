import assert from "node:assert/strict"
import { test } from "node:test"
import { AutomationSchema, BotSchema, RunSchema, SessionSchema } from "@moyai/shared"
import { MemoryStore } from "../db/store.js"
import { activeCredentialGrant, delegatedAutomationCreator, githubPrincipal, inheritedTaskScope, revokedDelegatedAutomation, runPrincipal } from "./grants.js"

const grantFor = (run: { id: string; sessionId: string }) => ({
  runId: run.id, sessionId: run.sessionId, userId: "alice", writerEpoch: 1, sandboxId: "sandbox", expires: Date.now() + 60_000,
})

async function fixture() {
  const store = new MemoryStore()
  const now = new Date().toISOString()
  await store.createUser({
    id: "alice", email: "alice@example.test", name: "Alice", role: "member", teamId: "team-1",
    passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
  })
  const automation = AutomationSchema.parse({
    id: "auto-1", name: "Nightly", ownerId: "alice", triggerType: "cron", cronExpression: "0 9 * * *",
    prompt: "drive the tickets", createdAt: now, updatedAt: now,
  })
  await store.upsertAutomation(automation)
  const session = await store.createSession(SessionSchema.parse({
    id: "child", userId: "alice", teamId: "team-1", parentSessionId: "parent", title: "Worker",
    harnessId: "codex", modelId: "model", blueprintId: "portable", sandboxId: "sandbox", writerEpoch: 1,
    status: "running", createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  async function turn(id: string, taskOrigin?: Record<string, unknown>) {
    const run = await store.createRun(RunSchema.parse({
      id, sessionId: session.id, operationKey: id, status: "running", prompt: "work",
      harnessId: "codex", modelId: "model", sandboxId: "sandbox", writerEpoch: 1,
      initiatorUserId: "alice", initiatorSource: "web",
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    }))
    await store.appendEvent(session.id, id, "user_message", { text: "work", background: true, ...(taskOrigin && { taskOrigin }) })
    return run
  }
  return { store, automation, session, turn }
}

test("a child grant delegated from an automation task turn keeps the creator's full scope", async () => {
  const { store, automation, session, turn } = await fixture()
  const run = await turn("run-child", { parentRunId: "run-auto", delegateMcp: true, agentStarted: true, automationId: automation.id })
  assert.ok(await delegatedAutomationCreator(store, run, session))
  assert.equal(await inheritedTaskScope(store, run), false)
})

test("a delegated grant without the automation mark stays task-scoped", async () => {
  const { store, session, turn } = await fixture()
  const run = await turn("run-plain", { parentRunId: "run-parent", delegateMcp: true, agentStarted: true })
  assert.equal(await delegatedAutomationCreator(store, run, session), undefined)
  assert.equal(await inheritedTaskScope(store, run), true)
  // The unmarked child's own narrower grant is untouched by the recheck.
  await store.deleteAutomation("auto-1")
  assert.ok(await activeCredentialGrant(store, grantFor(run)))
})

test("the delegated automation grant is rechecked per use and ends with the automation or the account", async () => {
  const { store, automation, session, turn } = await fixture()
  const run = await turn("run-child", { parentRunId: "run-auto", delegateMcp: true, agentStarted: true, automationId: automation.id })
  assert.ok(await activeCredentialGrant(store, grantFor(run)))
  // A different owner on the automation, a disabled creator or a lost
  // automation all end the inherited access mid-run.
  await store.upsertAutomation({ ...automation, ownerId: "mallory" })
  assert.equal(await delegatedAutomationCreator(store, run, session), undefined)
  assert.equal(await inheritedTaskScope(store, run), true)
  await store.upsertAutomation(automation)
  assert.ok(await delegatedAutomationCreator(store, run, session))
  await store.updateUser("alice", { disabled: true })
  assert.equal(await delegatedAutomationCreator(store, run, session), undefined)
  await store.updateUser("alice", { disabled: false })
  await store.deleteAutomation(automation.id)
  assert.equal(await delegatedAutomationCreator(store, run, session), undefined)
  assert.equal(await inheritedTaskScope(store, run), true)
  // Already-issued credential grants die with the automation too.
  assert.equal(await activeCredentialGrant(store, grantFor(run)), undefined)
})

test("revocation flags only marked children whose automation grant now fails", async () => {
  const { store, automation, session, turn } = await fixture()
  const unmarked = await turn("run-plain", { parentRunId: "run-parent", delegateMcp: true, agentStarted: true })
  const marked = await turn("run-child", { parentRunId: "run-auto", delegateMcp: true, agentStarted: true, automationId: automation.id })
  assert.equal(await revokedDelegatedAutomation(store, unmarked, session), false)
  assert.equal(await revokedDelegatedAutomation(store, marked, session), false)
  await store.deleteAutomation(automation.id)
  assert.equal(await revokedDelegatedAutomation(store, marked, session), true)
  // A child without the automation mark holds nothing of the creator's and is never revoked here.
  assert.equal(await revokedDelegatedAutomation(store, unmarked, session), false)
})

test("the delegated automation grant stays off bot, task and automation sessions", async () => {
  const { store, automation, session, turn } = await fixture()
  const run = await turn("run-child", { parentRunId: "run-auto", delegateMcp: true, agentStarted: true, automationId: automation.id })
  for (const patch of [{ botId: "bot-1" }, { taskKey: "task-1" }, { automationId: automation.id }, { parentSessionId: null }]) {
    assert.equal(await delegatedAutomationCreator(store, run, { ...session, ...patch }), undefined)
  }
})

test("a bot's own schedule may use its owner's GitHub, and nothing else of theirs", async () => {
  const { store, automation } = await fixture()
  const now = new Date().toISOString()
  const bot = await store.upsertBot(BotSchema.parse({ id: "bot-1", name: "Mobile", ownerId: "alice", createdAt: now, updatedAt: now }))
  await store.upsertAutomation({ ...automation, botId: bot.id })
  const start = async (id: string, ownerSchedule: boolean) => {
    await store.createSession(SessionSchema.parse({
      id, userId: "alice", teamId: "team-1", botId: bot.id, automationId: automation.id, taskKey: `op-${id}`, title: "Run",
      harnessId: "codex", modelId: "model", blueprintId: "portable", status: "running", createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
    const run = await store.createRun(RunSchema.parse({
      id: `run-${id}`, sessionId: id, operationKey: `op-${id}`, status: "running", prompt: "work", harnessId: "codex", modelId: "model",
      sandboxId: null, writerEpoch: 1, initiatorUserId: "alice", initiatorSource: "automation", traceId: null, error: null, startedAt: now, finishedAt: null,
    }))
    await store.appendEvent(id, run.id, "user_message", { text: "work", background: true, ...(ownerSchedule && { ownerSchedule: true }) })
    return run
  }
  const scheduled = await start("scheduled", true)
  assert.equal(await githubPrincipal(store, scheduled), "alice")
  assert.equal(await runPrincipal(store, scheduled), null, "Slack, secrets and other tools stay withheld")
  // Strangers can write a webhook's text, even if the automation is a schedule by now.
  assert.equal(await githubPrincipal(store, await start("webhook", false)), null)
  await store.upsertBot({ ...bot, githubIdentity: "app" })
  assert.equal(await githubPrincipal(store, scheduled), null, "a bot set to the GitHub App never uses the owner's account")
  await store.upsertBot({ ...bot, enabled: false })
  assert.equal(await githubPrincipal(store, scheduled), null)
  await store.upsertBot(bot)
  await store.upsertAutomation({ ...automation, botId: bot.id, ownerId: "mallory" })
  assert.equal(await githubPrincipal(store, scheduled), null, "rechecked on every use")
})
