import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import { outcomeWakePrompt, type Automation, type Bot, type Outcome, type OutcomeDetail } from "@moyai/shared"
import { groupsKey } from "../auth/saved-groups.js"
import { loadConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { createServer } from "../index.js"
import { internalMcpAccess } from "../runtime/delegation-access.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { outcomeStore } from "../plugins/outcomes/store.js"
import { botStore } from "../plugins/bots/store.js"

const OWNER = "user-dev"

function fixture() {
  return createServer({
    config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: "dev",
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_PUBLIC_URL: "https://moyai.example.test",
      MOYAI_SESSION_SECRET: randomBytes(24).toString("hex"),
    }),
    sandboxes: new WarmEndpointPoolProvider([]),
  })
}

function bot(patch: Partial<Bot> = {}): Bot {
  const now = new Date().toISOString()
  return {
    id: "bot-growth", name: "oss-growth", description: "", ownerId: OWNER, avatarIcon: "moyai", avatarColor: "original",
    harnessId: "claude-code", blueprintId: "portable-default", modelId: "example", systemPrompt: "",
    maxChildSessions: 4, enabled: true, createdAt: now, updatedAt: now, ...patch,
  }
}

async function activeRun(store: Store, sessionId: string, id: string) {
  const session = (await store.updateSession(sessionId, { sandboxId: `sbx-${sessionId}`, writerEpoch: 1 }))!
  await store.createRun({
    id, sessionId, operationKey: `op-${id}`, status: "running", prompt: "work", harnessId: "claude-code", modelId: "example",
    sandboxId: session.sandboxId, writerEpoch: 1, initiatorUserId: session.userId, initiatorSource: "web",
    traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
}

type Fixture = Awaited<ReturnType<typeof fixture>>

/** An outcome from before bots' schedules became ordinary automations. */
async function scheduledOutcome({ app, store }: Pick<Fixture, "app" | "store">, statement: string, cronExpression = "0 9 * * *") {
  const { outcome } = (await app.inject({ method: "POST", url: "/api/outcomes", payload: { statement, botId: "bot-growth" } })).json() as { outcome: Outcome }
  const { automation } = (await app.inject({ method: "POST", url: "/api/automations", payload: {
    name: "Outcome", prompt: outcomeWakePrompt(outcome), botId: "bot-growth", cronExpression, timezone: "UTC",
  } })).json() as { automation: Automation }
  return { ...await outcomeStore(store).upsertOutcome({ ...outcome, cronExpression, automationId: automation.id }), automationId: automation.id }
}
type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> }

function mcp(app: Fixture["app"], config: Fixture["config"], store: Store) {
  return async (runId: string, method: string, params: Record<string, unknown> = {}) => {
    const run = (await store.getRun(runId))!
    const { token } = internalMcpAccess(config, "orchestration", {
      runId, sessionId: run.sessionId, userId: run.initiatorUserId!, writerEpoch: 1, sandboxId: run.sandboxId!,
    })
    const response = await app.inject({
      method: "POST", url: `/api/internal/orchestration/${runId}`,
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method, params },
    })
    assert.equal(response.statusCode, 200, response.body)
    return JSON.parse(response.body) as { result?: { tools?: Array<{ name: string }> } & ToolResult; error?: unknown }
  }
}

function json(result: ToolResult | undefined) {
  assert.ok(result, "expected a tool result")
  return JSON.parse(result.content[0].text)
}

