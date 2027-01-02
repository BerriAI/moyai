import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import pg from "pg"
import type { Outcome, OutcomeDetail, OutcomeSummary, SessionGoal } from "@moyai/shared"
import { OWNER, between, bot, orchestrationMcp, ownerTurn, testServer, type TestServer } from "./goals-outcomes.fixture.js"
import { botStore } from "../plugins/bots/store.js"

// What goals and outcomes leave behind, pinned before they move off the shared
// Store into their own slices with no schema change (#2114):
//  - a server with local data serves the same goals and outcomes after a restart;
//  - a server on Postgres writes the rows and documents spelled out below.
// The Postgres half reads and seeds the tables with plain SQL, never through the
// store, so it checks the stored shape itself. It runs where the rest of the
// Postgres suite does: when MOYAI_TEST_DATABASE_URL is set.

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const GOAL = { objective: "Get the build green", criteria: ["CI on main passes", "no open P0 issue"] }

/**
 * Counted work lands on a calendar day, so each test stops the clock where it
 * is: midnight cannot fall between two steps, and the server never runs ahead
 * of the other servers on a shared test database.
 */
function holdClock(t: TestContext) {
  const now = Date.now()
  t.mock.timers.enable({ apis: ["Date"], now })
  // The outcome below keeps its days in Tokyo.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now)
}

/** What a test made, noted as it is made, so a setup that fails half way is still cleaned up. */
type Made = { botId: string; sessionIds: string[]; outcomeIds: string[] }
const nothingYet = (): Made => ({ botId: `bot-${randomUUID()}`, sessionIds: [], outcomeIds: [] })

/** A goal two reports in and an outcome with counted work and readings, built only through tools and routes. */
async function populate(server: TestServer, made: Made, today: string) {
  const { app, store, orchestrator } = server
  const mcp = orchestrationMcp(server)
  const { botId } = made
  await botStore(store).upsertBot(bot({ id: botId, name: "storage-bot" }))

  const session = await orchestrator.createSession({ userId: OWNER, title: "Goal session" })
  made.sessionIds.push(session.id)
  const goalRun = await ownerTurn(server, session, "/goal get the build green")
  const created = await mcp.ok(goalRun, "goal_create", { ...GOAL, maxTicks: 9, maxHours: 2, intervalSeconds: 300 })
  const reported = await mcp.ok(goalRun, "goal_update", {
    status: "continue", note: "CI is green, checking issues", criteria: [{ index: 1, status: "passed", evidence: "CI run 812 is green" }],
  })

  const posted = await app.inject({ method: "POST", url: "/api/outcomes", payload: { statement: "PRs merged per day", botId, timezone: "Asia/Tokyo" } })
  assert.equal(posted.statusCode, 201, posted.body)
  const outcome = posted.json().outcome as Outcome
  made.outcomeIds.push(outcome.id)
  const chat = await orchestrator.createSession({ userId: OWNER, botId, isBotChat: true, title: "Bot chat" })
  made.sessionIds.push(chat.id)
  const chatRun = await ownerTurn(server, chat)
  await mcp.ok(chatRun, "define_metric", { id: "merged", name: "PRs merged", unit: "PRs", howComputed: "merged pull requests", kind: "count", target: 5, isPrimary: true })
  await mcp.ok(chatRun, "define_metric", { id: "open", name: "Open PRs", howComputed: "open pull requests" })
  assert.deepEqual(await mcp.ok(chatRun, "count_metric", { key: "pr-1" }), { counted: true, day: today, today: 1 })
  await mcp.ok(chatRun, "count_metric", { key: "pr-2", amount: 2 })
  await mcp.ok(chatRun, "record_metric", { id: "open", points: [{ date: "2026-12-02", value: 7 }, { date: "2026-12-01", value: 9 }] })
  return { botId, session, chat, goalRun, created, reported, outcome }
}

type Populated = Awaited<ReturnType<typeof populate>>

