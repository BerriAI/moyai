import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import type { Bot, OutcomeDetail } from "@moyai/shared"
import { loadConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { createServer } from "../index.js"
import { internalMcpAccess } from "../runtime/delegation-access.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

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
  it("creates, pauses and deletes an outcome together with its schedule", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    await store.upsertBot(bot())

    const missing = await app.inject({ method: "POST", url: "/api/outcomes", payload: { statement: "x", botId: "bot-nope" } })
    assert.equal(missing.statusCode, 404)
    const badCron = await app.inject({ method: "POST", url: "/api/outcomes", payload: { statement: "x", botId: "bot-growth", cronExpression: "nope" } })
    assert.equal(badCron.statusCode, 400)
    assert.equal((await store.listOutcomes()).length, 0, "a rejected schedule leaves no outcome behind")

    const created = await app.inject({
      method: "POST", url: "/api/outcomes",
      payload: { statement: "Increase OSS downloads by 10% MoM", botId: "bot-growth", cronExpression: "0 9 */3 * *", timezone: "UTC" },
    })
    assert.equal(created.statusCode, 201, created.body)
    const { outcome } = created.json()
    const automation = (await store.getAutomation(outcome.automationId))!
    assert.equal(automation.botId, "bot-growth")
    assert.equal(automation.cronExpression, "0 9 */3 * *")
    assert.equal(automation.enabled, true)
    assert.match(automation.prompt, /Increase OSS downloads by 10% MoM/)
    assert.match(automation.prompt, new RegExp(outcome.id))

    const list = (await app.inject({ method: "GET", url: "/api/outcomes" })).json()
    assert.deepEqual(list.outcomes.map((o: { id: string; botName: string }) => [o.id, o.botName]), [[outcome.id, "oss-growth"]])

    const paused = await app.inject({ method: "PATCH", url: `/api/outcomes/${outcome.id}`, payload: { state: "paused" } })
    assert.equal(paused.statusCode, 200, paused.body)
    assert.equal((await store.getAutomation(outcome.automationId))!.enabled, false)
    const resumed = await app.inject({ method: "PATCH", url: `/api/outcomes/${outcome.id}`, payload: { state: "active", statement: "Grow downloads 10% MoM" } })
    assert.equal(resumed.statusCode, 200)
    const updated = (await store.getAutomation(outcome.automationId))!
    assert.equal(updated.enabled, true)
    assert.match(updated.prompt, /Grow downloads 10% MoM/)

    assert.equal((await app.inject({ method: "DELETE", url: `/api/outcomes/${outcome.id}` })).statusCode, 200)
    assert.equal(await store.getOutcome(outcome.id), null)
    assert.equal(await store.getAutomation(outcome.automationId), null)
    assert.equal((await app.inject({ method: "GET", url: `/api/outcomes/${outcome.id}` })).statusCode, 404)
  })

  it("lets the outcome's bot build metrics, dashboards and a feed over MCP", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    await store.upsertBot(bot())
    const { outcome } = (await app.inject({
      method: "POST", url: "/api/outcomes", payload: { statement: "Increase OSS downloads by 10% MoM", botId: "bot-growth" },
    })).json()
    const call = mcp(app, config, store)

    // A scheduled wake: the session carries the outcome's automation id.
    const wake = await orchestrator.createSession({ userId: OWNER, botId: "bot-growth", title: "Outcome check-in" })
    await store.updateSession(wake.id, { automationId: outcome.automationId })
    await activeRun(store, wake.id, "run-wake")
    const tools = (await call("run-wake", "tools/list")).result!.tools!.map(tool => tool.name)
    for (const name of ["outcome_state", "read_feed", "define_metric", "record_metric", "upsert_dashboard", "post_feed"]) {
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
    assert.match(await rejection({ id: "downloads_mom", date: "2026-12-03", value: 9 }), /Invalid arguments for tool record_metric: Invalid input: expected array, received undefined at points$/)
    assert.match(await rejection({ id: "downloads_mom", points: [{ date: "2026-12-03", value: "9" }] }), /expected number, received string at points\[0\]\.value$/)
    const offset = await rejection({ id: "downloads_mom", points: [{ date: "2026-12-03", value: 9 }, { date: "2026-12-03T20:00:00+00:00", value: 9 }] })
    assert.match(offset, /Invalid arguments for tool record_metric: Use YYYY-MM-DD or an ISO timestamp\. at points\[1\]\.date$/)
    assert.ok(!offset.includes("metrics"), "the stored document's path is not the caller's")
    const unknown = await tool("upsert_dashboard", { id: "growth", title: "Growth", panels: [{ type: "line", title: "x", metrics: ["nope"] }] })
    assert.equal(unknown?.isError, true)
    assert.equal(json(await tool("upsert_dashboard", { id: "growth", title: "Growth", panels: [
      { type: "stat", title: "Headline", metrics: ["downloads_mom"] },
      { type: "line", title: "Trend", metrics: ["downloads_mom", "weekly"] },
      { type: "note", title: "Read me", text: "Baseline starts Aug 31." },
    ] })).revision, 1)
    assert.equal(json(await tool("upsert_dashboard", { id: "growth", title: "Growth", panels: [{ type: "stat", title: "Headline", metrics: ["downloads_mom"] }] })).revision, 2)
    json(await tool("post_feed", { kind: "finding", text: "Baseline set at +5.4%.", metricId: "downloads_mom" }))

    const state = json(await tool("outcome_state"))
    assert.equal(state.outcome.id, outcome.id)
    const primary = state.metrics.filter((m: { isPrimary: boolean }) => m.isPrimary)
    assert.deepEqual(primary.map((m: { id: string }) => m.id), ["downloads_mom"], "one primary metric")
    assert.deepEqual(state.metrics.find((m: { id: string }) => m.id === "downloads_mom").recentPoints, [
      { date: "2026-12-01", value: 5.4 }, { date: "2026-12-02", value: 8.1 },
    ])
    assert.equal(json(await tool("read_feed")).posts[0].text, "Baseline set at +5.4%.")

    // A child the wake spawns works on the same outcome.
    const child = await orchestrator.createSession({ userId: OWNER, botId: "bot-growth", parentSessionId: wake.id, title: "Research" })
    await activeRun(store, child.id, "run-child")
    const childPost = (await call("run-child", "tools/call", { name: "post_feed", arguments: { kind: "update", text: "Research started." } })).result
    assert.notEqual(childPost?.isError, true)

    const detail = (await app.inject({ method: "GET", url: `/api/outcomes/${outcome.id}` })).json() as OutcomeDetail
    assert.equal(detail.botName, "oss-growth")
    assert.deepEqual(detail.data.dashboards.map(d => [d.id, d.revision]), [["growth", 2]])
    assert.deepEqual(detail.feed.map(p => p.text), ["Research started.", "Baseline set at +5.4%."])
    assert.equal(detail.feed[1].sessionId, wake.id)
    assert.deepEqual(new Set(detail.sessions.map(s => s.id)), new Set([wake.id, child.id]))
  })

  it("keeps people and other bots read-only", async t => {
    const { app, store, orchestrator, config, close } = await fixture()
    t.after(close)
    await store.upsertBot(bot())
    await store.upsertBot(bot({ id: "bot-other", name: "other" }))
    const { outcome } = (await app.inject({
      method: "POST", url: "/api/outcomes", payload: { statement: "Docs never lag a release", botId: "bot-growth" },
    })).json()
    await store.addOutcomePost({ id: "post-1", outcomeId: outcome.id, kind: "win", text: "Docs caught up.", metricId: null, sessionId: null, createdAt: new Date().toISOString() })
    const call = mcp(app, config, store)

    const person = await orchestrator.createSession({ userId: OWNER, title: "Interactive" })
    await activeRun(store, person.id, "run-person")
    const tools = (await call("run-person", "tools/list")).result!.tools!.map(tool => tool.name)
    assert.ok(tools.includes("list_outcomes") && tools.includes("read_feed") && tools.includes("outcome_state"))
    assert.ok(!tools.includes("post_feed") && !tools.includes("define_metric"), "people read the feed, the bot writes it")
    const listed = json((await call("run-person", "tools/call", { name: "list_outcomes", arguments: {} })).result)
    assert.deepEqual(listed.outcomes.map((o: { id: string }) => o.id), [outcome.id])
    const feed = json((await call("run-person", "tools/call", { name: "read_feed", arguments: { outcomeId: outcome.id } })).result)
    assert.equal(feed.posts[0].text, "Docs caught up.")

    // A different bot owned by the same person can't write to this outcome.
    const other = await orchestrator.createSession({ userId: OWNER, botId: "bot-other", title: "Other bot" })
    await activeRun(store, other.id, "run-other")
    const denied = (await call("run-other", "tools/call", { name: "post_feed", arguments: { kind: "update", text: "hi" } })).result
    assert.equal(denied?.isError, true)

    // Someone else's session can't read it.
    const stranger = await orchestrator.createSession({ userId: "sam", title: "Stranger" })
    await activeRun(store, stranger.id, "run-stranger")
    const hidden = (await call("run-stranger", "tools/call", { name: "read_feed", arguments: { outcomeId: outcome.id } })).result
    assert.equal(hidden?.isError, true)
    assert.equal((await store.listOutcomePosts(outcome.id, 10)).length, 1)
  })
})
