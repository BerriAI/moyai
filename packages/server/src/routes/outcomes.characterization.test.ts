import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import type { Automation, Outcome, OutcomeDetail, OutcomePost, OutcomeSummary } from "@moyai/shared"
import { OWNER, bot, orchestrationMcp, ownerTurn, seedFeedPost, seedOwnSchedule, testServer } from "./goals-outcomes.fixture.js"
import { botStore } from "../plugins/bots/store.js"

// Characterization tests for outcomes, written before outcomes move off the
// shared Store into their own slice (#2114). They pin what the /api/outcomes
// routes and the bot's outcome tools answer today. What was stored is read
// back through those same routes and tools, so a move between files or
// packages must leave every test green.

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const RETRY = "Fix the rejected input before calling this tool again. Do not retry the unchanged call."

async function fixture(t: TestContext) {
  const server = await testServer()
  t.after(server.close)
  const { app, store, orchestrator } = server
  await botStore(store).upsertBot(bot())
  const mcp = orchestrationMcp(server)
  const api = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, payload?: object) => {
    const response = await app.inject({ method, url: `/api/outcomes${path}`, ...(payload && { payload }) })
    return { status: response.statusCode, body: response.json() }
  }
  const create = async (statement: string, botId = "bot-growth", extra: object = {}) => {
    // Outcomes are listed newest first by creation time; keep two of them from sharing a millisecond.
    await new Promise(resolve => setTimeout(resolve, 2))
    const { status, body } = await api("POST", "", { statement, botId, ...extra })
    assert.equal(status, 201, JSON.stringify(body))
    return body.outcome as Outcome
  }
  const list = async () => (await api("GET", "")).body.outcomes as OutcomeSummary[]
  const detail = async (id: string) => {
    const { status, body } = await api("GET", `/${id}`)
    assert.equal(status, 200, JSON.stringify(body))
    return body as OutcomeDetail
  }
  /** The owner's own chat with a bot, with one running turn: the turn that may set and write the bot's outcome. */
  const botChat = async (botId = "bot-growth", userId = OWNER) => {
    const session = await orchestrator.createSession({ userId, botId, isBotChat: true, title: "Bot chat" })
    return { session, run: await ownerTurn(server, session) }
  }
  return { server, mcp, api, create, list, detail, botChat }
}

const metric = (patch: object = {}) => ({ id: "merged", name: "PRs merged", howComputed: "merged pull requests", ...patch })

