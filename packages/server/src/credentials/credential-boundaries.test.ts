import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it, type TestContext } from "node:test"
import { AutomationSchema, BotSchema, RunSchema, SessionSchema, type Run, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { SignInRequired } from "../gateway/login.js"
import type { GitHubAccess } from "../github.js"
import { taskFollowupPrefix, wakePrefix } from "../runtime/tasks.js"
import { WorkspaceAccessRevoked } from "../workspace/messages.js"
import { CredentialBroker } from "./broker.js"
import { adminMcpSession, GatewayCredentials } from "./gateway.js"
import { activeCredentialGrant, automationCreator, humanRunPrincipal, runPrincipal, unexpiredGrant, type CredentialGrant } from "./grants.js"
import { SlackCredentials, type TurnActor } from "./slack.js"

// Characterization tests for issue #2114: they pin whose credentials a turn may
// use, when an issued grant stops working, and that the sandbox is handed
// relay capabilities and never the brokered credential itself.

const secret = () => randomBytes(32).toString("base64url")
const sources = ["web", "slack", "teams", "automation", "connector", "delegation", "system"] as const

async function fixture() {
  const store = new MemoryStore()
  const now = new Date().toISOString()
  for (const id of ["alice", "bob"]) {
    await store.createUser({
      id, email: `${id}@example.test`, name: id, role: "member", teamId: "team-1",
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
    })
  }
  let count = 0
  const session = (overrides: Partial<Session> = {}) => store.createSession(SessionSchema.parse({
    id: `session-${++count}`, userId: "alice", teamId: "team-1", title: "Work", harnessId: "codex", modelId: "model",
    blueprintId: "portable", sandboxId: "sandbox", writerEpoch: 1, status: "running", createdAt: now, updatedAt: now, lastActiveAt: now, ...overrides,
  }))
  const run = async (on: Session, overrides: Partial<Run> = {}) => {
    const id = `run-${++count}`
    const saved = await store.createRun(RunSchema.parse({
      id, sessionId: on.id, operationKey: id, status: "running", prompt: "work", harnessId: "codex", modelId: "model",
      sandboxId: "sandbox", writerEpoch: 1, initiatorUserId: on.userId, initiatorSource: "web",
      traceId: null, error: null, startedAt: now, finishedAt: null, ...overrides,
    }))
    await store.appendEvent(on.id, id, "user_message", { text: "work" })
    return saved
  }
  const grant = (turn: Run, overrides: Partial<CredentialGrant> = {}): CredentialGrant => ({
    runId: turn.id, sessionId: turn.sessionId, userId: turn.initiatorUserId ?? null, writerEpoch: 1, sandboxId: "sandbox",
    expires: Date.now() + 60_000, ...overrides,
  })
  return { store, now, session, run, grant }
}

describe("an issued credential grant", () => {
  it("works only for the exact run, person, sandbox and writer it was issued to", async () => {
    const { store, session, run, grant } = await fixture()
    const on = await session()
    const other = await session()
    const turn = await run(on)
    const live = await activeCredentialGrant(store, grant(turn))
    assert.equal(live?.run.id, turn.id)
    assert.equal(live?.session.id, on.id)

    const refused: [string, Partial<CredentialGrant>][] = [
      ["another person", { userId: "bob" }],
      ["nobody", { userId: null }],
      ["no sandbox", { sandboxId: null }],
      ["another sandbox", { sandboxId: "sandbox-2" }],
      ["an older writer", { writerEpoch: 0 }],
      ["a newer writer", { writerEpoch: 2 }],
      ["another session", { sessionId: other.id }],
      ["a session that does not exist", { sessionId: "missing" }],
      ["a run that does not exist", { runId: "missing" }],
      ["an expiry in the past", { expires: Date.now() - 1 }],
      ["an expiry of now", { expires: Date.now() }],
      ["an unbounded expiry", { expires: Infinity }],
      ["a missing expiry", { expires: NaN }],
    ]
    for (const [name, overrides] of refused) {
      assert.equal(await activeCredentialGrant(store, grant(turn, overrides)), undefined, name)
    }
    assert.ok(await activeCredentialGrant(store, grant(turn)), "the unchanged grant still works")
  })

  it("stops working as soon as the run or session it was issued for moves on", async () => {
    const changes: [string, (store: MemoryStore, on: Session, turn: Run) => Promise<unknown>][] = [
      ["the run finished", (store, _, turn) => store.updateRun(turn.id, { status: "completed", finishedAt: new Date().toISOString() })],
      ["the run has a finish time", (store, _, turn) => store.updateRun(turn.id, { finishedAt: new Date().toISOString() })],
      ["the run went back to the queue", (store, _, turn) => store.updateRun(turn.id, { status: "queued" })],
      ["the run failed", (store, _, turn) => store.updateRun(turn.id, { status: "failed" })],
      ["the run was interrupted", (store, _, turn) => store.updateRun(turn.id, { status: "interrupted" })],
      ["the run moved to another sandbox", (store, _, turn) => store.updateRun(turn.id, { sandboxId: "sandbox-2" })],
      ["the run lost its sandbox", (store, _, turn) => store.updateRun(turn.id, { sandboxId: null })],
      ["another writer took the run", (store, _, turn) => store.updateRun(turn.id, { writerEpoch: 2 })],
      ["the session was archived", (store, on) => store.updateSession(on.id, { status: "archived" })],
      ["the session moved to another sandbox", (store, on) => store.updateSession(on.id, { sandboxId: "sandbox-2" })],
      ["the session lost its sandbox", (store, on) => store.updateSession(on.id, { sandboxId: null })],
      ["another writer took the session", (store, on) => store.updateSession(on.id, { writerEpoch: 2 })],
    ]
    for (const [name, change] of changes) {
      const { store, session, run, grant } = await fixture()
      const on = await session()
      const turn = await run(on)
      assert.ok(await activeCredentialGrant(store, grant(turn)), `${name}: live before the change`)
      await change(store, on, turn)
      assert.equal(await activeCredentialGrant(store, grant(turn)), undefined, name)
    }
  })

  it("stays live while its run waits for an approval", async () => {
    const { store, session, run, grant } = await fixture()
    const turn = await run(await session())
    await store.updateRun(turn.id, { status: "waiting_approval" })
    assert.ok(await activeCredentialGrant(store, grant(turn)))
  })

  it("never outlives its expiry unless it renews, and a renewing grant needs the server's own record", async () => {
    const store = new MemoryStore()
    const now = Date.now()
    assert.equal(await unexpiredGrant(store, { runId: "run", expires: now + 1 }, now), true)
    assert.equal(await unexpiredGrant(store, { runId: "run", expires: now }, now), false)
    assert.equal(await unexpiredGrant(store, { runId: "run", expires: now - 1 }, now), false)
    assert.equal(await unexpiredGrant(store, { runId: "run", expires: Infinity }, now), false)
    assert.equal(await unexpiredGrant(store, { runId: "run", expires: NaN }, now), false)
    // Without a durable record of the turn being picked up again, "renews" extends nothing.
    assert.equal(await unexpiredGrant(store, { runId: "run", expires: now - 1, renews: true }, now), false)
    assert.equal(await unexpiredGrant(store, { runId: "run", expires: now + 1, renews: true }, now), true)
  })

  it("on an automation run ends with the automation, its owner's account or their team", async () => {
    const setup = async () => {
      const made = await fixture()
      const automation = (await made.store.upsertAutomation(AutomationSchema.parse({
        id: "auto-1", name: "Nightly", ownerId: "alice", triggerType: "cron", cronExpression: "0 9 * * *",
        prompt: "work", createdAt: made.now, updatedAt: made.now,
      })))!
      const on = await made.session({ automationId: automation.id, taskKey: "task-1" })
      const turn = await made.run(on, { operationKey: "task-1", initiatorSource: "automation" })
      return { ...made, automation, on, turn }
    }
    const changes: [string, (made: Awaited<ReturnType<typeof setup>>) => Promise<unknown>][] = [
      ["the automation was deleted", ({ store }) => store.deleteAutomation("auto-1")],
      ["the automation has another owner", ({ store, automation }) => store.upsertAutomation({ ...automation, ownerId: "bob" })],
      ["the creator was disabled", ({ store }) => store.updateUser("alice", { disabled: true })],
      ["the creator moved to another team", ({ store }) => store.updateUser("alice", { teamId: "team-2" })],
      ["the creator's account was removed", ({ store }) => store.deleteUser("alice")],
    ]
    for (const [name, change] of changes) {
      const made = await setup()
      const { store, on, turn, grant } = made
      assert.ok(await activeCredentialGrant(store, grant(turn)), `${name}: live before the change`)
      assert.equal((await automationCreator(store, turn, on))?.id, "alice")
      assert.equal(await runPrincipal(store, turn), "alice")
      await change(made)
      assert.equal(await automationCreator(store, turn, on), undefined, name)
      assert.equal(await runPrincipal(store, turn), null, name)
      assert.equal(await activeCredentialGrant(store, grant(turn)), undefined, name)
      // The two grants that hold nothing of the creator's are not tied to the creator.
      assert.ok(await activeCredentialGrant(store, grant(turn), { creatorOptional: true }), name)
    }
  })
})

describe("whose credentials a run may use", () => {
  it("treats only a web, Slack, Teams or system run as acting for the person who started it", () => {
    const expected: Record<typeof sources[number], string | null> = {
      web: "alice", slack: "alice", teams: "alice", system: "alice", automation: null, connector: null, delegation: null,
    }
    for (const source of sources) {
      assert.equal(humanRunPrincipal({ initiatorSource: source, initiatorUserId: "alice" } as Run), expected[source], source)
      assert.equal(humanRunPrincipal({ initiatorSource: source, initiatorUserId: null } as Run), null, `${source} with nobody`)
      assert.equal(humanRunPrincipal({ initiatorSource: source } as Run), null, `${source} without an initiator`)
    }
    assert.equal(humanRunPrincipal({ initiatorUserId: "alice" } as Run), "alice", "a run recorded before sources existed")
  })

  it("names the person who wrote the turn, not the session owner, and nobody for a run with no human behind it", async () => {
    const { store, session, run } = await fixture()
    const on = await session()
    assert.equal(await runPrincipal(store, await run(on)), "alice")
    assert.equal(await runPrincipal(store, await run(on, { initiatorUserId: "bob", initiatorSource: "slack" })), "bob")
    assert.equal(await runPrincipal(store, await run(on, { initiatorUserId: null, initiatorSource: "system" })), null)
    for (const source of ["connector", "delegation"] as const) {
      assert.equal(await runPrincipal(store, await run(on, { initiatorSource: source })), null, source)
    }
  })

  it("lets an automation act as its creator only on its own admitted task turn", async () => {
    const { store, now, session, run } = await fixture()
    const automation = (await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-1", name: "Nightly", ownerId: "alice", triggerType: "cron", cronExpression: "0 9 * * *", prompt: "work", createdAt: now, updatedAt: now,
    })))!
    const bot = (await store.upsertBot(BotSchema.parse({ id: "bot-1", name: "Helper", ownerId: "alice", visibility: "organization", createdAt: now, updatedAt: now })))!
    const task = await session({ automationId: automation.id, taskKey: "task-1" })
    const admitted = await run(task, { operationKey: "task-1", initiatorSource: "automation" })
    assert.equal((await automationCreator(store, admitted, task))?.id, "alice")
    assert.equal(await runPrincipal(store, admitted), "alice")

    const other = await session({ automationId: automation.id, taskKey: "task-2" })
    const plain = await session()
    const bobs = await session({ automationId: automation.id, taskKey: "task-3", userId: "bob" })
    const bobsOther = await session({ automationId: automation.id, taskKey: "task-5", userId: "bob" })
    const botTask = await session({ automationId: automation.id, taskKey: "task-4", botId: bot.id })
    const refused: [string, Run, Session][] = [
      ["a later turn in the task session", await run(task, { initiatorSource: "automation" }), task],
      ["a turn a person wrote in the task session", await run(task, { operationKey: "task-1b", initiatorSource: "web" }), task],
      ["the admitted turn read against another session", admitted, other],
      ["an automation-marked run with nobody behind it", await run(other, { operationKey: "task-2", initiatorSource: "automation", initiatorUserId: null }), other],
      ["an automation-marked run in an ordinary session", await run(plain, { initiatorSource: "automation" }), plain],
      ["a task session owned by someone other than the automation's owner", await run(bobs, { operationKey: "task-3", initiatorSource: "automation", initiatorUserId: "alice" }), bobs],
      ["a run claiming a creator who does not own the automation", await run(bobsOther, { operationKey: "task-5", initiatorSource: "automation", initiatorUserId: "bob" }), bobsOther],
    ]
    for (const [name, turn, on] of refused) assert.equal(await automationCreator(store, turn, on), undefined, name)
    for (const [name, turn] of refused.filter(([, turn]) => turn.initiatorSource === "automation" && turn !== admitted)) {
      assert.equal(await runPrincipal(store, turn), null, name)
    }
    // A bot's automation stays on the bot's policy: the creator's own credentials are not lent to it.
    const botTurn = await run(botTask, { operationKey: "task-4", initiatorSource: "automation" })
    assert.equal(await runPrincipal(store, botTurn), null)
  })

  it("gives gateway administration only to the owner's own turn in their own personalized, non-bot session", () => {
    const session = { userId: "alice" } as Session
    for (const source of sources) {
      const allowed = source === "web" || source === "slack" || source === "teams"
      assert.equal(adminMcpSession({ initiatorUserId: "alice", initiatorSource: source } as Run, session), allowed, source)
      assert.equal(adminMcpSession({ initiatorUserId: "bob", initiatorSource: source } as Run, session), false, `a teammate's ${source} turn`)
      assert.equal(adminMcpSession({ initiatorUserId: null, initiatorSource: source } as Run, session), false, `${source} with nobody`)
    }
    const own = { initiatorUserId: "alice", initiatorSource: "web" } as Run
    assert.equal(adminMcpSession(own, { ...session, botId: "bot-1" } as Session), false, "a bot session")
    assert.equal(adminMcpSession(own, { ...session, unpersonalized: true } as Session), false, "an unpersonalized chat")
    assert.equal(adminMcpSession({ initiatorUserId: "alice" } as Run, session), false, "a run with no recorded source")
  })
})