/** Everything the routes show of the goal and the outcome. */
async function shown({ app, store }: TestServer, { session, outcome }: Pick<Populated, "session" | "outcome">) {
  const page = (await app.inject({ method: "GET", url: `/api/sessions/${session.id}` })).json().session.goal as SessionGoal | null
  const sessions = (await app.inject({ method: "GET", url: "/api/sessions" })).json().sessions as Array<{ id: string; goal?: SessionGoal | null }>
  const outcomes = (await app.inject({ method: "GET", url: "/api/outcomes" })).json().outcomes as OutcomeSummary[]
  const detail = await app.inject({ method: "GET", url: `/api/outcomes/${outcome.id}` })
  const [check] = (await store.sessionWakes({ sessionId: session.id })).filter(wake => wake.goalId === session.id)
  return {
    page,
    listed: sessions.find(candidate => candidate.id === session.id)?.goal,
    check: check && { id: check.id, dueAt: check.dueAt, prompt: check.prompt },
    summary: outcomes.find(candidate => candidate.id === outcome.id),
    detail: detail.statusCode === 200 ? detail.json() as OutcomeDetail : detail.statusCode,
  }
}

async function cleanUp(server: TestServer, { botId, sessionIds, outcomeIds }: Made) {
  for (const id of outcomeIds) await server.app.inject({ method: "DELETE", url: `/api/outcomes/${id}` }).catch(() => {})
  for (const id of sessionIds) await server.store.deleteSession(id).catch(() => {})
  await botStore(server.store).deleteBot(botId).catch(() => {})
}

it("a server with local data serves the same goal and outcome after a restart, and carries on from them", async t => {
  const localDataDir = await mkdtemp(join(tmpdir(), "moyai-goals-outcomes-"))
  const secret = randomBytes(24).toString("hex")
  let server: TestServer | undefined
  t.after(async () => { try { await server?.close() } finally { await rm(localDataDir, { recursive: true, force: true }) } })
  const today = holdClock(t)
  server = await testServer({ localDataDir, secret })

  const made = await populate(server, nothingYet(), today)
  const before = await shown(server, made)
  assert.deepEqual([before.page?.state, before.page?.ticks, before.listed?.note], ["active", 2, "CI is green, checking issues"])
  assert.equal(before.check?.dueAt, made.reported.nextCheckAt)
  assert.ok(typeof before.detail === "object")
  assert.deepEqual(before.detail.data.metrics.map(metric => [metric.id, metric.points]), [
    ["merged", [{ date: today, value: 3 }]],
    ["open", [{ date: "2026-12-01", value: 9 }, { date: "2026-12-02", value: 7 }]],
  ])

  await server.close()
  server = await testServer({ localDataDir, secret })
  assert.deepEqual(await shown(server, made), before, "nothing the routes show changed across the restart")

  // Work counted before the restart is still remembered, and the goal reports on from tick two.
  const mcp = orchestrationMcp(server)
  const chatRun = await ownerTurn(server, made.chat)
  assert.deepEqual(await mcp.ok(chatRun, "count_metric", { key: "pr-2" }), { counted: false, day: today, today: 3 })
  assert.deepEqual(await mcp.ok(chatRun, "count_metric", { key: "pr-3" }), { counted: true, day: today, today: 4 })
  const goalRun = await ownerTurn(server, made.session)
  const status = await mcp.ok(goalRun, "goal_status")
  assert.deepEqual(status, {
    sessionId: made.session.id, objective: GOAL.objective,
    criteria: [{ text: GOAL.criteria[0], status: "passed", evidence: "CI run 812 is green" }, { text: GOAL.criteria[1], status: "pending" }],
    state: "active", note: "CI is green, checking issues", ticks: 2, maxTicks: 9, expiresAt: made.created.expiresAt, intervalSeconds: 300,
  })
  const next = await mcp.ok(goalRun, "goal_update", { status: "continue", note: "after the restart" })
  assert.deepEqual([next.ticks, next.intervalSeconds, next.criteria[0].evidence], [3, 300, "CI run 812 is green"])

  // Closed things stay closed across a restart too.
  assert.equal((await server.app.inject({ method: "PATCH", url: `/api/sessions/${made.session.id}/goal`, payload: { op: "cancel" } })).statusCode, 200)
  assert.equal((await server.app.inject({ method: "DELETE", url: `/api/outcomes/${made.outcome.id}` })).statusCode, 200)
  await server.close()
  server = await testServer({ localDataDir, secret })
  assert.deepEqual(await shown(server, made), { page: null, listed: undefined, check: undefined, summary: undefined, detail: 404 })
})

