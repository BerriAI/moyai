import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { test } from "node:test"
import pg from "pg"
import { AutomationSchema, BotSchema, RunSchema, SessionSchema } from "@moyai/shared"
import { WorkloadIdentity } from "../auth/workload-identity.js"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import type { GitHubAccess } from "../github.js"
import { internalMcpAccess, internalMcpGrant } from "../runtime/delegation-access.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import { CredentialBroker } from "./broker.js"
import { activeCredentialGrant, delegatedAutomationCreator, githubPrincipal, inheritedTaskScope, revokedDelegatedAutomation, runPrincipal } from "./grants.js"
import { botStore } from "../plugins/bots/store.js"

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
  const bot = await botStore(store).upsertBot(BotSchema.parse({ id: "bot-1", name: "Mobile", ownerId: "alice", createdAt: now, updatedAt: now }))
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
  await botStore(store).upsertBot({ ...bot, githubIdentity: "app" })
  assert.equal(await githubPrincipal(store, scheduled), null, "a bot set to the GitHub App never uses the owner's account")
  await botStore(store).upsertBot({ ...bot, enabled: false })
  assert.equal(await githubPrincipal(store, scheduled), null)
  await botStore(store).upsertBot(bot)
  await store.upsertAutomation({ ...automation, botId: bot.id, ownerId: "mallory" })
  assert.equal(await githubPrincipal(store, scheduled), null, "rechecked on every use")
})

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
test("a turn keeps its credentials for weeks while the server keeps picking it up", { skip: !databaseUrl }, async t => {
  const admin = new pg.Pool({ connectionString: databaseUrl })
  const database = `moyai_grants_${randomUUID().replaceAll("-", "")}`
  await admin.query(`CREATE DATABASE "${database}"`)
  const url = new URL(databaseUrl!)
  url.pathname = `/${database}`
  const store = new PostgresStore(url.toString())
  t.after(async () => {
    await store.close()
    await admin.query(`DROP DATABASE "${database}"`)
    await admin.end()
  })
  await store.init()
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_WORKLOAD_IDENTITY: "true",
    MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url"),
  })
  const broker = new CredentialBroker(config, store, { gitReadAccess: async () => "read-token" } as unknown as GitHubAccess, {} as never)
  const identity = new WorkloadIdentity(config, store)
  t.mock.method(globalThis, "fetch", async () => new Response("refs"))

  const at = new Date(now).toISOString()
  const session = await store.createSession(SessionSchema.parse({
    id: "long", userId: "alice", title: "Long task", harnessId: "codex", modelId: "model", blueprintId: "portable",
    sandboxId: "sandbox", writerEpoch: 1, status: "running", createdAt: at, updatedAt: at, lastActiveAt: at,
  }))
  const run = await store.createRun(RunSchema.parse({
    id: "long-run", sessionId: session.id, operationKey: "long-run", status: "running", prompt: "work", harnessId: "codex",
    modelId: "model", sandboxId: "sandbox", writerEpoch: 1, initiatorUserId: "alice", initiatorSource: "web",
    traceId: null, error: null, startedAt: at, finishedAt: null,
  }))
  await store.enqueue({ id: run.id, sessionId: session.id, runId: run.id, kind: "turn" }, "alice", null)
  const pickUp = () => store.claimTurn(run.id, randomUUID(), now + RUN_CREDENTIAL_TTL_MS)
  await pickUp()

  const binding = { runId: run.id, sessionId: session.id, userId: "alice", sandboxId: "sandbox", writerEpoch: 1 }
  const git = (await broker.github.gitRelay(session, run, ["org/repo"]))!.token
  const brief = (await broker.github.gitReadRelay(session, "org/repo", run)).capability
  const cloud = identity.turnGrant(binding).capability
  const tools = `Bearer ${internalMcpAccess(config, "orchestration", binding).token}`
  const read = async (token: string) => (await broker.github.gitRead(token, "org/repo", "info/refs", {}))?.ok === true
  const usable = async () => ({
    git: await read(git),
    cloud: await identity.issueTurnToken(cloud, "aud").then(() => true, () => false),
    tools: !!await activeCredentialGrant(store, internalMcpGrant(config, "orchestration", run.id, tools)!),
  })

  assert.equal(await read(brief), true)
  for (let day = 1; day <= 21; day++) {
    now += 24 * 60 * 60_000
    await pickUp()
    assert.deepEqual(await usable(), { git: true, cloud: true, tools: true }, `day ${day}`)
    assert.equal(await read(brief), false, "a two-minute grant never renews")
  }

  // A turn the server stopped picking up loses its credentials, even if its run was never finished.
  now += RUN_CREDENTIAL_TTL_MS
  assert.deepEqual(await usable(), { git: false, cloud: false, tools: false })
  await pickUp()
  assert.deepEqual(await usable(), { git: true, cloud: true, tools: true })
  await store.updateRun(run.id, { status: "completed", finishedAt: new Date(now).toISOString() })
  assert.deepEqual(await usable(), { git: false, cloud: false, tools: false })
})
