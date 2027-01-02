import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import pg from "pg"
import { AutomationSchema, RunSchema, SessionSchema } from "@moyai/shared"
import { MemoryStore, PostgresStore, groupPullRequestSummaries } from "./store.js"
import { defineStoreSlice } from "./slice.js"
import { sql } from "drizzle-orm"
import { SessionWakes } from "../runtime/session-wakes.js"
import { Accounts, hashPassword } from "../auth/accounts.js"
import { loadConfig } from "../config.js"
import { outcomeStore } from "../plugins/outcomes/store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

// The usage record outlives both the Usage dashboard and the session: nothing here reads through analytics code.
it("keeps a deleted session's tool calls, skill loads and run in Postgres", { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const store = new PostgresStore(pool)
  const [id, runId, userId] = [randomUUID(), randomUUID(), randomUUID()]
  t.after(async () => {
    try {
      await pool.query("DELETE FROM session_events WHERE session_id = $1", [id])
      await pool.query("DELETE FROM session_tool_use WHERE session_id = $1", [id])
      await pool.query("DELETE FROM session_tool_use_progress WHERE session_id = $1", [id])
      await pool.query("DELETE FROM runs WHERE session_id = $1", [id])
      await pool.query("DELETE FROM sessions WHERE id = $1", [id])
    } finally { await store.close() }
  })
  await store.init()
  const now = new Date().toISOString()
  await store.createSession(SessionSchema.parse({
    id, title: "Kept", userId, harnessId: "codex", blueprintId: "b", modelId: "m", createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  await store.createRun(RunSchema.parse({
    id: runId, sessionId: id, operationKey: randomUUID(), status: "completed", prompt: "work", harnessId: "codex", modelId: "m",
    writerEpoch: 1, startedAt: now, initiatorUserId: userId, initiatorSource: "web",
  }))
  await store.appendEvent(id, runId, "tool_call", { callId: "a", name: "mcp__litellm__linear-list_issues", input: {} })
  await store.appendEvent(id, runId, "skill_loaded", { name: "ydrive" })
  assert.equal(await store.deleteSession(id), true)

  // Who used what, with which harness, and when is still there to query.
  const { rows } = await pool.query(
    `SELECT e.kind, e.payload->>'name' AS name, r.initiator_user_id AS "userId", r.harness_id AS "harnessId", e.created_at IS NOT NULL AS dated
     FROM session_events e JOIN runs r ON r.id = e.run_id
     WHERE e.session_id = $1 AND e.kind IN ('tool_call', 'skill_loaded') ORDER BY e.seq`, [id])
  assert.deepEqual(rows, [
    { kind: "tool_call", name: "mcp__litellm__linear-list_issues", userId, harnessId: "codex", dated: true },
    { kind: "skill_loaded", name: "ydrive", userId, harnessId: "codex", dated: true },
  ])
  // Never counted while the session existed, and still countable.
  const counted = await store.countToolUse([id, id], new Date(0), "UTC")
  assert.deepEqual(counted.map(row => [row.kind, row.name, row.count]).sort(), [
    ["skill_loaded", "ydrive", 1], ["tool_call", "mcp__litellm__linear-list_issues", 1],
  ])
})

for (const backend of ["memory", "postgres"]) {
  it(`counts each session's tool calls and skill loads once (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const [id, other] = [randomUUID(), randomUUID()]
    t.after(async () => {
      try {
        await pool?.query("DELETE FROM session_events WHERE session_id = ANY($1)", [[id, other]])
        await pool?.query("DELETE FROM session_tool_use WHERE session_id = ANY($1)", [[id, other]])
        await pool?.query("DELETE FROM session_tool_use_progress WHERE session_id = ANY($1)", [[id, other]])
        await pool?.query("DELETE FROM sessions WHERE id = ANY($1)", [[id, other]])
      } finally { await store.close() }
    })
    await store.init()
    const now = new Date().toISOString()
    for (const sessionId of [id, other]) await store.createSession(SessionSchema.parse({
      id: sessionId, title: "Tools", userId: randomUUID(), harnessId: "h", blueprintId: "b", modelId: "m",
      createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
    const tool = "mcp__litellm__linear-list_issues"
    await store.appendEvent(id, null, "tool_call", { callId: "a", name: tool, input: {} })
    // Stored again when the call's details update.
    await store.appendEvent(id, null, "tool_call", { callId: "a", name: tool, input: {}, details: { kind: "execute" } })
    await store.appendEvent(id, null, "tool_call", { callId: "b", name: tool, input: {} })
    await store.appendEvent(id, null, "tool_call", { callId: "c", name: "Bash", input: {} })
    // Copied in from another session's transcript.
    await store.appendEvent(id, null, "tool_call", { callId: "d", name: tool, input: {}, sourceRunId: "elsewhere" })
    await store.appendEvent(id, null, "skill_loaded", { name: "ydrive" })
    await store.appendEvent(id, null, "skill_loaded", { name: "ydrive" })
    await store.appendEvent(id, null, "assistant_message", { text: "done", name: "ignored" })
    await store.appendEvent(other, null, "skill_loaded", { name: "botloop" })
    const day = new Date().toISOString().slice(0, 10)
    const since = new Date(Date.now() - 3_600_000)
    const sort = (rows: Awaited<ReturnType<typeof store.countToolUse>>) => rows.sort((a, b) => a.name.localeCompare(b.name))
    assert.deepEqual(sort(await store.countToolUse([id], since, "UTC")), [
      { sessionId: id, kind: "tool_call", name: "Bash", day, count: 1 },
      { sessionId: id, kind: "tool_call", name: tool, day, count: 2 },
      { sessionId: id, kind: "skill_loaded", name: "ydrive", day, count: 2 },
    ])
    // Counts keep up with a session that goes on: a new call is added, an update to a counted call is not.
    await store.appendEvent(id, null, "tool_call", { callId: "b", name: "Renamed", input: {}, details: { kind: "execute" } })
    await store.appendEvent(id, null, "tool_call", { callId: "e", name: "Bash", input: {} })
    assert.deepEqual(sort(await store.countToolUse([id], since, "UTC")), [
      { sessionId: id, kind: "tool_call", name: "Bash", day, count: 2 },
      { sessionId: id, kind: "tool_call", name: tool, day, count: 2 },
      { sessionId: id, kind: "skill_loaded", name: "ydrive", day, count: 2 },
    ])
    assert.deepEqual(await Promise.all([1, 2, 3].map(() => store.countToolUse([id, other], since, "UTC").then(rows => rows.length))), [4, 4, 4])
    assert.deepEqual(await store.countToolUse([], since, "UTC"), [])
    assert.equal((await store.countToolUse([id, other], since, "UTC")).length, 4)
    assert.deepEqual(await store.countToolUse([id, other], new Date(Date.now() + 3_600_000), "UTC"), [], "nothing since a later time")
    // A call whose details update a day later, under a new name, still counts once, on its first day.
    const pin = async (event: Promise<{ id: string }>, at: string) => {
      const { id: eventId } = await event
      if (pool) await pool.query("UPDATE session_events SET created_at = $2 WHERE id = $1", [eventId, at])
      else (await store.listEvents(other)).find(item => item.id === eventId)!.createdAt = at
    }
    await pin(store.appendEvent(other, null, "tool_call", { callId: "late", name: "mcp__litellm__notion-search", input: {} }), "2026-04-10T23:59:00.000Z")
    await pin(store.appendEvent(other, null, "tool_call", { callId: "late", name: "Notion search", input: {} }), "2026-04-11T00:01:00.000Z")
    const late = (from: string) => store.countToolUse([other], new Date(from), "UTC").then(rows => rows.filter(row => row.kind === "tool_call"))
    assert.deepEqual(await late("2026-04-01T00:00:00.000Z"), [
      { sessionId: other, kind: "tool_call", name: "mcp__litellm__notion-search", day: "2026-04-10", count: 1 },
    ])
    assert.deepEqual(await late("2026-04-11T00:00:00.000Z"), [], "an update in range does not pull in a call that started before it")
    // Days follow the viewer's zone: these two are a day apart for most of the day.
    const zoned = new Set([...await store.countToolUse([id], since, "Pacific/Kiritimati"), ...await store.countToolUse([id], since, "Pacific/Niue")].map(row => row.day))
    assert.equal(zoned.size, 2)
  })

  it(`reads an automation's run outcomes from each session's first turn (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const [id, automationId, taskKey] = [randomUUID(), randomUUID(), randomUUID()]
    t.after(async () => {
      try {
        await pool?.query("DELETE FROM runs WHERE session_id = $1", [id])
        await pool?.query("DELETE FROM sessions WHERE id = $1", [id])
      } finally { await store.close() }
    })
    await store.init()
    const now = new Date().toISOString()
    await store.createSession(SessionSchema.parse({
      id, title: "Run", userId: randomUUID(), automationId, taskKey, status: "paused", harnessId: "h", blueprintId: "b", modelId: "m",
      createdAt: now, updatedAt: now, lastActiveAt: now,
    }))
    for (const [operationKey, status] of [[taskKey, "failed"], [randomUUID(), "completed"]] as const) await store.createRun(RunSchema.parse({
      id: randomUUID(), sessionId: id, operationKey, status, prompt: "work", harnessId: "h", modelId: "m", writerEpoch: 1, startedAt: now,
    }))
    assert.deepEqual(await store.automationRunStatuses(automationId), { [id]: "failed" })
    const [opening] = await store.listRuns(id)
    await store.appendEvent(id, opening.id, "user_message", { text: "work", othersWork: true })
    assert.equal((await store.turnStart(id, opening.id))?.othersWork, true, "and who wrote its work")
    assert.deepEqual(await store.automationRunStatuses(randomUUID()), {})
  })

  it(`moves whose access an automation uses only on a checked edit (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const id = randomUUID()
    t.after(async () => { try { await store.deleteAutomation(id) } finally { await store.close() } })
    await store.init()
    const [first, second] = ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z"]
    const automation = AutomationSchema.parse({ id, name: "Sweep", ownerId: "ana", triggerType: "cron", cronExpression: "0 9 * * *", prompt: "work", createdAt: first, updatedAt: first })
    await store.upsertAutomation(automation)
    assert.deepEqual([(await store.getAutomation(id))?.visibility, (await store.getAutomation(id))?.teamIds, (await store.getAutomation(id))?.organizationId], ["private", [], null])
    const taken = { ...automation, ownerId: "ben", visibility: "team" as const, teamIds: ["alpha", "beta"], organizationId: "org", sharedBy: "ana", editedBy: "cam", updatedAt: second }
    assert.equal(await store.upsertAutomation(taken, "2025-01-01T00:00:00.000Z"), null)
    assert.equal((await store.getAutomation(id))?.ownerId, "ana")
    const last = async () => { const auto = await store.getAutomation(id); return [auto?.lastRunAt, auto?.lastRunSessionId, auto?.lastRunStatus, auto?.lastRunError, auto?.lastStartError] }
    await store.recordAutomationOutcome(id, { attempt: await store.nextAutomationAttempt(), lastRunAt: first, lastRunSessionId: "ana-session", lastRunStatus: "running" })
    await store.recordAutomationOutcome(id, { attempt: await store.nextAutomationAttempt(), lastRunStatus: "running", lastRunError: "Ana's detail", lastStartError: "Ana's start" })
    const before = await last()
    assert.equal(before.includes(null), false)
    await store.upsertAutomation({ ...automation, name: "Renamed", updatedAt: "2026-01-01T00:00:00.500Z" }, first)
    assert.deepEqual(await last(), before, "an ordinary edit keeps the last result")
    await store.upsertAutomation(taken, "2026-01-01T00:00:00.500Z")
    assert.deepEqual(await last(), [null, null, null, null, null])
    // Ana's run was still going. Its ending stays hers.
    await store.recordAutomationOutcome(id, { expectedSessionId: "ana-session", lastRunStatus: "failed", lastRunError: "Ana's late detail" })
    assert.deepEqual(await last(), [null, null, null, null, null])
    const saved = await store.getAutomation(id)
    assert.deepEqual([saved?.ownerId, saved?.visibility, saved?.teamIds, saved?.organizationId, saved?.sharedBy, saved?.editedBy], ["ben", "team", ["alpha", "beta"], "org", "ana", "cam"])
  })

  it(`keeps an automation's harness and model, and an unset model as null (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const id = randomUUID()
    t.after(async () => { try { await store.deleteAutomation(id) } finally { await store.close() } })
    await store.init()
    const now = new Date().toISOString()
    const automation = AutomationSchema.parse({
      id, name: "Sweep", ownerId: randomUUID(), triggerType: "cron", cronExpression: "0 9 * * *", prompt: "Go", createdAt: now, updatedAt: now,
    })
    await store.upsertAutomation(automation)
    assert.equal((await store.getAutomation(id))?.modelId, null)
    await store.upsertAutomation({ ...automation, harnessId: "codex", modelId: "openai/gpt-test" })
    const saved = await store.getAutomation(id)
    assert.deepEqual([saved?.harnessId, saved?.modelId], ["codex", "openai/gpt-test"])
  })

  it(`shares Moyai API denials across store readers and clears them when the run ends (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const reader = pool ? new PostgresStore(pool) : store
    const id = randomUUID()
    t.after(async () => {
      try { await pool?.query("DELETE FROM runs WHERE id = $1", [id]) } finally { await store.close() }
    })
    await store.init()
    await store.createRun(RunSchema.parse({
      id, sessionId: randomUUID(), operationKey: randomUUID(), status: "running", prompt: "work",
      harnessId: "codex", modelId: "m", writerEpoch: 1, startedAt: new Date().toISOString(),
    }))

    const denial = { route: "/api/bots", reason: "Permission denied.", errorClass: "orchestration.moyai_api.post.bots.403" } as const
    assert.equal(await reader.getMoyaiApiDenial(id, "request"), undefined)
    await store.recordMoyaiApiDenial(id, "request", denial)
    assert.deepEqual(await reader.getMoyaiApiDenial(id, "request"), denial)
    await reader.recordMoyaiApiDenial(id, "request", { ...denial, reason: "Different denial." })
    assert.deepEqual(await store.getMoyaiApiDenial(id, "request"), denial)
    assert.ok(!Object.hasOwn((await reader.getRun(id))!, "moyaiApiDenials"))

    await reader.clearMoyaiApiDenials(id)
    assert.equal(await store.getMoyaiApiDenial(id, "request"), undefined)
    await store.recordMoyaiApiDenial(id, "request", denial)

    await reader.updateRun(id, { status: "completed", finishedAt: new Date().toISOString() })
    await store.recordMoyaiApiDenial(id, "request", denial)
    assert.equal(await reader.getMoyaiApiDenial(id, "request"), undefined)
  })

  it(`serializes concurrent updates to an unset setting (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const replica = pool ? new PostgresStore(pool) : store
    const key = `test-setting-${randomUUID()}`
    t.after(async () => {
      try {
        await store.putSetting(key, null)
      } finally {
        await store.close()
      }
    })
    await store.init()
    const claim = (target: typeof store, owner: string) => target.withSettingLock(key, async tx => {
      if (await tx.getSetting(key)) return false
      await tx.putSetting(key, { owner })
      return true
    })
    const claims = await Promise.all([claim(store, "first"), claim(replica, "second")])
    assert.deepEqual(claims.filter(Boolean), [true])
    assert.deepEqual((await store.getSetting(key))?.value, { owner: claims[0] ? "first" : "second" })
  })

  it(`persists pending PR close checks and rejects stale results (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const repository = `example/close-${randomUUID()}`
    t.after(async () => {
      try {
        await pool?.query("DELETE FROM session_pull_requests WHERE repository = $1", [repository])
      } finally {
        await store.close()
      }
    })
    await store.init()
    const pr = { repository, prNumber: 1, sessionId: "sess-close", branch: "feature", headSha: "a".repeat(40), status: "open" as const }
    const first = "2026-01-01T00:00:00.000Z"
    const later = "2026-01-01T00:01:00.123Z"
    await store.upsertSessionPullRequest(pr)
    const pending = await store.updateSessionPullRequest(repository, 1, { closeCheckAt: later }, pr)
    assert.ok(pending)
    assert.equal((await store.upsertSessionPullRequest(pr)).closeCheckAt, later)
    await store.upsertSessionPullRequest({ ...pr, prNumber: 2, status: "closed", closeCheckAt: first })
    await store.upsertSessionPullRequest({ ...pr, prNumber: 3, status: "merged", closeCheckAt: first })
    await store.upsertSessionPullRequest({ ...pr, prNumber: 4 })

    const reader = pool ? new PostgresStore(pool) : store
    const due = async (now: string) => (await reader.duePullRequestCloses(now)).filter(row => row.repository === repository)
    assert.deepEqual((await due(first)).map(row => row.prNumber), [2])
    assert.deepEqual((await due(later)).map(row => [row.prNumber, row.closeCheckAt]), [[2, first], [1, later]])

    assert.equal(await store.updateSessionPullRequest(repository, 1, { status: "closed" }, pr), null)
    const rescheduled = await store.updateSessionPullRequest(repository, 1, { closeCheckAt: first }, pending)
    assert.ok(rescheduled)
    assert.equal(await store.updateSessionPullRequest(repository, 1, { closeCheckAt: null }, pending), null)
    const cleared = await store.updateSessionPullRequest(repository, 1, { closeCheckAt: null }, rescheduled)
    assert.equal(cleared?.closeCheckAt, null)
    assert.equal(await store.updateSessionPullRequest(repository, 1, { status: "closed" }, rescheduled), null)
    // Unfinished rows come due again once they have gone unchecked for a while, after any pending close.
    const quiet = await due(new Date(Date.now() + 7 * 60 * 60_000).toISOString())
    assert.equal(quiet[0].prNumber, 2)
    assert.deepEqual(quiet.map(row => row.prNumber).sort(), [1, 2, 4])
    // A publish finishing after the close webhook must leave verification queued for the new head.
    const next = await store.upsertSessionPullRequest({ ...pr, prNumber: 2, headSha: "b".repeat(40) })
    assert.equal(next.closeCheckAt, first)
    assert.deepEqual((await due(later)).map(row => [row.prNumber, row.headSha]), [[2, next.headSha]])
  })

  it(`keeps every publisher linked to a shared pull request (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const repository = `example/shared-${randomUUID()}`
    t.after(async () => {
      try {
        await pool?.query("DELETE FROM session_pull_requests WHERE repository = $1", [repository])
      } finally {
        await store.close()
      }
    })
    await store.init()
    const pr = { repository, prNumber: 7, branch: "feature", headSha: "a".repeat(40), status: "open" as const }
    await store.upsertSessionPullRequest({ ...pr, sessionId: "sess-first" })
    const taken = await store.upsertSessionPullRequest({ ...pr, sessionId: "sess-follow-up", headSha: "b".repeat(40) })
    // The follow-up owns the watch, but the first session keeps its link so the sidebar can cluster them.
    assert.equal(taken.sessionId, "sess-follow-up")
    assert.deepEqual(taken.sessionIds, ["sess-first", "sess-follow-up"])
    for (const id of ["sess-first", "sess-follow-up"]) {
      assert.deepEqual((await store.listSessionPullRequests([id])).map(row => row.prNumber), [7])
    }
    const summaries = groupPullRequestSummaries(await store.listSessionPullRequests(["sess-first", "sess-follow-up"]))
    assert.deepEqual(summaries.get("sess-first"), summaries.get("sess-follow-up"))
    assert.equal(summaries.get("sess-first")?.[0]?.prNumber, 7)
  })

  it(`finds a sidebar's pull requests without overlapping its whole session list against every row (${backend})`, { skip: backend !== "postgres" || !databaseUrl }, async t => {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
    const store = new PostgresStore(pool)
    const repository = `example/sidebar-${randomUUID()}`
    t.after(async () => {
      try {
        await pool.query("DELETE FROM session_pull_requests WHERE repository = $1", [repository])
      } finally {
        await store.close()
      }
    })
    await store.init()
    await pool.query(`INSERT INTO session_pull_requests (repository, pr_number, session_id, session_ids, branch, head_sha)
      SELECT $1, n, 'sess-other-' || n, ARRAY['sess-other-' || n], 'feature', 'a' FROM generate_series(1, 50) n`, [repository])
    const listed = Array.from({ length: 50 }, (_, n) => `sess-${repository}-${n}`)
    // One pull request came from a listed session, and one was taken over from a listed session.
    await pool.query(`UPDATE session_pull_requests SET session_id = $2, session_ids = ARRAY[$2] WHERE repository = $1 AND pr_number = 7`, [repository, listed[7]])
    await pool.query(`UPDATE session_pull_requests SET session_ids = ARRAY[$2, session_id] WHERE repository = $1 AND pr_number = 9`, [repository, listed[9]])
    const query = pool.query
    const statements: { text: string; values?: unknown[] }[] = []
    pool.query = ((...args: Parameters<typeof query>) => {
      const statement = args[0] as string | { text: string; values?: unknown[] }
      statements.push(typeof statement === "string" ? { text: statement, values: args[1] as unknown[] } : { text: statement.text, values: statement.values ?? args[1] as unknown[] })
      return query.apply(pool, args)
    }) as typeof query
    const found = await store.listSessionPullRequests(listed).finally(() => { pool.query = query })
    assert.deepEqual(found.map(row => row.prNumber).sort((a, b) => a - b), [7, 9])
    // `session_ids && list` unpacks the whole list again for every row, so its cost is rows times sessions.
    // Each row's publishers are instead looked up in the list, which Postgres hashes once.
    const [lookup] = statements.filter(statement => statement.text.includes("session_pull_requests"))
    const { rows } = await pool.query<{ "QUERY PLAN": string }>(`EXPLAIN ${lookup.text}`, lookup.values)
    const plan = rows.map(row => row["QUERY PLAN"]).join("\n")
    assert.match(plan, /publisher = ANY/)
    assert.doesNotMatch(plan, /&&/)
  })

  it(`verifies individual watches after a close races a delayed reopen (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const repository = `example/confirm-${randomUUID()}`
    const userId = randomUUID()
    const sessions = [randomUUID(), randomUUID()]
    t.after(async () => {
      try {
        await pool?.query("DELETE FROM session_pull_requests WHERE repository = $1", [repository])
        for (const id of sessions) await store.deleteSession(id)
      } finally {
        await store.close()
      }
    })
    await store.init()
    const now = "2026-01-01T00:00:00.000Z"
    for (const id of sessions) {
      await store.createSession(SessionSchema.parse({
        id, userId, title: "Watch", harnessId: "codex", modelId: "example", blueprintId: "portable",
        writerEpoch: 1, status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
      }))
    }
    const wake = { userId, sessionId: sessions[0], teamId: null, originRunId: randomUUID(), slack: false as const, dueAt: null }
    const watch = { repository, prNumber: 1, event: "pr_comment" as const }
    await store.saveWake({ ...wake, id: randomUUID(), prompt: "comment", watch })
    await store.saveWake({ ...wake, id: randomUUID(), sessionId: sessions[1], prompt: "ci", watch: { ...watch, event: "ci_completed" } })
    await store.saveWake({ ...wake, id: randomUUID(), prompt: "other PR", watch: { ...watch, prNumber: 2 } })
    await store.saveWake({ ...wake, id: randomUUID(), prompt: "other repo", watch: { ...watch, repository: repository + "-other" } })
    const prompts = async () => (await store.sessionWakes({ userId })).map(row => row.prompt).sort()
    const headSha = "a".repeat(40)
    await store.upsertSessionPullRequest({
      repository, prNumber: 1, sessionId: sessions[0], branch: "feature", headSha, status: "open", closeCheckAt: now,
    })
    let reopened = false
    const worker = () => new SessionWakes(store, {
      async sessionPullRequestDetails() {
        // The PR reopens and another watch is saved while the original closed response is in flight.
        if (!reopened) {
          reopened = true
          await store.saveWake({ ...wake, id: randomUUID(), prompt: "new", watch })
          return { state: "closed", headSha, mergeable: false, mergeableState: "dirty" }
        }
        return { state: "open", headSha, mergeable: true, mergeableState: "clean" }
      },
    }, async () => assert.fail("Verifying a close must not start a turn"))
    await worker().tick()
    assert.equal((await store.getSessionPullRequest(repository, 1))?.status, "closed")
    // A restarted worker must still check the watches, even before the reopened webhook arrives.
    await worker().tick()
    const all = ["ci", "comment", "new", "other PR", "other repo"]
    assert.deepEqual(await prompts(), all)
    assert.ok((await store.sessionWakes({ userId })).every(row => row.dueAt === null))
    await store.updateSessionPullRequest(repository, 1, { status: "open" })

    // On a genuine close, only the watches for that PR retire.
    await store.updateSessionPullRequest(repository, 1, { closeCheckAt: new Date().toISOString() })
    const closed = new SessionWakes(store, {
      async sessionPullRequestDetails() {
        return { state: "closed", headSha, mergeable: false, mergeableState: "dirty" }
      },
    }, async () => assert.fail("Unexpected turn"))
    await closed.tick()
    await closed.tick()
    assert.equal((await store.getSessionPullRequest(repository, 1))?.status, "closed")
    assert.deepEqual(await prompts(), ["other PR", "other repo"])
  })

  it(`preserves the entire merged PR when a publish finishes late (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const repository = `Example/merged-${randomUUID()}`
    t.after(async () => {
      try {
        await pool?.query("DELETE FROM session_pull_requests WHERE repository = $1", [repository.toLowerCase()])
      } finally {
        await store.close()
      }
    })
    await store.init()
    const pr = { repository, prNumber: 19, sessionId: "original", branch: "feature", headSha: "a".repeat(40), status: "open" as const }
    await store.upsertSessionPullRequest(pr)
    const merged = await store.updateSessionPullRequest(repository, pr.prNumber, { status: "merged" })
    assert.ok(merged)
    for (const headSha of ["b".repeat(40), pr.headSha]) {
      const stale = { ...pr, headSha, sessionId: "late", branch: "old" }
      assert.deepEqual(await store.upsertSessionPullRequest(stale), merged)
      assert.deepEqual(await store.getSessionPullRequest(repository, pr.prNumber), merged)
    }
  })
}

for (const backend of ["memory", "postgres"]) {
  it(`stores outcomes, their data and a paged feed (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 2 }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const id = `outcome-${randomUUID()}`
    const ownerId = `user-${randomUUID()}`
    t.after(async () => {
      try {
        await pool?.query("DELETE FROM outcomes WHERE id = $1", [id])
      } finally {
        await store.close()
      }
    })
    await store.init()
    const created = "2026-11-20T09:00:00.000Z"
    const outcome = {
      id, ownerId, botId: "bot-1", statement: "Grow downloads", state: "active" as const, automationId: "auto-1",
      cronExpression: "0 9 * * *", timezone: "UTC", createdAt: created, updatedAt: created,
    }
    await outcomeStore(store).upsertOutcome(outcome)
    await outcomeStore(store).upsertOutcome({ ...outcome, state: "paused", createdAt: "2030-01-01T00:00:00.000Z", updatedAt: "2026-11-21T09:00:00.000Z" })
    const saved = await outcomeStore(store).getOutcome(id)
    assert.equal(saved?.state, "paused")
    assert.equal(saved?.createdAt, created)
    assert.deepEqual((await outcomeStore(store).listOutcomes(ownerId)).map(o => o.id), [id])
    assert.deepEqual(await outcomeStore(store).getOutcomeData(id), { metrics: [], dashboards: [] })

    const metric = { id: "m1", name: "Downloads", unit: "count", howComputed: "pypistats", kind: "level" as const, target: null, isPrimary: true, points: [{ date: "2026-11-20", value: 5 }], updatedAt: created }
    await Promise.all([1, 2, 3].map(n => outcomeStore(store).updateOutcomeData(id, data => ({ ...data, metrics: [...data.metrics, { ...metric, id: `m${n}` }] }))))
    assert.deepEqual((await outcomeStore(store).getOutcomeData(id))?.metrics.map(m => m.id).sort(), ["m1", "m2", "m3"])
    assert.equal(await outcomeStore(store).updateOutcomeData(`missing-${randomUUID()}`, data => data), null)
    const seen: boolean[] = []
    const claim = (key: string) => outcomeStore(store).updateOutcomeData(id, (data, fresh) => { seen.push(fresh); return data }, () => key)
    await Promise.all([claim("pr-1"), claim("pr-1"), claim("pr-2")])
    assert.deepEqual(seen.sort(), [false, true, true], "each piece of work is new once")
    await assert.rejects(outcomeStore(store).updateOutcomeData(id, () => { throw new Error("no") }, () => "pr-3"))
    seen.length = 0
    await claim("pr-3")
    assert.deepEqual(seen, [true], "a failed change does not use the name up")

    for (let n = 0; n < 5; n++) {
      await outcomeStore(store).addOutcomePost({ id: `${id}-p${n}`, outcomeId: id, kind: "update", text: `post ${n}`, metricId: n ? null : "m1", sessionId: null, createdAt: `2026-11-2${n}T09:00:00.000Z` })
    }
    const page = await outcomeStore(store).listOutcomePosts(id, 2)
    assert.deepEqual(page.map(p => p.text), ["post 4", "post 3"])
    assert.deepEqual((await outcomeStore(store).listOutcomePosts(id, 10, page[1].createdAt)).map(p => p.text), ["post 2", "post 1", "post 0"])
    assert.equal((await outcomeStore(store).listOutcomePosts(id, 10)).at(-1)?.metricId, "m1")

    assert.equal(await outcomeStore(store).deleteOutcome(id), true)
    assert.equal(await outcomeStore(store).getOutcome(id), null)
    assert.deepEqual(await outcomeStore(store).listOutcomePosts(id, 10), [])
    assert.equal(await outcomeStore(store).deleteOutcome(id), false)
  })
}

it("upserts session pull requests and updates status on new head commits", { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const store = new PostgresStore(pool)
  const repository = `Example/upsert-${randomUUID()}`
  t.after(async () => {
    try {
      await pool.query("DELETE FROM session_pull_requests WHERE repository = $1", [repository.toLowerCase()])
    } finally {
      await store.close()
    }
  })
  await store.init()
  const headSha = "a".repeat(40)
  const base = {
    repository, prNumber: 19, sessionId: "sess-upsert", branch: "feature/docs", headSha,
    status: "open" as const,
  }
  const inserted = await store.upsertSessionPullRequest(base)
  assert.equal(inserted.repository, repository.toLowerCase())
  assert.equal(inserted.headSha, headSha)
  await store.updateSessionPullRequest(repository, base.prNumber, { status: "closed" })
  // A stale re-upsert for the same head keeps the status that landed since the read.
  const preserved = await store.upsertSessionPullRequest(base)
  assert.equal(preserved.status, "closed")
  // A new head commit replaces the head and resets status.
  const nextSha = "b".repeat(40)
  const replaced = await store.upsertSessionPullRequest({ ...base, headSha: nextSha })
  assert.equal(replaced.headSha, nextSha)
  assert.equal(replaced.status, "open")
})

it("links an SSO sign-in to the password account with the same email in Postgres", { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const store = new PostgresStore(pool)
  const suffix = randomUUID()
  const userId = `user-${suffix}`
  const subject = `oidc-sub-${suffix}`
  const alphaId = `oidc-alpha-${suffix}`
  const betaId = `oidc-beta-${suffix}`
  t.after(async () => {
    try {
      await pool.query("DELETE FROM users WHERE id = $1", [userId])
      await pool.query("DELETE FROM gateway_grants WHERE user_id = ANY($1)", [[alphaId, betaId]])
    } finally {
      await store.close()
    }
  })
  await store.init()
  const accounts = new Accounts(loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "accounts", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
    MOYAI_SESSION_SECRET: ["postgres", "directory", "test", "secret", "32", "chars"].join("-"),
  }), store)
  const email = `linked-${suffix}@example.test`
  await store.createUser({
    id: userId, email, name: "Linked", role: "member", teamId: null,
    passwordHash: await hashPassword("linked password 42"), disabled: false, sessionEpoch: 0,
    grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  assert.equal((await store.findSignInAccount(email.toUpperCase()))?.id, userId)

  const identity = {
    id: alphaId, subject, email: email.toUpperCase(), name: "Linked IdP",
    role: "member" as const, teamId: "team-alpha", emailVerified: true,
  }
  await store.updateGatewayGrant(alphaId, async () => "sealed-grant")
  await accounts.recordSignIn(identity)
  const linked = await store.getUser(userId)
  assert.deepEqual(
    [linked?.role, linked?.teamId, linked?.name, linked?.email, linked?.grantIds],
    ["member", "team-alpha", "Linked", email, [subject, alphaId]])
  assert.ok(linked?.lastSignInAt)
  assert.equal((await store.findUserByGrant(subject))?.id, userId)
  assert.equal((await store.findUserByGrant(alphaId))?.id, userId)
  assert.equal(await accounts.isActive(subject), true)

  // Another sign-in from a changed IdP team updates the row and keeps grant IDs unique.
  await store.updateGatewayGrant(betaId, async () => "sealed-grant-beta")
  await accounts.recordSignIn({ ...identity, id: betaId, teamId: "team-beta" })
  const moved = await store.getUser(userId)
  assert.deepEqual([moved?.teamId, moved?.grantIds?.sort()], ["team-beta", [alphaId, betaId, subject].sort()])

  // A sign-in without a team claim keeps the password account's team instead of clearing it.
  await accounts.recordSignIn({ ...identity, id: `oidc-none-${suffix}`, teamId: null })
  assert.equal((await store.getUser(userId))?.teamId, "team-beta")

  // Disabling revokes the held grants and blocks the next SSO sign-in without adding a user.
  await accounts.updateUser(userId, { disabled: true })
  assert.deepEqual([await store.getGatewayGrant(alphaId), await store.getGatewayGrant(betaId)], [null, null])
  await assert.rejects(accounts.recordSignIn({ ...identity, id: betaId, teamId: "team-beta" }), { statusCode: 403 })
  assert.equal(await accounts.isActive(subject), false)
  assert.equal((await store.findUserByGrant(betaId))?.id, userId)
})

it("merges a duplicate SSO row created before linking into the password account in Postgres", { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const store = new PostgresStore(pool)
  const suffix = randomUUID()
  const userId = `user-${suffix}`
  const subject = `oidc-sub-${suffix}`
  const alphaId = `oidc-alpha-${suffix}`
  t.after(async () => {
    try {
      await pool.query("DELETE FROM users WHERE id = ANY($1)", [[userId, subject]])
      await pool.query("DELETE FROM gateway_grants WHERE user_id = $1", [alphaId])
    } finally {
      await store.close()
    }
  })
  await store.init()
  const accounts = new Accounts(loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "accounts", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_PUBLIC_URL: "https://moyai.example.test",
    MOYAI_SESSION_SECRET: ["postgres", "directory", "test", "secret", "32", "chars"].join("-"),
  }), store)
  const email = `duplicate-${suffix}@example.test`
  // The password account plus the duplicate SSO row an earlier Moyai created for the same email.
  await store.createUser({
    id: userId, email, name: "Linked", role: "member", teamId: "team-old",
    passwordHash: await hashPassword("linked password 42"), disabled: false, sessionEpoch: 0,
    grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  await store.ensureUser({
    id: subject, email, name: "Linked IdP", role: "admin", teamId: "team-alpha",
    passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [`oidc-old-${suffix}`],
    createdAt: new Date().toISOString(), lastSignInAt: null,
  })
  await store.updateGatewayGrant(alphaId, async () => "sealed-grant")
  await accounts.recordSignIn({
    id: alphaId, subject, email: email.toUpperCase(), name: "Linked IdP",
    role: "member" as const, teamId: "team-alpha", emailVerified: true,
  })

  // One row remains: the password account, holding the duplicate's role, grants and the new team.
  assert.equal(await store.getUser(subject), null)
  const merged = await store.getUser(userId)
  assert.deepEqual(
    [merged?.role, merged?.teamId, merged?.name, merged?.email, merged?.grantIds?.sort()],
    ["admin", "team-alpha", "Linked", email, [subject, alphaId, `oidc-old-${suffix}`].sort()])
  assert.ok(merged?.lastSignInAt)
  assert.deepEqual(
    [(await store.findUserByGrant(subject))?.id, (await store.findUserByGrant(`oidc-old-${suffix}`))?.id, (await store.findUserByGrant(alphaId))?.id],
    [userId, userId, userId])
})

for (const backend of ["memory", "postgres"]) {
  it(`lists sessions a person joined but does not own, following harness switches (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
    const store = backend === "postgres" ? new PostgresStore(new pg.Pool({ connectionString: databaseUrl, max: 2 })) : new MemoryStore()
    const [me, owner, tag] = [randomUUID(), randomUUID(), randomUUID()]
    const now = new Date().toISOString()
    const ids: string[] = []
    t.after(async () => {
      try { for (const id of ids) await store.deleteSession(id) } finally { await store.close() }
    })
    await store.init()
    const add = async (name: string, userId: string, senders: (string | null)[], linkedFrom: string | null = null) => {
      const id = `${name}-${tag}`
      ids.push(id)
      await store.createSession(SessionSchema.parse({ id, title: name, userId, harnessId: "codex", blueprintId: "b", modelId: "m",
        linkedFromSessionId: linkedFrom && `${linkedFrom}-${tag}`, createdAt: now, updatedAt: now, lastActiveAt: now }))
      for (const initiatorUserId of senders) await store.createRun(RunSchema.parse({
        id: randomUUID(), sessionId: id, operationKey: randomUUID(), status: "completed", prompt: "p", harnessId: "codex", modelId: "m",
        writerEpoch: 0, initiatorUserId, initiatorSource: "slack", startedAt: now, finishedAt: now }))
    }
    await add("mine", me, [me])
    await add("joined", owner, [owner, me, me])
    await add("switched", owner, [], "joined")
    await add("unrelated", owner, [owner, null])
    const titles = async (limit = 10) => (await store.participatedSessions(me, limit)).map(session => session.title).sort()
    assert.deepEqual(await titles(), ["joined", "switched"])
    assert.equal((await titles(1)).length, 1)
    assert.deepEqual((await store.listSessions(me, { sidebar: true })).map(session => session.title), ["mine"])
    // A pin belongs to the person who set it. It joins the session and survives the limit.
    const pins = async (limit = 10) => (await store.participatedSessions(me, limit)).filter(session => session.pinned).map(session => session.title)
    assert.deepEqual(await pins(), [])
    assert.equal(await store.pinSession(`unrelated-${tag}`, me, true), true)
    assert.deepEqual(await titles(), ["joined", "switched", "unrelated"])
    assert.deepEqual(await titles(1), ["unrelated"])
    assert.deepEqual(await pins(), ["unrelated"])
    assert.ok(!(await store.getSession(`unrelated-${tag}`))!.pinned)
    assert.equal(await store.pinSession(`unrelated-${tag}`, me, false), true)
    assert.deepEqual(await pins(), [])
    assert.deepEqual(await titles(), ["joined", "switched", "unrelated"])
    assert.equal(await store.pinSession(`joined-${tag}`, owner, true), true)
    assert.equal((await store.getSession(`joined-${tag}`))!.pinned, true)
    assert.deepEqual(await pins(), [])
    assert.equal(await store.pinSession("missing", me, true), false)
  })
}

it("runs a slice's calls in the store's transaction", { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const store = new PostgresStore(pool)
  const id = randomUUID()
  t.after(async () => {
    try { await pool.query("DELETE FROM sessions WHERE id = $1", [id]) } finally { await store.close() }
  })
  await store.init()
  const now = new Date().toISOString()
  await store.createSession(SessionSchema.parse({
    id, title: "Before", userId: randomUUID(), status: "paused", harnessId: "h", blueprintId: "b", modelId: "m",
    createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const titles = defineStoreSlice<{ rename(id: string, title: string): Promise<void> }>({
    id: "test-titles",
    operations: { rename: "write" },
    postgres: db => ({ rename: async (id, title) => { await db.execute(sql`UPDATE sessions SET title = ${title} WHERE id = ${id}`) } }),
    memory: () => { throw new Error("postgres only") },
  })
  assert.equal(store.slice(titles), store.slice(titles), "one instance per store")
  await assert.rejects(store.withSession(id, async tx => {
    assert.notEqual(tx.slice(titles), store.slice(titles))
    await tx.slice(titles).rename(id, "Incomplete")
    throw new Error("abort transaction")
  }), /abort transaction/)
  assert.equal((await store.getSession(id))?.title, "Before")
  await store.withSession(id, tx => tx.slice(titles).rename(id, "After"))
  assert.equal((await store.getSession(id))?.title, "After")
})

it("keeps serving after Postgres ends one of the pool's idle connections", { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const store = new PostgresStore(pool)
  const admin = new pg.Client(databaseUrl)
  await admin.connect()
  t.after(async () => {
    await admin.end()
    await store.close()
  })
  const warn = t.mock.method(console, "warn", () => {})
  const { rows: [{ pid }] } = await pool.query("SELECT pg_backend_pid() AS pid")
  await admin.query("SELECT pg_terminate_backend($1)", [pid])
  for (let attempt = 0; attempt < 100 && pool.totalCount; attempt++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pool.totalCount, 0)
  assert.equal(warn.mock.callCount(), 1)
  assert.equal((await pool.query("SELECT 1 AS ok")).rows[0].ok, 1)
})