async function postgres(t: TestContext) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const track = nothingYet()
  let server: TestServer | undefined
  // Registered before anything is made, so a setup that throws still closes the server and removes its rows.
  t.after(async () => {
    try { if (server) await cleanUp(server, track) } finally {
      try { await server?.close() } finally { await pool.end() }
    }
  })
  const today = holdClock(t)
  server = await testServer({ databaseUrl })
  const made = await populate(server, track, today)
  const rows = async (text: string, values: unknown[]) => (await pool.query(text, values)).rows as Array<Record<string, unknown>>
  return { pool, server, made, rows, today }
}

it("Postgres keeps a goal as one session_goals row: its state in a column and the whole goal as a JSON document", { skip: !databaseUrl }, async t => {
  const { server, made, rows } = await postgres(t)
  const { session, goalRun, created, reported } = made
  const goalRows = () => rows("SELECT session_id, state, payload FROM session_goals WHERE session_id = $1", [session.id])
  const page = (await shown(server, made)).page!

  const document = {
    sessionId: session.id, userId: OWNER, teamId: null, originRunId: goalRun, slack: false, authorized: true,
    objective: GOAL.objective,
    criteria: [{ text: GOAL.criteria[0], status: "passed", evidence: "CI run 812 is green" }, { text: GOAL.criteria[1], status: "pending" }],
    state: "active", note: "CI is green, checking issues", ticks: 2, maxTicks: 9, expiresAt: created.expiresAt, intervalSeconds: 300,
    lastTickAt: page.updatedAt,
    createdAt: new Date(Date.parse(created.expiresAt) - 2 * 60 * 60 * 1000).toISOString(),
    updatedAt: page.updatedAt,
  }
  assert.deepEqual(await goalRows(), [{ session_id: session.id, state: "active", payload: document }])
  assert.equal(between(page.updatedAt, reported.nextCheckAt), 300_000)

  // Every change rewrites the one row; the state column follows the document.
  const paused = (await server.app.inject({ method: "PATCH", url: `/api/sessions/${session.id}/goal`, payload: { op: "pause" } })).json().goal as SessionGoal
  assert.deepEqual(await goalRows(), [{ session_id: session.id, state: "paused", payload: { ...document, state: "paused", updatedAt: paused.updatedAt } }])
  const cancelled = await server.app.inject({ method: "PATCH", url: `/api/sessions/${session.id}/goal`, payload: { op: "cancel" } })
  assert.deepEqual(cancelled.json(), { ok: true, goal: null })
  const [kept] = await goalRows()
  assert.deepEqual([kept.state, (kept.payload as { state: string }).state], ["cancelled", "cancelled"], "a cancelled goal keeps its row")

  // A second server on the same database reads the goal another one wrote.
  const second = await testServer({ databaseUrl })
  t.after(second.close)
  const mcp = orchestrationMcp(second)
  assert.equal((await mcp.ok(await ownerTurn(second, session), "goal_status")).state, "cancelled")

  // The row belongs to its session and goes with it.
  assert.equal((await server.app.inject({ method: "DELETE", url: `/api/sessions/${session.id}` })).statusCode, 200)
  assert.deepEqual(await goalRows(), [])
})