describe("gateway credentials for a turn", () => {
  type Call = { userId: string | null; tools: boolean; mcp: unknown }
  function gateway(answer: (call: Call) => Record<string, unknown> = call => ({ gatewayApiKey: `key-for-${call.userId}`, teamId: "team-1" })) {
    const calls: Call[] = []
    const fake = {
      async runnerAccess(userId: string | null, _runId: string, _trace: string, tools = false, _revision?: string, _skills?: unknown, mcp?: unknown) {
        const call = { userId, tools, mcp }
        calls.push(call)
        return answer(call)
      },
    } as unknown as LiteLLMGateway
    return { fake, calls }
  }

  it("asks for the access of whoever wrote the turn, and of nobody for a turn with no human behind it", async () => {
    const { store, session, run } = await fixture()
    const on = await session()
    const { fake, calls } = gateway()
    const credentials = new GatewayCredentials(store, fake)
    await credentials.forTurn(await run(on, { initiatorUserId: "bob", initiatorSource: "slack" }), on, "trace", true)
    await credentials.forTurn(await run(on, { initiatorSource: "delegation" }), on, "trace", true)
    await credentials.forTurn(await run(on, { initiatorUserId: null, initiatorSource: "system" }), on, "trace", true)
    assert.deepEqual(calls.map(call => call.userId), ["bob", null, null])
  })

  it("refuses a connector turn that is not the session owner's own consented connector", async () => {
    const { store, session, run } = await fixture()
    const on = await session()
    const { fake, calls } = gateway()
    const credentials = new GatewayCredentials(store, fake)
    const connector = { connectorId: "connector-1" }
    const strangers = await run(on, { initiatorUserId: "bob", initiatorSource: "connector" })
    const owners = await run(on, { initiatorSource: "connector" })
    await assert.rejects(credentials.forTurn(strangers, on, "trace", true, undefined, undefined, connector), SignInRequired)
    await assert.rejects(credentials.forTurn(owners, on, "trace", true), SignInRequired)
    await assert.rejects(credentials.forTurn(owners, on, "trace", true, undefined, undefined, "task"), SignInRequired)
    await assert.rejects(credentials.forTurn(owners, on, "trace", true, undefined, undefined, {} as never), SignInRequired)
    assert.deepEqual(calls, [])
    await credentials.forTurn(owners, on, "trace", true, undefined, undefined, connector)
    assert.deepEqual(calls, [{ userId: "alice", tools: false, mcp: connector }])
  })

  it("keeps an automation on the service credential, adding its creator's tools only while the creator still qualifies", async () => {
    const { store, now, session, run } = await fixture()
    const automation = (await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-1", name: "Nightly", ownerId: "alice", triggerType: "cron", cronExpression: "0 9 * * *", prompt: "work", createdAt: now, updatedAt: now,
    })))!
    const on = await session({ automationId: automation.id, taskKey: "task-1" })
    const turn = await run(on, { operationKey: "task-1", initiatorSource: "automation" })
    const service = { gatewayApiKey: "service-key", gatewayBaseUrl: "https://gateway.example", teamId: null }
    const creators = (teamId: string) => ({
      gatewayApiKey: "creator-key", teamId, gatewayRevision: "rev", gatewayMcpToken: "mcp", gatewayImageToken: "image",
      gatewayScriptToken: "script", skills: [],
    })

    let made = gateway(call => call.userId ? creators("team-1") : service)
    let access = await new GatewayCredentials(store, made.fake).forTurn(turn, on, "trace", true, undefined, undefined, "task")
    assert.deepEqual(made.calls, [{ userId: null, tools: false, mcp: undefined }, { userId: "alice", tools: true, mcp: "automation" }])
    // Inference never moves to the creator's key.
    assert.equal(access.gatewayApiKey, "service-key")
    assert.equal(access.gatewayMcpToken, "mcp")

    // Not the task turn's grant: the creator is never consulted.
    made = gateway(call => call.userId ? creators("team-1") : service)
    access = await new GatewayCredentials(store, made.fake).forTurn(turn, on, "trace", true)
    assert.deepEqual(made.calls.map(call => call.userId), [null])
    assert.deepEqual(access, service)

    // The creator signed in to another team, or must sign in again: service access only.
    made = gateway(call => call.userId ? creators("team-2") : service)
    assert.deepEqual(await new GatewayCredentials(store, made.fake).forTurn(turn, on, "trace", true, undefined, undefined, "task"), service)
    made = gateway(call => {
      if (call.userId) throw new SignInRequired()
      return service
    })
    assert.deepEqual(await new GatewayCredentials(store, made.fake).forTurn(turn, on, "trace", true, undefined, undefined, "task"), service)

    // The creator stopped qualifying: their access is not even requested.
    await store.updateUser("alice", { disabled: true })
    made = gateway(call => call.userId ? creators("team-1") : service)
    assert.deepEqual(await new GatewayCredentials(store, made.fake).forTurn(turn, on, "trace", true, undefined, undefined, "task"), service)
    assert.deepEqual(made.calls.map(call => call.userId), [null])
  })

  it("offers no connector delegation when the gateway has no signed-in identity to act with", () => {
    const store = new MemoryStore()
    assert.equal(new GatewayCredentials(store, {} as LiteLLMGateway).delegationRequest("alice", "rev"), undefined)
    assert.equal(new GatewayCredentials(store, { login: {} } as LiteLLMGateway).delegationRequest("alice", "rev"), undefined)
  })
})