describe("outcomes: the /api/outcomes routes", () => {
  it("POST creates an active outcome without a schedule, and the list and detail routes show it", async t => {
    const f = await fixture(t)
    assert.deepEqual(await f.api("GET", ""), { status: 200, body: { outcomes: [] } })

    const { status, body } = await f.api("POST", "", { statement: "  Grow OSS downloads 10% MoM  ", botId: "bot-growth" })
    assert.equal(status, 201)
    const outcome = body.outcome as Outcome
    assert.match(outcome.id, /^outcome-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.match(outcome.createdAt, ISO)
    assert.deepEqual(body, { outcome: {
      id: outcome.id, ownerId: OWNER, botId: "bot-growth", statement: "Grow OSS downloads 10% MoM", state: "active",
      automationId: null, cronExpression: null, timezone: "UTC", createdAt: outcome.createdAt, updatedAt: outcome.createdAt,
    } })

    assert.deepEqual(await f.list(), [{ ...outcome, botName: "oss-growth", primary: null, lastPostAt: null }])
    assert.deepEqual(await f.detail(outcome.id), {
      outcome, botName: "oss-growth", data: { metrics: [], dashboards: [] }, feed: [], sessions: [], nextRunAt: null,
    })
    assert.equal((await f.server.store.listAutomations()).length, 0, "an outcome brings no automation with it")
  })

  it("POST refuses a bad request with the status and message the form shows, and stores nothing", async t => {
    const f = await fixture(t)
    await botStore(f.server.store).upsertBot(bot({ id: "bot-off", name: "off", enabled: false }))
    await botStore(f.server.store).upsertBot(bot({ id: "bot-sam", name: "sams", ownerId: "sam" }))
    const cases: Array<[unknown, number, string]> = [
      [undefined, 400, "Required"],
      [{}, 400, "Required"],
      [{ statement: "x" }, 400, "Required"],
      [{ statement: "   ", botId: "bot-growth" }, 400, "Describe the outcome."],
      [{ statement: 5, botId: "bot-growth" }, 400, "Expected string, received number"],
      [{ statement: "y".repeat(2001), botId: "bot-growth" }, 400, "String must contain at most 2000 character(s)"],
      [{ statement: "x", botId: "" }, 400, "Choose a bot."],
      [{ statement: "x", botId: "bot-growth", timezone: "Mars/Base" }, 400, "Enter a valid IANA timezone, for example America/Los_Angeles."],
      [{ statement: "x", botId: "bot-growth", cronExpression: "0 9 * * *" }, 400, "Unrecognized key(s) in object: 'cronExpression'"],
      [{ statement: "x", botId: "bot-off" }, 400, "Choose an available bot."],
      [{ statement: "x", botId: "bot-missing" }, 404, "Bot not found"],
      [{ statement: "x", botId: "bot-sam" }, 404, "Bot not found"],
    ]
    for (const [payload, status, error] of cases) {
      assert.deepEqual(await f.api("POST", "", payload as object | undefined), { status, body: { error } }, JSON.stringify(payload))
    }
    assert.deepEqual(await f.list(), [])
    // The longest statement and a real timezone are accepted as given.
    const long = await f.create("y".repeat(2000), "bot-growth", { timezone: "America/Los_Angeles" })
    assert.deepEqual([long.statement.length, long.timezone], [2000, "America/Los_Angeles"])
  })

  it("a bot has one active outcome: a second is refused, and a finished one makes room for the next", async t => {
    const f = await fixture(t)
    await botStore(f.server.store).upsertBot(bot({ id: "bot-docs", name: "docs" }))
    const first = await f.create("Grow downloads")
    assert.deepEqual(await f.api("POST", "", { statement: "Another", botId: "bot-growth" }),
      { status: 409, body: { error: "This bot already has an outcome. Change it in the bot's chat." } })
    const docs = await f.create("Docs never lag a release", "bot-docs")
    assert.deepEqual((await f.list()).map(outcome => [outcome.id, outcome.botName]), [[docs.id, "docs"], [first.id, "oss-growth"]], "newest first, each with its bot's name")

    assert.equal((await f.api("PATCH", `/${first.id}`, { state: "done" })).body.outcome.state, "done")
    const second = await f.create("Grow stars")
    assert.deepEqual((await f.list()).map(outcome => [outcome.id, outcome.state]), [[second.id, "active"], [docs.id, "active"], [first.id, "done"]])
    // The bot's tools now work on the new outcome, and leave the finished one's numbers alone.
    const chat = await f.botChat()
    assert.deepEqual(await f.mcp.ok(chat.run, "set_outcome", { statement: "Grow stars fast", metric: metric({ id: "stars", name: "Stars", kind: "level" }) }), { ok: true, outcomeId: second.id })
    assert.equal((await f.detail(first.id)).outcome.statement, "Grow downloads")
    assert.deepEqual((await f.detail(first.id)).data.metrics, [])
  })

  it("PATCH changes the statement, state and timezone, and answers with the whole outcome", async t => {
    const f = await fixture(t)
    const outcome = await f.create("Grow downloads")
    const patch = (payload: object) => f.api("PATCH", `/${outcome.id}`, payload)

    const renamed = await patch({ statement: "  Grow downloads 10% MoM  ", timezone: "Europe/Paris" })
    assert.equal(renamed.status, 200)
    assert.match(renamed.body.outcome.updatedAt, ISO)
    assert.deepEqual(renamed.body, { outcome: { ...outcome, statement: "Grow downloads 10% MoM", timezone: "Europe/Paris", updatedAt: renamed.body.outcome.updatedAt } })
    assert.ok(renamed.body.outcome.updatedAt >= outcome.updatedAt)
    for (const state of ["paused", "done", "active"]) {
      assert.deepEqual((await patch({ state })).body.outcome, { ...(await f.detail(outcome.id)).outcome, state })
    }
    const unchanged = await patch({})
    assert.deepEqual(unchanged.body.outcome, { ...renamed.body.outcome, updatedAt: unchanged.body.outcome.updatedAt }, "an empty change is accepted and only touches updatedAt")

    const stored = (await f.detail(outcome.id)).outcome
    const refusals: Array<[object, string]> = [
      [{ botId: "bot-other" }, "Unrecognized key(s) in object: 'botId'"],
      [{ id: "outcome-mine" }, "Unrecognized key(s) in object: 'id'"],
      [{ statement: " " }, "String must contain at least 1 character(s)"],
      [{ statement: "y".repeat(2001) }, "String must contain at most 2000 character(s)"],
      [{ state: "archived" }, "Invalid enum value. Expected 'active' | 'paused' | 'done', received 'archived'"],
      [{ timezone: "" }, "String must contain at least 1 character(s)"],
      [{ cronExpression: "" }, "String must contain at least 1 character(s)"],
    ]
    for (const [payload, error] of refusals) assert.deepEqual(await patch(payload), { status: 400, body: { error } }, JSON.stringify(payload))
    assert.deepEqual((await f.detail(outcome.id)).outcome, stored, "a refused change stores nothing")
  })

  it("DELETE removes the outcome with its numbers and feed, and every route then answers 404", async t => {
    const f = await fixture(t)
    const outcome = await f.create("Grow downloads")
    const chat = await f.botChat()
    await f.mcp.ok(chat.run, "define_metric", metric({ kind: "count", isPrimary: true }))
    await f.mcp.ok(chat.run, "count_metric", { key: "pr-1" })
    await seedFeedPost(f.server, { id: "post-1", outcomeId: outcome.id, kind: "win", text: "First merge.", metricId: null, sessionId: null, createdAt: "2026-12-01T10:00:00.000Z" })

    assert.deepEqual(await f.api("DELETE", `/${outcome.id}`), { status: 200, body: { ok: true } })
    const gone = { status: 404, body: { error: "Outcome not found" } }
    assert.deepEqual(await f.api("GET", `/${outcome.id}`), gone)
    assert.deepEqual(await f.api("PATCH", `/${outcome.id}`, { state: "paused" }), gone)
    assert.deepEqual(await f.api("DELETE", `/${outcome.id}`), gone)
    assert.deepEqual(await f.api("POST", `/${outcome.id}/run`), gone)
    assert.deepEqual(await f.list(), [])
    assert.deepEqual(await f.mcp.refused(chat.run, "count_metric", { key: "pr-2" }), { error: "This bot has no outcome to count toward." })

    // The bot starts over: the next outcome inherits neither numbers, counted work nor posts.
    const next = await f.create("Grow stars")
    assert.deepEqual(await f.detail(next.id), { outcome: next, botName: "oss-growth", data: { metrics: [], dashboards: [] }, feed: [], sessions: [], nextRunAt: null })
    await f.mcp.ok(chat.run, "define_metric", metric({ kind: "count", isPrimary: true }))
    assert.equal((await f.mcp.ok(chat.run, "count_metric", { key: "pr-1" })).counted, true, "work counted toward the deleted outcome counts afresh")
  })

  it("keeps one owner's outcomes out of another owner's routes", async t => {
    const f = await fixture(t)
    await botStore(f.server.store).upsertBot(bot({ id: "bot-sam", name: "sams", ownerId: "sam" }))
    const mine = await f.create("Grow downloads")
    // Sam's bot gets its outcome the only way another person's can be made here: from Sam's own chat with it.
    const sam = await f.botChat("bot-sam", "sam")
    const { outcomeId: theirs } = await f.mcp.ok(sam.run, "set_outcome", { statement: "Sam's number", metric: metric({ kind: "level" }) })
    assert.notEqual(theirs, mine.id)

    assert.deepEqual((await f.list()).map(outcome => outcome.id), [mine.id])
    const hidden = { status: 404, body: { error: "Outcome not found" } }
    assert.deepEqual(await f.api("GET", `/${theirs}`), hidden)
    assert.deepEqual(await f.api("PATCH", `/${theirs}`, { statement: "Mine now" }), hidden)
    assert.deepEqual(await f.api("POST", `/${theirs}/run`), hidden)
    assert.deepEqual(await f.api("DELETE", `/${theirs}`), hidden)
    // Sam's outcome is untouched, and the owner's tools cannot read it by id either.
    assert.equal((await f.mcp.ok(sam.run, "outcome_state")).outcome.statement, "Sam's number")
    const chat = await f.botChat()
    assert.deepEqual(await f.mcp.refused(chat.run, "outcome_state", { outcomeId: theirs }),
      { error: "Outcome not found.", message: "Do not retry this outcomeId. Call list_outcomes to find an outcome in your scope.", retryable: false })
    assert.deepEqual((await f.mcp.ok(chat.run, "list_outcomes")).outcomes.map((outcome: Outcome) => outcome.id), [mine.id])
  })

  it("POST /:id/run needs the outcome to have its own schedule, and the detail route says when that schedule next runs", async t => {
    const f = await fixture(t)
    const outcome = await f.create("Grow downloads")
    assert.deepEqual(await f.api("POST", `/${outcome.id}/run`), { status: 409, body: { error: "This outcome has no schedule." } })
    assert.deepEqual(await f.api("POST", "/outcome-missing/run"), { status: 404, body: { error: "Outcome not found" } })
    assert.equal((await f.detail(outcome.id)).nextRunAt, null)

    const { automation } = (await f.server.app.inject({ method: "POST", url: "/api/automations", payload: {
      name: "Outcome", prompt: "Check in on the outcome.", botId: "bot-growth", cronExpression: "0 9 * * *", timezone: "UTC",
    } })).json() as { automation: Automation }
    const scheduled = await seedOwnSchedule(f.server, outcome, automation.id, "0 9 * * *")
    const next = (await f.detail(outcome.id)).nextRunAt
    assert.ok(next && ISO.test(next) && Date.parse(next) > Date.now(), `expected a future run, got ${next}`)
    assert.match(next, /T09:00:00\.000Z$/)
    assert.deepEqual((await f.detail(outcome.id)).outcome, { ...outcome, automationId: automation.id, cronExpression: "0 9 * * *" })
    assert.deepEqual(scheduled.automationId, automation.id)
    // A paused outcome is not going to run, so it shows no next run.
    await f.api("PATCH", `/${outcome.id}`, { state: "paused" })
    assert.equal((await f.detail(outcome.id)).nextRunAt, null)
  })

  it("shows an outcome's old feed posts newest first, at most a hundred, and the list carries the newest post's time", async t => {
    const f = await fixture(t)
    const outcome = await f.create("Grow downloads")
    const at = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 60_000).toISOString()
    const posts: OutcomePost[] = Array.from({ length: 103 }, (_, n) => ({
      id: `post-${String(n).padStart(3, "0")}`, outcomeId: outcome.id, kind: n % 2 ? "finding" : "update",
      text: `post ${n}`, metricId: n === 102 ? "merged" : null, sessionId: n === 102 ? "sess-1" : null, createdAt: at(n),
    }))
    for (const post of posts) await seedFeedPost(f.server, post)

    const { feed } = await f.detail(outcome.id)
    assert.equal(feed.length, 100)
    assert.deepEqual(feed[0], posts[102], "a post comes back exactly as it was stored")
    assert.deepEqual(feed.map(post => post.id), posts.slice(3).reverse().map(post => post.id))
    assert.equal((await f.list())[0].lastPostAt, at(102))

    // The bot pages through the same feed with read_feed: twenty at a time unless it asks, older than `before`.
    const chat = await f.botChat()
    const read = async (args: Record<string, unknown> = {}) => (await f.mcp.ok(chat.run, "read_feed", args)).posts as OutcomePost[]
    assert.deepEqual(await read(), posts.slice(83).reverse())
    assert.deepEqual((await read({ limit: 2 })).map(post => post.text), ["post 102", "post 101"])
    assert.deepEqual((await read({ limit: 3, before: at(101) })).map(post => post.text), ["post 100", "post 99", "post 98"], "`before` is exclusive")
    assert.deepEqual(await read({ before: at(0) }), [])
    assert.deepEqual(await read({ outcomeId: outcome.id, limit: 1 }), [posts[102]])
    assert.equal((await read({ limit: 100 })).length, 100)
    assert.match((await f.mcp.refused(chat.run, "read_feed", { limit: 101 })).error, /Invalid arguments for tool read_feed/)
  })
})