it("Postgres keeps an outcome as one outcomes row with its numbers in the data document, and counted work in outcome_counts", { skip: !databaseUrl }, async t => {
  const { server, made, rows, today } = await postgres(t)
  const { outcome, botId } = made
  const detail = (await shown(server, made)).detail as OutcomeDetail
  const [merged, open] = detail.data.metrics

  const [row] = await rows("SELECT * FROM outcomes WHERE id = $1", [outcome.id])
  assert.deepEqual(Object.keys(row).sort(), ["automation_id", "bot_id", "created_at", "cron_expression", "data", "id", "owner_id", "state", "statement", "timezone", "updated_at"])
  assert.deepEqual({ ...row, created_at: (row.created_at as Date).toISOString(), updated_at: (row.updated_at as Date).toISOString() }, {
    id: outcome.id, owner_id: OWNER, bot_id: botId, statement: "PRs merged per day", state: "active",
    automation_id: null, cron_expression: null, timezone: "Asia/Tokyo",
    data: {
      metrics: [
        { id: "merged", name: "PRs merged", unit: "PRs", howComputed: "merged pull requests", kind: "count", target: 5, isPrimary: true, points: [{ date: today, value: 3 }], updatedAt: merged.updatedAt },
        { id: "open", name: "Open PRs", unit: "", howComputed: "open pull requests", kind: "level", target: null, isPrimary: false, points: [{ date: "2026-12-01", value: 9 }, { date: "2026-12-02", value: 7 }], updatedAt: open.updatedAt },
      ],
      dashboards: [],
    },
    created_at: outcome.createdAt, updated_at: outcome.updatedAt,
  })
  // One row per piece of counted work, keyed by the metric and the caller's key.
  const counts = () => rows("SELECT outcome_id, key FROM outcome_counts WHERE outcome_id = $1 ORDER BY key", [outcome.id])
  assert.deepEqual(await counts(), [{ outcome_id: outcome.id, key: "merged:pr-1" }, { outcome_id: outcome.id, key: "merged:pr-2" }])

  // A change through the route updates the row in place.
  const patched = (await server.app.inject({ method: "PATCH", url: `/api/outcomes/${outcome.id}`, payload: { statement: "Pull requests merged", state: "paused", timezone: "UTC" } })).json().outcome as Outcome
  const [after] = await rows("SELECT statement, state, timezone, created_at, updated_at, jsonb_array_length(data->'metrics') AS metrics FROM outcomes WHERE id = $1", [outcome.id])
  assert.deepEqual({ ...after, created_at: (after.created_at as Date).toISOString(), updated_at: (after.updated_at as Date).toISOString() },
    { statement: "Pull requests merged", state: "paused", timezone: "UTC", created_at: outcome.createdAt, updated_at: patched.updatedAt, metrics: 2 })

  // A second server on the same database serves what the first one wrote.
  const second = await testServer({ databaseUrl })
  t.after(second.close)
  assert.deepEqual((await shown(second, made)).detail, (await shown(server, made)).detail)
})

it("Postgres serves feed posts straight from outcome_posts rows, and deleting an outcome clears its posts and counted work", { skip: !databaseUrl }, async t => {
  const { pool, server, made, rows } = await postgres(t)
  const { outcome, chat } = made
  // Nothing writes posts any more, so the rows are put there the way old servers left them.
  const posts = [
    { id: `post-a-${outcome.id}`, kind: "update", text: "Started.", metric_id: null, session_id: null, created_at: "2026-11-01T10:00:00.000Z" },
    { id: `post-b-${outcome.id}`, kind: "win", text: "Five merged in a day.", metric_id: "merged", session_id: chat.id, created_at: "2026-11-02T10:00:00.000Z" },
    { id: `post-c-${outcome.id}`, kind: "lesson", text: "Same minute, later id.", metric_id: null, session_id: null, created_at: "2026-11-02T10:00:00.000Z" },
  ]
  for (const post of posts) {
    await pool.query("INSERT INTO outcome_posts (id, outcome_id, kind, text, metric_id, session_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [post.id, outcome.id, post.kind, post.text, post.metric_id, post.session_id, post.created_at])
  }
  const served = posts.map(post => ({
    id: post.id, outcomeId: outcome.id, kind: post.kind, text: post.text, metricId: post.metric_id, sessionId: post.session_id, createdAt: post.created_at,
  }))
  const current = await shown(server, made)
  assert.deepEqual((current.detail as OutcomeDetail).feed, [served[2], served[1], served[0]], "newest first, ties broken by id")
  assert.equal(current.summary?.lastPostAt, "2026-11-02T10:00:00.000Z")
  const mcp = orchestrationMcp(server)
  const run = await ownerTurn(server, chat)
  assert.deepEqual(await mcp.ok(run, "read_feed", { limit: 1, before: "2026-11-02T10:00:00.000Z" }), { posts: [served[0]] })

  assert.equal((await server.app.inject({ method: "DELETE", url: `/api/outcomes/${outcome.id}` })).statusCode, 200)
  for (const table of ["outcomes", "outcome_posts", "outcome_counts"]) {
    const column = table === "outcomes" ? "id" : "outcome_id"
    assert.deepEqual(await rows(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [outcome.id]), [], table)
  }
})