describe("Slack tools for a turn", () => {
  const actor = (interactive = false): TurnActor => ({ userId: "alice", teamId: "team-1", interactive })
  const session = { id: "session-1", userId: "alice" } as Session
  const turn = (overrides: Partial<Run> = {}) => ({ id: "run-1", sessionId: session.id, operationKey: "op-1", initiatorSource: "web", ...overrides }) as Run
  const slackSource = { kind: "slack", channel: "C1" }
  const granted = { slackToken: "made-up-slack-token", instructions: "Use Slack." }

  it("gives none when the deployment has no workspace tools", async () => {
    assert.equal(await new SlackCredentials().forTurn(session, turn(), actor(), slackSource), undefined)
  })

  it("returns the workspace's grant for a web or Slack turn, and withholds it from another chat surface's turn", async () => {
    const seen: unknown[] = []
    const credentials = new SlackCredentials(async (_session, _run, _actor, source) => {
      seen.push(source)
      return granted
    })
    assert.deepEqual(await credentials.forTurn(session, turn(), actor(), undefined), granted)
    assert.deepEqual(await credentials.forTurn(session, turn(), actor(), slackSource), granted)
    const teams = { kind: "teams" }
    assert.equal(await credentials.forTurn(session, turn(), actor(), teams), undefined)
    // The other surface's access check still ran.
    assert.deepEqual(seen, [undefined, slackSource, teams])
  })

  it("never lets an automation's trigger pick a Slack destination", async () => {
    const seen: unknown[] = []
    const credentials = new SlackCredentials(async (_session, _run, _actor, source) => {
      seen.push(source)
      return granted
    })
    assert.deepEqual(await credentials.forTurn(session, turn({ initiatorSource: "automation" }), actor(), slackSource), granted)
    assert.deepEqual(seen, [undefined])
  })

  it("stops a turn whose Slack access was revoked, on any surface", async () => {
    const credentials = new SlackCredentials(async () => { throw new WorkspaceAccessRevoked() })
    await assert.rejects(credentials.forTurn(session, turn(), actor(), slackSource), WorkspaceAccessRevoked)
    await assert.rejects(credentials.forTurn(session, turn(), actor(), undefined), WorkspaceAccessRevoked)
    await assert.rejects(credentials.forTurn(session, turn(), actor(), { kind: "teams" }), WorkspaceAccessRevoked)
    // An automation's turn runs on without Slack instead.
    assert.equal(await credentials.forTurn(session, turn({ initiatorSource: "automation" }), actor(), slackSource), undefined)
  })

  it("runs an ordinary turn without Slack when the grant fails, but never a wake or an owner-access result", async () => {
    const failure = new Error("Slack is unavailable")
    const credentials = new SlackCredentials(async () => { throw failure })
    assert.equal(await credentials.forTurn(session, turn(), actor(), slackSource), undefined)
    assert.equal(await credentials.forTurn(session, turn(), actor(true), slackSource), undefined)
    const wake = turn({ operationKey: `${wakePrefix}wake-1` })
    const result = turn({ operationKey: `${taskFollowupPrefix}run-0` })
    await assert.rejects(credentials.forTurn(session, wake, actor(), slackSource), failure)
    await assert.rejects(credentials.forTurn(session, result, actor(true), slackSource), failure)
    // A result that resumes without the owner's access, or a wake with no Slack thread, just runs without Slack.
    assert.equal(await credentials.forTurn(session, result, actor(false), slackSource), undefined)
    assert.equal(await credentials.forTurn(session, wake, actor(), undefined), undefined)
  })
})