describe("outcomes: the bot's tools", () => {
  it("set_outcome gives a bot its outcome and main number, and setting it again changes the words without losing the history", async t => {
    const f = await fixture(t)
    const chat = await f.botChat()
    assert.deepEqual(await f.mcp.refused(chat.run, "outcome_state"),
      { error: "This session isn't working on an outcome.", message: "Do not retry without outcomeId. Pass outcomeId or call list_outcomes.", retryable: false })

    const set = await f.mcp.ok(chat.run, "set_outcome", { statement: "  PRs merged per day  ", metric: metric({ kind: "count", unit: "PRs", target: 5 }) })
    const [listed] = await f.list()
    assert.deepEqual(set, { ok: true, outcomeId: listed.id })
    const created = await f.detail(listed.id)
    assert.deepEqual(created.outcome, {
      id: listed.id, ownerId: OWNER, botId: "bot-growth", statement: "PRs merged per day", state: "active",
      automationId: null, cronExpression: null, timezone: "UTC", createdAt: created.outcome.createdAt, updatedAt: created.outcome.updatedAt,
    })
    const [main] = created.data.metrics
    assert.deepEqual(created.data, { metrics: [{
      id: "merged", name: "PRs merged", unit: "PRs", howComputed: "merged pull requests", kind: "count", target: 5,
      isPrimary: true, points: [], updatedAt: main.updatedAt,
    }], dashboards: [] })
    assert.deepEqual(listed.primary, { id: "merged", name: "PRs merged", unit: "PRs", target: 5, latest: null })

    await f.mcp.ok(chat.run, "record_metric", { id: "merged", points: [{ date: "2026-12-01", value: 4 }] })
    // Same metric id: the outcome keeps its id and the number keeps its points, unit and target.
    assert.deepEqual(await f.mcp.ok(chat.run, "set_outcome", {
      statement: "Pull requests merged", timezone: "Asia/Tokyo", metric: { id: "merged", name: "Merged PRs", howComputed: "GitHub search", kind: "count" },
    }), { ok: true, outcomeId: listed.id })
    const reworded = await f.detail(listed.id)
    assert.deepEqual([reworded.outcome.statement, reworded.outcome.timezone, reworded.outcome.createdAt], ["Pull requests merged", "Asia/Tokyo", created.outcome.createdAt])
    assert.deepEqual(reworded.data.metrics.map(({ updatedAt: _updatedAt, ...rest }) => rest), [{
      id: "merged", name: "Merged PRs", unit: "PRs", howComputed: "GitHub search", kind: "count", target: 5, isPrimary: true, points: [{ date: "2026-12-01", value: 4 }],
    }])
    // A new metric id becomes the main number; the old one stays, no longer primary. The timezone is kept unless given.
    await f.mcp.ok(chat.run, "set_outcome", { statement: "Failing tests, down to 0", metric: { id: "failing", name: "Failing tests", howComputed: "CI on main", kind: "level", target: 0 } })
    const changed = await f.detail(listed.id)
    assert.equal(changed.outcome.timezone, "Asia/Tokyo")
    assert.deepEqual(changed.data.metrics.map(m => [m.id, m.kind, m.isPrimary, m.points.length]), [["merged", "count", false, 1], ["failing", "level", true, 0]])
    assert.deepEqual((await f.list()).map(outcome => [outcome.id, outcome.primary]), [[listed.id, { id: "failing", name: "Failing tests", unit: "", target: 0, latest: null }]])

    const before = await f.detail(listed.id)
    assert.deepEqual(await f.mcp.refused(chat.run, "set_outcome", { statement: "x", timezone: "Mars/Base", metric: metric({ kind: "count" }) }),
      { error: "Enter a valid IANA timezone, for example America/Los_Angeles.", field: "timezone", retryable: false, message: RETRY })
    assert.deepEqual(await f.mcp.refused(chat.run, "set_outcome", { statement: "x", metric: metric({ id: "has spaces", kind: "count" }) }),
      { error: "Use letters, numbers, dot, dash or underscore.", field: "metric.id", retryable: false, message: RETRY })
    assert.deepEqual(await f.mcp.refused(chat.run, "set_outcome", { statement: "  ", metric: metric({ kind: "count" }) }),
      { error: "String must contain at least 1 character(s)", field: "statement", retryable: false, message: RETRY })
    assert.deepEqual(await f.detail(listed.id), before, "a refused change stores nothing")
  })

  it("define_metric fills in defaults, updates a metric in place, and keeps exactly one primary", async t => {
    const f = await fixture(t)
    const outcome = await f.create("Grow downloads")
    const chat = await f.botChat()
    const metrics = async () => (await f.detail(outcome.id)).data.metrics.map(({ updatedAt: _updatedAt, ...rest }) => rest)

    assert.deepEqual(await f.mcp.ok(chat.run, "define_metric", { id: "weekly", name: "  Weekly downloads  ", howComputed: "  sum Mon-Sun  " }), { ok: true })
    assert.deepEqual(await metrics(), [{ id: "weekly", name: "Weekly downloads", unit: "", howComputed: "sum Mon-Sun", kind: "level", target: null, isPrimary: false, points: [] }])
    assert.deepEqual((await f.list())[0].primary, { id: "weekly", name: "Weekly downloads", unit: "", target: null, latest: null }, "with no primary marked, the first metric is the headline")

    await f.mcp.ok(chat.run, "define_metric", { id: "growth", name: "28-day growth", unit: "%", howComputed: "last 28d / prior 28d - 1", target: 10, isPrimary: true })
    await f.mcp.ok(chat.run, "record_metric", { id: "weekly", points: [{ date: "2026-12-01", value: 90 }] })
    // Redefining keeps the points and every field the call leaves out, and moves the metric to the end.
    await f.mcp.ok(chat.run, "define_metric", { id: "weekly", name: "Downloads per week", howComputed: "sum Mon-Sun", isPrimary: true })
    assert.deepEqual(await metrics(), [
      { id: "growth", name: "28-day growth", unit: "%", howComputed: "last 28d / prior 28d - 1", kind: "level", target: 10, isPrimary: false, points: [] },
      { id: "weekly", name: "Downloads per week", unit: "", howComputed: "sum Mon-Sun", kind: "level", target: null, isPrimary: true, points: [{ date: "2026-12-01", value: 90 }] },
    ])
    await f.mcp.ok(chat.run, "define_metric", { id: "growth", name: "28-day growth", howComputed: "last 28d / prior 28d - 1" })
    assert.deepEqual((await metrics()).map(m => [m.id, m.unit, m.target, m.isPrimary]), [["weekly", "", null, true], ["growth", "%", 10, false]])

    const state = await f.mcp.ok(chat.run, "outcome_state")
    assert.deepEqual(state.outcome, { id: outcome.id, statement: "Grow downloads", state: "active", createdAt: outcome.createdAt })
    assert.match(state.today, /^\d{4}-\d{2}-\d{2}$/)
    assert.deepEqual(state.metrics.map(({ updatedAt: _updatedAt, ...rest }: { updatedAt: string }) => rest), [
      { id: "weekly", name: "Downloads per week", unit: "", howComputed: "sum Mon-Sun", kind: "level", target: null, isPrimary: true, pointCount: 1, recentPoints: [{ date: "2026-12-01", value: 90 }] },
      { id: "growth", name: "28-day growth", unit: "%", howComputed: "last 28d / prior 28d - 1", kind: "level", target: 10, isPrimary: false, pointCount: 0, recentPoints: [] },
    ])
    assert.deepEqual(Object.keys(state), ["outcome", "today", "metrics"])

    for (const invalid of [{ name: "No id", howComputed: "h" }, { id: "x", name: "n" }, { id: "x", name: "n", howComputed: "h", kind: "gauge" }]) {
      const refusal = await f.mcp.refused(chat.run, "define_metric", invalid)
      assert.match(refusal.error, /Invalid arguments for tool define_metric/)
    }
    // An id with a space in it is refused too; only the refusal is pinned, not its wording.
    assert.equal((await f.mcp.raw(chat.run, "define_metric", { id: "bad id", name: "n", howComputed: "h" })).isError, true)
    assert.deepEqual((await metrics()).map(m => m.id), ["weekly", "growth"])
  })

  it("an outcome holds at most fifty metrics, and a full one can still be redefined", async t => {
    const f = await fixture(t)
    const outcome = await f.create("Grow downloads")
    const chat = await f.botChat()
    for (let n = 0; n < 50; n++) await f.mcp.ok(chat.run, "define_metric", { id: `m${n}`, name: `Metric ${n}`, howComputed: "counted" })
    assert.deepEqual(await f.mcp.refused(chat.run, "define_metric", { id: "m50", name: "One too many", howComputed: "counted" }),
      { error: "An outcome can have at most 50 metrics.", field: "id", retryable: false, message: RETRY })
    assert.deepEqual(await f.mcp.ok(chat.run, "define_metric", { id: "m0", name: "Renamed", howComputed: "counted" }), { ok: true })
    const ids = (await f.detail(outcome.id)).data.metrics.map(m => m.id)
    assert.deepEqual([ids.length, ids.at(-1), ids.includes("m50")], [50, "m0", false])
  })

  it("record_metric keeps one value per date in date order, replaces a date it is given again, and keeps the newest thousand", async t => {
    const f = await fixture(t)
    const outcome = await f.create("Grow downloads")
    const chat = await f.botChat()
    const points = async () => (await f.detail(outcome.id)).data.metrics.find(m => m.id === "weekly")!.points

    assert.deepEqual(await f.mcp.refused(chat.run, "record_metric", { id: "weekly", points: [{ date: "2026-12-01", value: 5 }] }),
      { error: "Define metric \"weekly\" first with define_metric.", field: "id", retryable: false, message: RETRY })
    await f.mcp.ok(chat.run, "define_metric", { id: "weekly", name: "Weekly downloads", howComputed: "sum Mon-Sun", isPrimary: true })

    assert.deepEqual(await f.mcp.ok(chat.run, "record_metric", { id: "weekly", points: [
      { date: "2026-12-03", value: 7.5 }, { date: "2026-12-01", value: -2 }, { date: "2026-12-02T20:00:00Z", value: 0 },
    ] }), { ok: true, points: 3 })
    assert.deepEqual(await points(), [{ date: "2026-12-01", value: -2 }, { date: "2026-12-02T20:00:00Z", value: 0 }, { date: "2026-12-03", value: 7.5 }])
    assert.deepEqual(await f.mcp.ok(chat.run, "record_metric", { id: "weekly", points: [{ date: "2026-12-03", value: 8 }, { date: "2026-12-03", value: 9 }] }), { ok: true, points: 3 })
    assert.deepEqual((await points()).at(-1), { date: "2026-12-03", value: 9 }, "the last value given for a date wins")
    assert.deepEqual((await f.list())[0].primary?.latest, { date: "2026-12-03", value: 9 }, "the list shows the newest point")

    for (const invalid of [
      { id: "weekly", points: [] },
      { id: "weekly", points: [{ date: "03/12/2026", value: 1 }] },
      { id: "weekly", points: [{ date: "2026-12-04", value: "1" }] },
      { id: "weekly", date: "2026-12-04", value: 1 },
    ]) assert.match((await f.mcp.refused(chat.run, "record_metric", invalid)).error, /Invalid arguments for tool record_metric/)
    assert.equal((await points()).length, 3)

    // outcome_state returns the last twelve points unless asked for another number.
    const day = (n: number) => new Date(Date.UTC(2020, 0, 1) + n * 86_400_000).toISOString().slice(0, 10)
    const batch = Array.from({ length: 1000 }, (_, n) => ({ date: day(n), value: n }))
    assert.deepEqual(await f.mcp.ok(chat.run, "record_metric", { id: "weekly", points: batch }), { ok: true, points: 1000 }, "the three 2026 points push the three oldest out")
    const kept = await points()
    assert.deepEqual([kept.length, kept[0], kept.at(-1)], [1000, { date: day(3), value: 3 }, { date: "2026-12-03", value: 9 }])
    const recent = async (args: Record<string, unknown> = {}) => (await f.mcp.ok(chat.run, "outcome_state", args)).metrics[0]
    assert.deepEqual([(await recent()).pointCount, (await recent()).recentPoints.length, (await recent()).recentPoints.at(-1)], [1000, 12, { date: "2026-12-03", value: 9 }])
    assert.deepEqual((await recent({ recentPoints: 2 })).recentPoints, [{ date: "2026-12-02T20:00:00Z", value: 0 }, { date: "2026-12-03", value: 9 }])
    assert.equal((await recent({ recentPoints: 200 })).recentPoints.length, 200)
  })

  it("count_metric adds finished work to the outcome's own day, once per key and per metric", async t => {
    const f = await fixture(t)
    const outcome = await f.create("PRs merged per day", "bot-growth", { timezone: "Asia/Tokyo" })
    const chat = await f.botChat()
    const count = (args: Record<string, unknown>) => f.mcp.ok(chat.run, "count_metric", args)
    // Half past eleven at night in UTC is already the next morning in Tokyo.
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-06-15T23:30:00Z") })

    assert.deepEqual(await f.mcp.refused(chat.run, "count_metric", { key: "pr-1" }),
      { error: "This outcome has no number yet.", field: "id", retryable: false, message: RETRY })
    await f.mcp.ok(chat.run, "define_metric", metric({ kind: "count", isPrimary: true }))
    await f.mcp.ok(chat.run, "define_metric", { id: "reviews", name: "Reviews", howComputed: "reviews left", kind: "count" })
    await f.mcp.ok(chat.run, "define_metric", { id: "open", name: "Open PRs", howComputed: "open pull requests" })

    assert.deepEqual(await count({ key: "pr-1" }), { counted: true, day: "2026-06-16", today: 1 })
    assert.deepEqual(await count({ key: "pr-2", amount: 3 }), { counted: true, day: "2026-06-16", today: 4 })
    assert.deepEqual(await count({ key: "pr-1", amount: 50 }), { counted: false, day: "2026-06-16", today: 4 }, "a repeated key never counts twice")
    assert.deepEqual(await count({ key: "pr-1", id: "merged" }), { counted: false, day: "2026-06-16", today: 4 }, "naming the main number is the same as leaving it out")
    assert.deepEqual(await count({ key: "pr-1", id: "reviews" }), { counted: true, day: "2026-06-16", today: 1 }, "the same key counts once toward each metric")
    assert.equal((await f.mcp.ok(chat.run, "outcome_state")).today, "2026-06-16")

    assert.deepEqual(await f.mcp.refused(chat.run, "count_metric", { key: "pr-3", id: "open" }),
      { error: "\"open\" is a reading, not a count. Save its current value with record_metric.", field: "id", retryable: false, message: RETRY })
    assert.deepEqual(await f.mcp.refused(chat.run, "count_metric", { key: "pr-3", id: "nope" }),
      { error: "Define metric \"nope\" first with define_metric.", field: "id", retryable: false, message: RETRY })
    for (const invalid of [{}, { key: " " }, { key: "pr-3", amount: 0 }, { key: "pr-3", amount: 1001 }, { key: "pr-3", amount: 1.5 }]) {
      assert.equal((await f.mcp.raw(chat.run, "count_metric", invalid)).isError, true, JSON.stringify(invalid))
    }
    // A refused count claims nothing: the same work can still be counted afterwards.
    assert.deepEqual(await count({ key: "pr-3" }), { counted: true, day: "2026-06-16", today: 5 })

    // The next day starts a new point, and yesterday's work is still remembered.
    t.mock.timers.setTime(Date.parse("2026-06-16T23:30:00Z"))
    assert.deepEqual(await count({ key: "pr-4" }), { counted: true, day: "2026-06-17", today: 1 })
    assert.deepEqual(await count({ key: "pr-1" }), { counted: false, day: "2026-06-17", today: 1 })
    // Renaming the number keeps what was counted toward it.
    await f.mcp.ok(chat.run, "define_metric", metric({ name: "Merged", kind: "count", isPrimary: true }))
    assert.deepEqual(await count({ key: "pr-4" }), { counted: false, day: "2026-06-17", today: 1 })

    const { data } = await f.detail(outcome.id)
    assert.deepEqual(data.metrics.map(m => [m.id, m.points]), [
      ["reviews", [{ date: "2026-06-16", value: 1 }]],
      ["open", []],
      ["merged", [{ date: "2026-06-16", value: 5 }, { date: "2026-06-17", value: 1 }]],
    ])
    assert.doesNotMatch(JSON.stringify(await f.detail(outcome.id)), /pr-\d/, "which work was counted never leaves the server")
  })

  it("the bot writes only while its outcome is active; a paused or finished one can still be read by id", async t => {
    const f = await fixture(t)
    const outcome = await f.create("Grow downloads")
    const chat = await f.botChat()
    // Counts land on a calendar day: hold the clock at noon so midnight cannot fall between two of them.
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-06-15T12:00:00Z") })
    await f.mcp.ok(chat.run, "define_metric", metric({ kind: "count", isPrimary: true }))
    assert.deepEqual(await f.mcp.ok(chat.run, "count_metric", { key: "pr-1" }), { counted: true, day: "2026-06-15", today: 1 })
    const before = (await f.detail(outcome.id)).data

    const none = { error: "This session isn't working on an outcome. Pass outcomeId, or call list_outcomes." }
    for (const state of ["paused", "done"]) {
      await f.api("PATCH", `/${outcome.id}`, { state })
      assert.deepEqual(await f.mcp.refused(chat.run, "define_metric", metric({ name: "Changed" })), none, state)
      assert.deepEqual(await f.mcp.refused(chat.run, "record_metric", { id: "merged", points: [{ date: "2026-12-01", value: 1 }] }), none, state)
      assert.deepEqual(await f.mcp.refused(chat.run, "count_metric", { key: "pr-2" }), { error: "This bot has no outcome to count toward." }, state)
      assert.deepEqual(await f.mcp.refused(chat.run, "outcome_state"),
        { error: "This session isn't working on an outcome.", message: "Do not retry without outcomeId. Pass outcomeId or call list_outcomes.", retryable: false }, state)
      const read = await f.mcp.ok(chat.run, "outcome_state", { outcomeId: outcome.id })
      assert.deepEqual([read.outcome.state, read.metrics[0].pointCount], [state, 1])
      assert.deepEqual((await f.mcp.ok(chat.run, "read_feed", { outcomeId: outcome.id })).posts, [])
    }
    assert.deepEqual((await f.detail(outcome.id)).data, before, "nothing was written while it was not active")

    await f.api("PATCH", `/${outcome.id}`, { state: "active" })
    assert.deepEqual(await f.mcp.ok(chat.run, "count_metric", { key: "pr-2" }), { counted: true, day: "2026-06-15", today: 2 })
  })

  it("list_outcomes gives the owner's sessions the same summaries the list route does", async t => {
    const f = await fixture(t)
    await botStore(f.server.store).upsertBot(bot({ id: "bot-docs", name: "docs" }))
    await f.create("Grow downloads")
    await f.create("Docs never lag a release", "bot-docs")
    const chat = await f.botChat()
    await f.mcp.ok(chat.run, "define_metric", metric({ isPrimary: true, target: 3 }))
    await f.mcp.ok(chat.run, "record_metric", { id: "merged", points: [{ date: "2026-12-01", value: 2 }] })

    const person = await f.server.orchestrator.createSession({ userId: OWNER, title: "Interactive" })
    const run = await ownerTurn(f.server, person)
    const listed = await f.mcp.ok(run, "list_outcomes")
    assert.deepEqual(listed, { outcomes: await f.list() })
    assert.deepEqual(listed.outcomes.map((outcome: OutcomeSummary) => [outcome.botName, outcome.primary]), [
      ["docs", null],
      ["oss-growth", { id: "merged", name: "PRs merged", unit: "", target: 3, latest: { date: "2026-12-01", value: 2 } }],
    ])
    // A session that is not the bot's reads an outcome by id, and has no outcome of its own to default to.
    assert.equal((await f.mcp.ok(run, "outcome_state", { outcomeId: listed.outcomes[1].id })).metrics[0].pointCount, 1)
    assert.deepEqual(await f.mcp.refused(run, "read_feed"),
      { error: "This session isn't working on an outcome.", message: "Do not retry without outcomeId. Pass outcomeId or call list_outcomes.", retryable: false })
  })
})