describe("outcomes", () => {
  it("creates an outcome without a schedule, and pauses, renames and deletes an older one together with its own", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    await botStore(store).upsertBot(bot())
    const create = (payload: object) => app.inject({ method: "POST", url: "/api/outcomes", payload })
    assert.equal((await create({ statement: "x", botId: "bot-nope" })).statusCode, 404)
    assert.equal((await create({ statement: "x", botId: "bot-growth", timezone: "Mars/Base" })).statusCode, 400)
    assert.equal((await create({ statement: "x", botId: "bot-growth", cronExpression: "0 9 * * *" })).statusCode, 400, "a schedule is an automation")
    assert.equal((await outcomeStore(store).listOutcomes()).length, 0)
    const outcome = await scheduledOutcome({ app, store }, "Increase OSS downloads by 10% MoM", "0 9 */3 * *")

    const list = (await app.inject({ method: "GET", url: "/api/outcomes" })).json()
    assert.deepEqual(list.outcomes.map((o: { id: string; botName: string }) => [o.id, o.botName]), [[outcome.id, "oss-growth"]])

    // The outcome rewrites these instructions, so nobody else may run or edit them.
    const url = `/api/automations/${outcome.automationId}`
    await store.putSetting(groupsKey((await store.getAutomation(outcome.automationId))!.ownerId), { teams: [], organizationIds: ["acme"], checkedAt: Date.now() })
    const share = await app.inject({ method: "PATCH", url, payload: { visibility: "organization", organizationId: "acme" } })
    assert.equal(share.statusCode, 400)
    assert.match(share.json().error, /outcome/)

    const paused = await app.inject({ method: "PATCH", url: `/api/outcomes/${outcome.id}`, payload: { state: "paused" } })
    assert.equal(paused.statusCode, 200, paused.body)
    assert.equal((await store.getAutomation(outcome.automationId))!.enabled, false)
    const resumed = await app.inject({ method: "PATCH", url: `/api/outcomes/${outcome.id}`, payload: { state: "active", statement: "Grow downloads 10% MoM" } })
    assert.equal(resumed.statusCode, 200)
    const updated = (await store.getAutomation(outcome.automationId))!
    assert.equal(updated.enabled, true)
    assert.match(updated.prompt, /Grow downloads 10% MoM/)

    assert.equal((await app.inject({ method: "DELETE", url: `/api/outcomes/${outcome.id}` })).statusCode, 200)
    assert.equal(await outcomeStore(store).getOutcome(outcome.id), null)
    assert.equal(await store.getAutomation(outcome.automationId), null)
    assert.equal((await app.inject({ method: "GET", url: `/api/outcomes/${outcome.id}` })).statusCode, 404)
  })

  it("lets the outcome's bot define and record metrics over MCP", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    await botStore(store).upsertBot(bot())
    const outcome = await scheduledOutcome({ app, store }, "Increase OSS downloads by 10% MoM")
    const call = mcp(app, config, store)

    // A scheduled wake: the session carries the outcome's automation id.
    const wake = await orchestrator.createSession({ userId: OWNER, botId: "bot-growth", title: "Outcome check-in" })
    await store.updateSession(wake.id, { automationId: outcome.automationId })
    await activeRun(store, wake.id, "run-wake")
    const tools = (await call("run-wake", "tools/list")).result!.tools!.map(tool => tool.name)
    for (const name of ["outcome_state", "read_feed", "define_metric", "record_metric", "count_metric"]) {
      assert.ok(tools.includes(name), `${name} should be available to the outcome's bot`)
    }
    const tool = async (name: string, args: Record<string, unknown> = {}) => (await call("run-wake", "tools/call", { name, arguments: args })).result

    const rejected = await tool("record_metric", { id: "downloads_mom", points: [{ date: "2026-12-01", value: 5 }] })
    assert.equal(rejected?.isError, true, "values need a defined metric")
    assert.equal(json(await tool("define_metric", {
      id: "downloads_mom", name: "28-day download growth", unit: "%", howComputed: "last 28d / prior 28d - 1", target: 10, isPrimary: true,
    })).ok, true)
    await tool("define_metric", { id: "weekly", name: "Weekly downloads", howComputed: "sum Mon-Sun", isPrimary: true })
    await tool("define_metric", { id: "downloads_mom", name: "28-day download growth", howComputed: "last 28d / prior 28d - 1", isPrimary: true })
    assert.equal(json(await tool("record_metric", { id: "downloads_mom", points: [
      { date: "2026-12-02", value: 7.8 }, { date: "2026-12-01", value: 5.4 },
    ] })).points, 2)
    assert.equal(json(await tool("record_metric", { id: "downloads_mom", points: [{ date: "2026-12-02", value: 8.1 }] })).points, 2, "same date replaces")
    // A rejected shape names the caller's own field and what it expected, so one retry fixes it.
    const rejection = async (args: Record<string, unknown>) => {
      const result = await tool("record_metric", args)
      assert.equal(result?.isError, true)
      return result!.content[0].text
    }
    assert.match(await rejection({ id: "downloads_mom", date: "2026-12-03", value: 9 }), /Invalid arguments for tool record_metric: Required at points$/)
    assert.match(await rejection({ id: "downloads_mom", points: [{ date: "2026-12-03", value: "9" }] }), /Expected number, received string at points\[0\]\.value$/)
    const offset = await rejection({ id: "downloads_mom", points: [{ date: "2026-12-03", value: 9 }, { date: "2026-12-03T20:00:00+00:00", value: 9 }] })
    assert.match(offset, /Invalid arguments for tool record_metric: Use YYYY-MM-DD or an ISO timestamp\. at points\[1\]\.date$/)
    assert.ok(!offset.includes("metrics"), "the stored document's path is not the caller's")
    const state = json(await tool("outcome_state"))
    assert.equal(state.outcome.id, outcome.id)
    const primary = state.metrics.filter((m: { isPrimary: boolean }) => m.isPrimary)
    assert.deepEqual(primary.map((m: { id: string }) => m.id), ["downloads_mom"], "one primary metric")
    assert.deepEqual(state.metrics.find((m: { id: string }) => m.id === "downloads_mom").recentPoints, [
      { date: "2026-12-01", value: 5.4 }, { date: "2026-12-02", value: 8.1 },
    ])

    // A child the wake spawns works on the same outcome.
    const child = await orchestrator.createSession({ userId: OWNER, botId: "bot-growth", parentSessionId: wake.id, title: "Research" })
    await activeRun(store, child.id, "run-child")
    const recorded = (await call("run-child", "tools/call", { name: "record_metric", arguments: { id: "weekly", points: [{ date: "2026-12-02", value: 90 }] } })).result
    assert.notEqual(recorded?.isError, true)

    const detail = (await app.inject({ method: "GET", url: `/api/outcomes/${outcome.id}` })).json() as OutcomeDetail
    assert.equal(detail.botName, "oss-growth")
    assert.deepEqual(new Set(detail.sessions.map(s => s.id)), new Set([wake.id, child.id]))
  })

  it("keeps people and other bots read-only", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    await botStore(store).upsertBot(bot())
    await botStore(store).upsertBot(bot({ id: "bot-other", name: "other" }))
    const { outcome } = (await app.inject({
      method: "POST", url: "/api/outcomes", payload: { statement: "Docs never lag a release", botId: "bot-growth" },
    })).json()
    await outcomeStore(store).addOutcomePost({ id: "post-1", outcomeId: outcome.id, kind: "win", text: "Docs caught up.", metricId: null, sessionId: null, createdAt: new Date().toISOString() })
    const call = mcp(app, config, store)

    const person = await orchestrator.createSession({ userId: OWNER, title: "Interactive" })
    await activeRun(store, person.id, "run-person")
    const tools = (await call("run-person", "tools/list")).result!.tools!.map(tool => tool.name)
    assert.ok(tools.includes("list_outcomes") && tools.includes("read_feed") && tools.includes("outcome_state"))
    assert.ok(!tools.includes("count_metric") && !tools.includes("define_metric"), "people read the feed, the bot writes it")
    const listed = json((await call("run-person", "tools/call", { name: "list_outcomes", arguments: {} })).result)
    assert.deepEqual(listed.outcomes.map((o: { id: string }) => o.id), [outcome.id])
    const feed = json((await call("run-person", "tools/call", { name: "read_feed", arguments: { outcomeId: outcome.id } })).result)
    assert.equal(feed.posts[0].text, "Docs caught up.")

    // A different bot owned by the same person can't write to this outcome.
    const other = await orchestrator.createSession({ userId: OWNER, botId: "bot-other", title: "Other bot" })
    await activeRun(store, other.id, "run-other")
    const denied = (await call("run-other", "tools/call", { name: "count_metric", arguments: { key: "x" } })).result
    assert.equal(denied?.isError, true)

    // Someone else's session can't read it.
    const stranger = await orchestrator.createSession({ userId: "sam", title: "Stranger" })
    await activeRun(store, stranger.id, "run-stranger")
    const hidden = (await call("run-stranger", "tools/call", { name: "read_feed", arguments: { outcomeId: outcome.id } })).result
    assert.equal(hidden?.isError, true)
    assert.equal((await outcomeStore(store).listOutcomePosts(outcome.id, 10)).length, 1)
  })

  it("lets the owner's chat set one outcome, and every chat with the bot count toward it once", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    await botStore(store).upsertBot(bot({ visibility: "organization" }))
    const call = mcp(app, config, store)
    const use = async (run: string, name: string, args: Record<string, unknown> = {}) =>
      (await call(run, "tools/call", { name, arguments: args })).result
    const names = async (run: string) => (await call(run, "tools/list")).result!.tools!.map(tool => tool.name)

    const chat = await orchestrator.createSession({ userId: OWNER, botId: "bot-growth", isBotChat: true, title: "Support" })
    await activeRun(store, chat.id, "run-chat")
    const metric = { id: "answered", name: "questions answered", kind: "count", howComputed: "one per answered Slack thread" }
    assert.equal(json(await use("run-chat", "set_outcome", { statement: "Support questions answered per day", metric })).ok, true)
    const [outcome] = await outcomeStore(store).listOutcomes(OWNER)
    assert.equal(outcome.cronExpression, null, "no schedule needed")
    assert.equal((await store.listAutomations()).length, 0)
    // Rewording keeps the one outcome and its history.
    assert.equal(json(await use("run-chat", "count_metric", { key: "thread-1" })).today, 1)
    await use("run-chat", "set_outcome", { statement: "Questions answered", metric })
    assert.deepEqual((await outcomeStore(store).listOutcomes(OWNER)).map(o => [o.id, o.statement]), [[outcome.id, "Questions answered"]])

    // A teammate's chat can add to the count, but not see or change the outcome.
    const guest = await orchestrator.createSession({ userId: "sam", botId: "bot-growth", isBotChat: true, title: "Support" })
    await activeRun(store, guest.id, "run-guest")
    assert.ok(!(await names("run-guest")).includes("set_outcome"))
    const [first, second] = await Promise.all(["thread-2", "thread-3"].map(key => use("run-guest", "count_metric", { key })))
    assert.deepEqual([json(first).counted, json(second).counted], [true, true])
    const again = json(await use("run-guest", "count_metric", { key: "thread-2" }))
    assert.deepEqual([again.counted, again.today], [false, 3], "a retry never counts twice")
    assert.equal((await use("run-guest", "outcome_state", { outcomeId: outcome.id }))?.isError, true)
    assert.equal((await use("run-guest", "record_metric", { id: "answered", points: [{ date: "2026-12-01", value: 99 }] }))?.isError, true)
    // A turn from Slack is checked by Slack's rules as it counts, not by how it started. Here Slack admits nobody.
    const thread = await orchestrator.createSession({ userId: "sam", botId: "bot-growth", title: "Slack thread" })
    await activeRun(store, thread.id, "run-thread")
    await store.appendEvent(thread.id, "run-thread", "user_message", { text: "help", source: { kind: "slack", senderId: "U3", linkId: "l", channel: "C1" } })
    assert.equal((await use("run-thread", "count_metric", { key: "thread-9" }))?.isError, true)
    // Losing access to the bot ends it.
    await botStore(store).upsertBot(bot({ visibility: "private" }))
    assert.equal((await use("run-guest", "count_metric", { key: "thread-4" }))?.isError, true)

    const detail = (await app.inject({ method: "GET", url: `/api/outcomes/${outcome.id}` })).json() as OutcomeDetail
    assert.deepEqual(detail.data.metrics[0].points.map(p => p.value), [3])
    assert.doesNotMatch(JSON.stringify(detail), /thread-1/, "what was counted stays on the server")
    // A reading is recorded, never added up.
    await use("run-chat", "set_outcome", { statement: "Failing tests, down to 0", metric: { id: "failing", name: "failing tests", kind: "level", howComputed: "CI on main", target: 0 } })
    assert.equal((await use("run-chat", "count_metric", { key: "x" }))?.isError, true)
    // A second outcome is refused rather than added.
    const extra = await app.inject({ method: "POST", url: "/api/outcomes", payload: { statement: "Another", botId: "bot-growth" } })
    assert.equal(extra.statusCode, 409)
  })

  it("never counts old work again, however much came after, and two requests create one outcome", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    await botStore(store).upsertBot(bot())
    const create = (statement: string) => app.inject({ method: "POST", url: "/api/outcomes", payload: { statement, botId: "bot-growth" } })
    assert.deepEqual((await Promise.all([create("One"), create("Two")])).map(response => response.statusCode).sort(), [201, 409])
    assert.equal((await outcomeStore(store).listOutcomes(OWNER)).length, 1)
    const chat = await orchestrator.createSession({ userId: OWNER, botId: "bot-growth", isBotChat: true, title: "Growth" })
    await activeRun(store, chat.id, "run-chat")
    const call = mcp(app, config, store)
    const use = async (name: string, args: Record<string, unknown>) => json((await call("run-chat", "tools/call", { name, arguments: args })).result)
    await use("set_outcome", { statement: "PRs merged per day", metric: { id: "merged", name: "PRs merged", kind: "count", howComputed: "merged PRs" } })
    for (let n = 0; n < 520; n++) await use("count_metric", { key: `pr-${n}` })
    assert.deepEqual((({ counted, today }) => [counted, today])(await use("count_metric", { key: "pr-0" })), [false, 520])
  })

  it("lets the owner's bot chat manage only that bot's automations", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    await botStore(store).upsertBot(bot())
    await botStore(store).upsertBot(bot({ id: "bot-other", name: "other" }))
    const call = mcp(app, config, store)
    const use = async (run: string, name: string, args: Record<string, unknown> = {}) =>
      (await call(run, "tools/call", { name, arguments: args })).result
    const chat = await orchestrator.createSession({ userId: OWNER, botId: "bot-growth", isBotChat: true, title: "Growth" })
    // A live turn: these tools depend on how it started.
    const live = async (sessionId: string, run: string) => {
      await activeRun(store, sessionId, run)
      await store.appendEvent(sessionId, run, "user_message", { text: "work" })
    }
    await live(chat.id, "run-chat")
    const schedule = { name: "Morning check", prompt: "Check mobile", cronExpression: "0 9 * * *", timezone: "UTC" }
    const { automation } = json(await use("run-chat", "create_automation", schedule))
    assert.equal(automation.botId, "bot-growth", "the schedule belongs to this bot")
    assert.equal(json(await use("run-chat", "create_automation", { ...schedule, botId: null })).automation.botId, "bot-growth")
    assert.equal((await use("run-chat", "create_automation", { ...schedule, botId: "bot-other" }))?.isError, true)
    assert.equal((await use("run-chat", "update_automation", { id: automation.id, botId: null }))?.isError, true, "it can't hand its schedule to Moyai")
    assert.equal((await use("run-chat", "update_automation", { id: automation.id, botId: "bot-other" }))?.isError, true)
    assert.equal(json(await use("run-chat", "update_automation", { id: automation.id, name: "Daily check" })).automation.name, "Daily check")
    const mine = (await app.inject({ method: "POST", url: "/api/automations", payload: schedule })).json().automation
    for (const name of ["update_automation", "delete_automation", "run_automation"]) {
      assert.equal((await use("run-chat", name, { id: mine.id, name: "x" }))?.isError, true, `${name} can't reach a personal automation`)
    }
    // A worker of the bot, and a teammate's chat, get none of these tools.
    const worker = await orchestrator.createSession({ userId: OWNER, botId: "bot-growth", parentSessionId: chat.id, title: "Worker" })
    await live(worker.id, "run-worker")
    await botStore(store).upsertBot(bot({ visibility: "organization" }))
    const guest = await orchestrator.createSession({ userId: "sam", botId: "bot-growth", isBotChat: true, title: "Growth" })
    await live(guest.id, "run-guest")
    // Nor does a wake in the same chat, whose text can come from outside.
    const wake = await orchestrator.createSession({ userId: OWNER, botId: "bot-other", isBotChat: true, title: "Other" })
    await activeRun(store, wake.id, "run-wake")
    await store.appendEvent(wake.id, "run-wake", "user_message", { text: "work", background: true })
    for (const run of ["run-worker", "run-guest", "run-wake"]) {
      const tools = (await call(run, "tools/list")).result!.tools!.map(tool => tool.name)
      assert.ok(!tools.includes("create_automation"), run)
    }
  })

  it("PATCH refuses an invalid timezone with the same message as POST, and stores nothing", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    await store.upsertBot(bot())
    const invalid = "Enter a valid IANA timezone, for example America/Los_Angeles."
    const created = await app.inject({ method: "POST", url: "/api/outcomes", payload: { statement: "Grow downloads", botId: "bot-growth", timezone: "America/Los_Angeles" } })
    assert.equal(created.statusCode, 201, created.body)
    const outcome = created.json().outcome as Outcome
    const patch = (payload: object) => app.inject({ method: "PATCH", url: `/api/outcomes/${outcome.id}`, payload })
    const detail = async () => (await app.inject({ method: "GET", url: `/api/outcomes/${outcome.id}` })).json().outcome as Outcome

    assert.equal((await app.inject({ method: "POST", url: "/api/outcomes", payload: { statement: "x", botId: "bot-growth", timezone: "Mars/Base" } })).statusCode, 400)
    assert.equal((await app.inject({ method: "POST", url: "/api/outcomes", payload: { statement: "x", botId: "bot-growth", timezone: "Mars/Base" } })).json().error, invalid)

    const rejected = await patch({ timezone: "Mars/Base" })
    assert.equal(rejected.statusCode, 400, rejected.body)
    assert.equal(rejected.json().error, invalid)
    assert.equal((await detail()).timezone, "America/Los_Angeles")

    for (const timezone of ["", "   ", "America/Los Angeles", "GMT+25"]) {
      const refused = await patch({ timezone })
      assert.equal(refused.statusCode, 400, `${JSON.stringify(timezone)}: ${refused.body}`)
      if (timezone.trim()) assert.equal(refused.json().error, invalid)
    }
    assert.equal((await detail()).timezone, "America/Los_Angeles")

    const mixed = await patch({ statement: "Changed", state: "paused", timezone: "Mars/Base" })
    assert.equal(mixed.statusCode, 400, mixed.body)
    assert.equal(mixed.json().error, invalid)
    assert.deepEqual(
      (({ statement, state, timezone }) => ({ statement, state, timezone }))(await detail()),
      { statement: "Grow downloads", state: "active", timezone: "America/Los_Angeles" },
      "an invalid timezone rejects the whole PATCH",
    )

    const singapore = await patch({ timezone: "Asia/Singapore" })
    assert.equal(singapore.statusCode, 200, singapore.body)
    assert.equal(singapore.json().outcome.timezone, "Asia/Singapore")
    const padded = await patch({ timezone: " UTC " })
    assert.equal(padded.statusCode, 200, padded.body)
    assert.equal(padded.json().outcome.timezone, "UTC")
    const renamed = await patch({ statement: "Grow downloads 10% MoM", state: "paused" })
    assert.equal(renamed.statusCode, 200, renamed.body)
    assert.deepEqual(
      (({ statement, state, timezone }) => ({ statement, state, timezone }))(renamed.json().outcome),
      { statement: "Grow downloads 10% MoM", state: "paused", timezone: "UTC" },
    )

    const scheduled = await scheduledOutcome({ app, store }, "Keep the schedule")
    const before = (await store.getAutomation(scheduled.automationId))!
    const refusedSchedule = await app.inject({ method: "PATCH", url: `/api/outcomes/${scheduled.id}`, payload: { timezone: "Mars/Base", statement: "Moved" } })
    assert.equal(refusedSchedule.statusCode, 400, refusedSchedule.body)
    assert.equal(refusedSchedule.json().error, invalid)
    assert.equal((await store.getOutcome(scheduled.id))!.timezone, "UTC")
    assert.equal((await store.getOutcome(scheduled.id))!.statement, "Keep the schedule")
    assert.equal((await store.getAutomation(scheduled.automationId))!.timezone, before.timezone)

    const call = mcp(app, config, store)
    const chat = await orchestrator.createSession({ userId: OWNER, botId: "bot-growth", isBotChat: true, title: "Growth" })
    await activeRun(store, chat.id, "run-chat")
    const refusedSet = (await call("run-chat", "tools/call", {
      name: "set_outcome",
      arguments: { statement: "x", timezone: "Mars/Base", metric: { id: "merged", name: "PRs merged", kind: "count", howComputed: "merged PRs" } },
    })).result
    assert.equal(refusedSet?.isError, true)
    const refusedBody = JSON.parse(refusedSet!.content.at(-1)!.text) as { error: string; field?: string }
    assert.equal(refusedBody.error, invalid)
    assert.equal(refusedBody.field, "timezone")
  })
})