describe("saved secrets", () => {
  function brokers(sessionSecret = secret()) {
    const store = new MemoryStore()
    const config = loadConfig({ MOYAI_SESSION_SECRET: sessionSecret })
    return { store, config, broker: new CredentialBroker(config, store, {} as GitHubAccess, {} as LiteLLMGateway) }
  }

  it("are stored sealed, and only the person or bot they were saved for can read them", async () => {
    const { store, broker } = brokers()
    const value = secret()
    await broker.personalSecrets.change("alice", "API_KEY", value)
    assert.deepEqual(await broker.personalSecrets.read("alice"), { API_KEY: value })
    assert.deepEqual(await broker.personalSecrets.read("bob"), {})
    // A person's list and a bot's list never cross, even for the same id.
    assert.deepEqual(await broker.botSecrets.read("alice"), {})
    await broker.botSecrets.change("bot-1", "API_KEY", "made-up-bot-value")
    assert.deepEqual(await broker.personalSecrets.read("bot-1"), {})
    assert.deepEqual(await broker.botSecrets.read("bot-1"), { API_KEY: "made-up-bot-value" })

    const sealed = await store.getGatewayGrant("user-secrets:alice")
    assert.equal(typeof sealed, "string")
    assert.ok(!sealed!.includes(value))
    assert.ok(!Buffer.from(sealed!, "base64url").toString("latin1").includes(value))
  })

  it("cannot be read by moving the sealed row to another owner or by a deployment with another secret", async () => {
    const { store, broker } = brokers()
    await broker.personalSecrets.change("alice", "API_KEY", "made-up-value")
    const sealed = await store.getGatewayGrant("user-secrets:alice")
    await store.updateGatewayGrant("user-secrets:bob", async () => sealed!)
    await store.updateGatewayGrant("bot-secrets:alice", async () => sealed!)
    assert.deepEqual(await broker.personalSecrets.read("bob"), {})
    assert.deepEqual(await broker.botSecrets.read("alice"), {})

    const other = new CredentialBroker(loadConfig({ MOYAI_SESSION_SECRET: secret() }), store, {} as GitHubAccess, {} as LiteLLMGateway)
    assert.deepEqual(await other.personalSecrets.read("alice"), {})
    assert.deepEqual(await broker.personalSecrets.read("alice"), { API_KEY: "made-up-value" })
  })

  it("are removed one by one, leaving no row behind once the last is gone", async () => {
    const { store, broker } = brokers()
    await broker.personalSecrets.change("alice", "ONE", "made-up-one")
    await broker.personalSecrets.change("alice", "TWO", "made-up-two")
    await broker.personalSecrets.change("alice", "ONE", null)
    assert.deepEqual(await broker.personalSecrets.read("alice"), { TWO: "made-up-two" })
    await broker.personalSecrets.change("alice", "TWO", null)
    assert.deepEqual(await broker.personalSecrets.read("alice"), {})
    assert.ok(!await store.getGatewayGrant("user-secrets:alice"))
  })

  it("are refused while the deployment has no real encryption secret", async () => {
    for (const weak of [undefined, "short"]) {
      const store = new MemoryStore()
      const config = loadConfig(weak ? { MOYAI_SESSION_SECRET: weak } : {})
      const broker = new CredentialBroker(config, store, {} as GitHubAccess, {} as LiteLLMGateway)
      await assert.rejects(broker.personalSecrets.change("alice", "API_KEY", "made-up-value"), /MOYAI_SESSION_SECRET/)
      await assert.rejects(broker.botSecrets.change("bot-1", "API_KEY", "made-up-value"), /MOYAI_SESSION_SECRET/)
      assert.ok(!await store.getGatewayGrant("user-secrets:alice"))
    }
  })
})

describe("what the sandbox is handed", () => {
  async function setup(t: TestContext) {
    const upstream = `made-up-upstream-${secret()}`
    let lookups = 0
    const access = {
      async gitReadAccess() {
        lookups++
        return upstream
      },
    } as unknown as GitHubAccess
    const made = await fixture()
    const config = loadConfig({ MOYAI_SESSION_SECRET: secret() })
    const broker = new CredentialBroker(config, made.store, access, {} as LiteLLMGateway)
    const requests: { url: string; authorization: string | null }[] = []
    t.mock.method(globalThis, "fetch", async (url: URL | string, init?: RequestInit) => {
      requests.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") })
      return new Response("refs")
    })
    const repositories = { promptPrefix: "", workspaceFiles: {}, env: { MOYAI_GIT_COMMITTER: "alice <alice@example.test>" }, repositories: ["org/repo"] }
    const bundle = (on: Session, turn: Run, using = broker) => using.turnBundle(on, turn, "codex", repositories as never,
      { gatewayApiKey: "", gatewayBaseUrl: "https://gateway.example" }, undefined, undefined)
    return { ...made, config, broker, upstream, lookups: () => lookups, requests, bundle }
  }

  it("is a relay capability for the turn, never the Git credential or the deployment secret", async t => {
    const { config, broker, session, run, bundle, upstream, lookups, requests } = await setup(t)
    const on = await session()
    const turn = await run(on)
    const handed = await bundle(on, turn)
    assert.deepEqual(Object.keys(handed.env).sort(), ["MOYAI_GITHUB_API_RELAY", "MOYAI_GIT_COMMITTER", "MOYAI_GIT_READ_RELAY"])
    const read = JSON.parse(handed.env.MOYAI_GIT_READ_RELAY!) as { baseUrl: string; token: string }
    const api = JSON.parse(handed.env.MOYAI_GITHUB_API_RELAY!) as { baseUrl: string; token: string }
    assert.deepEqual(Object.keys(api).sort(), ["baseUrl", "token"])
    assert.ok(read.baseUrl.endsWith("/api/internal/git/"))
    assert.ok(api.baseUrl.endsWith("/api/internal/github/api/"))
    // Both capabilities are redacted from anything the turn prints.
    assert.ok(handed.redactions.includes(read.token))
    assert.ok(handed.redactions.includes(api.token))

    // Building the bundle fetched no upstream credential, and none is in it.
    assert.equal(lookups(), 0)
    const everything = JSON.stringify(handed)
    assert.ok(!everything.includes(upstream))
    assert.ok(!everything.includes(config.sessionSecret))
    for (const token of [read.token, api.token]) {
      const opened = Buffer.from(token, "base64url").toString("latin1")
      for (const inside of [turn.id, on.id, "alice", "org/repo"]) assert.ok(!opened.includes(inside), `the capability hides ${inside}`)
    }

    // The upstream credential is attached by the server, on the server's own request.
    assert.equal((await broker.github.gitRead(read.token, "org/repo", "info/refs", { headers: { authorization: "Bearer from-the-sandbox" } }))?.ok, true)
    assert.equal(lookups(), 1)
    assert.equal(requests.length, 1)
    assert.ok(requests[0]!.authorization?.startsWith("Basic "))
    assert.ok(Buffer.from(requests[0]!.authorization!.slice(6), "base64").toString().includes(upstream))
  })

  it("is nothing at all for a turn with no person behind it", async t => {
    const { session, run, bundle, lookups } = await setup(t)
    const on = await session()
    for (const overrides of [
      { initiatorUserId: null, initiatorSource: "system" as const },
      { initiatorSource: "delegation" as const },
      { initiatorSource: "connector" as const },
      { initiatorSource: "automation" as const },
    ]) {
      const handed = await bundle(on, await run(on, overrides))
      assert.deepEqual(handed.env, { MOYAI_GIT_COMMITTER: "alice <alice@example.test>" }, overrides.initiatorSource)
      assert.deepEqual(handed.redactions, [], overrides.initiatorSource)
      assert.deepEqual(handed.credentials.personalSecrets, {}, overrides.initiatorSource)
      assert.equal(handed.credentials.nativeStateKey, undefined, overrides.initiatorSource)
    }
    assert.equal(lookups(), 0)
  })

  it("is a capability that a forged token, another purpose's token or another deployment's token cannot stand in for", async t => {
    const { store, broker, session, run, bundle, lookups, requests } = await setup(t)
    const on = await session()
    const turn = await run(on)
    const handed = await bundle(on, turn)
    const read = JSON.parse(handed.env.MOYAI_GIT_READ_RELAY!).token as string
    const api = JSON.parse(handed.env.MOYAI_GITHUB_API_RELAY!).token as string
    const elsewhere = new CredentialBroker(loadConfig({ MOYAI_SESSION_SECRET: secret() }), store, {} as GitHubAccess, {} as LiteLLMGateway)
    const foreign = JSON.parse((await bundle(on, turn, elsewhere)).env.MOYAI_GIT_READ_RELAY!).token as string
    const foreignApi = JSON.parse((await bundle(on, turn, elsewhere)).env.MOYAI_GITHUB_API_RELAY!).token as string

    for (const token of ["", "forged", api, foreign, read.slice(0, -2), `${read}AA`]) {
      assert.equal(await broker.github.gitRead(token, "org/repo", "info/refs", {}), undefined, `git read with ${token.slice(0, 12)}`)
    }
    for (const token of ["", "forged", read, foreignApi, api.slice(0, -2), `${api}AA`]) {
      assert.equal(await broker.github.githubApi(token, "/repos/org/repo/pulls", { method: "GET" }), undefined, `GitHub API with ${token.slice(0, 12)}`)
    }
    assert.equal(lookups(), 0)
    assert.deepEqual(requests, [])
  })

  it("stops working the moment its turn ends", async t => {
    const { store, broker, session, run, bundle, lookups, requests } = await setup(t)
    const on = await session()
    const turn = await run(on)
    const handed = await bundle(on, turn)
    const read = JSON.parse(handed.env.MOYAI_GIT_READ_RELAY!).token as string
    const api = JSON.parse(handed.env.MOYAI_GITHUB_API_RELAY!).token as string
    assert.equal((await broker.github.gitRead(read, "org/repo", "info/refs", {}))?.ok, true)
    const before = { lookups: lookups(), requests: requests.length }

    await store.updateRun(turn.id, { status: "completed", finishedAt: new Date().toISOString() })
    assert.equal(await broker.github.gitRead(read, "org/repo", "info/refs", {}), undefined)
    assert.equal(await broker.github.githubApi(api, "/repos/org/repo/pulls", { method: "GET" }), undefined)
    assert.equal(await broker.github.githubApi(api, "/rate_limit", { method: "GET" }), undefined)
    assert.deepEqual({ lookups: lookups(), requests: requests.length }, before)
  })
})
