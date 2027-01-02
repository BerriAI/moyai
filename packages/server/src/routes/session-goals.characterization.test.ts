import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import type { SessionGoal } from "@moyai/shared"
import {
  OWNER, between, deliverDueWakes, endTurn, orchestrationMcp, ownerTurn, sweepGoals, testServer, unattendedTurn,
} from "./goals-outcomes.fixture.js"

// Characterization tests for session goals, written before goals move off the
// shared Store into their own slice (#2114). They pin what the goal tools and
// the session routes answer today, and what those answers say was stored. A
// goal is only ever read back through goal_status, the session page, the
// session list and the goal's pending check, never through the store's goal
// methods, so a move between files or packages must leave every test green.
// The clock stands still at START and only moves where a test says so: checks
// are delivered and the watchdog is run at a chosen instant through the
// fixture, so no assertion depends on how long a run takes.

const DAY = 24 * 60 * 60 * 1000
const START = Date.UTC(2026, 5, 15, 12)
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const REMINDERS = {
  created: "You are working this goal now. End this and every later working turn with goal_update; the server wakes this session until the goal is done.",
  scheduled: "Next check scheduled. Finish your turn.",
  claimed: "Completion claim recorded. A separate verification turn now re-checks every criterion independently; finish your turn.",
  completed: "Goal completed. Report the evidence to the owner in your reply.",
  blocked: "Goal parked as blocked. Tell the owner exactly what you need; it re-checks in a day, then less often while nothing changes, and resumes when they reply or send !goal resume.",
  expired: "Budget exhausted: this goal is now expired. Do not schedule more work; report what is done and what remains.",
  afterExpiry: "This goal is expired. Report the final state to the owner; no further checks will run.",
  pausedNote: "Note recorded; the goal is paused, so no tick was spent and no check was scheduled.",
  pausedBlocker: "Blocker recorded; the goal stays paused.",
  pausedClaim: "Completion claim recorded, but the goal is paused; it is verified after !goal resume.",
  resumedBlocker: "Blocker recorded, but the owner resumed this goal after your turn started; the already-scheduled check stands.",
}

const GOAL = { objective: "Get the build green", criteria: ["CI on main passes", "no open P0 issue"] }
const EVIDENCE = [
  { index: 1, status: "passed", evidence: "CI run 812 is green" },
  { index: 2, status: "passed", evidence: "issue search returns none" },
]

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: START })
  const server = await testServer()
  t.after(server.close)
  const mcp = orchestrationMcp(server)
  const { app, store } = server
  /** A session of the owner's with one running turn of theirs. */
  const start = async (options: { unattended?: boolean } = {}) => {
    const session = await server.orchestrator.createSession({ userId: OWNER, title: "Goal session" })
    const run = options.unattended ? await unattendedTurn(server, session) : await ownerTurn(server, session, "/goal get the build green")
    return { session, run }
  }
  /** The goal as the session page shows it. */
  const page = async (sessionId: string) =>
    (await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` })).json().session.goal as SessionGoal | null
  /** The goal as the session list shows it: undefined when the list carries none for that session. */
  const listed = async (sessionId: string) => {
    const { sessions } = (await app.inject({ method: "GET", url: "/api/sessions" })).json() as { sessions: Array<{ id: string; goal?: SessionGoal | null }> }
    return sessions.find(session => session.id === sessionId)?.goal
  }
  /** The goal's pending check, if one is scheduled. */
  const check = async (sessionId: string) => {
    const wakes = (await store.sessionWakes({ sessionId })).filter(wake => wake.goalId === sessionId)
    assert.ok(wakes.length <= 1, "a goal never has two pending checks")
    if (!wakes.length) return undefined
    const { dueAt, ...wake } = wakes[0]
    assert.ok(dueAt, "a goal's check always has a due time")
    return { ...wake, dueAt }
  }
  const control = (sessionId: string, op: string) => app.inject({ method: "PATCH", url: `/api/sessions/${sessionId}/goal`, payload: { op } })
  return { server, mcp, start, page, listed, check, control }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

/** Everything a caller can see of the goal, so a refused call can be shown to have changed none of it. */
async function visible({ mcp, page, check }: Fixture, sessionId: string, run: string) {
  return { status: await mcp.ok(run, "goal_status"), page: await page(sessionId), check: await check(sessionId) }
}

describe("session goals: creating one", () => {
  it("goal_create answers with the goal summary and a reminder, and the session page, session list and goal_status show the same goal", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    assert.deepEqual(await f.mcp.ok(run, "goal_status"), { goal: null }, "a session starts without a goal")
    assert.equal(await f.page(session.id), null)
    assert.equal(await f.listed(session.id), undefined)

    const created = await f.mcp.ok(run, "goal_create", { objective: "  Get the build green  ", criteria: [" CI on main passes ", "no open P0 issue"] })
    const summary = {
      sessionId: session.id,
      objective: "Get the build green",
      criteria: [{ text: "CI on main passes", status: "pending" }, { text: "no open P0 issue", status: "pending" }],
      state: "active", note: "", ticks: 1, maxTicks: null, expiresAt: null, intervalSeconds: 900,
    }
    assert.deepEqual(created, { ...summary, reminder: REMINDERS.created })
    assert.deepEqual(await f.mcp.ok(run, "goal_status"), summary, "goal_status is the summary without the reminder")

    const shown = await f.page(session.id)
    assert.ok(shown)
    assert.match(shown.updatedAt, ISO)
    const { sessionId: _sessionId, intervalSeconds: _intervalSeconds, ...card } = summary
    assert.deepEqual(shown, { ...card, updatedAt: shown.updatedAt }, "the web card drops the session id and interval and adds updatedAt")
    assert.deepEqual(await f.listed(session.id), shown, "the session list carries the same card")
    assert.equal(await f.check(session.id), undefined, "the creating turn works the goal itself: no check is scheduled until it reports")
  })

  it("a goal's budgets and interval are clamped when it is created, and the time box is counted from creation", async t => {
    const f = await fixture(t)
    const make = async (args: Record<string, unknown>) => {
      const { session, run } = await f.start()
      const created = await f.mcp.ok(run, "goal_create", { ...GOAL, ...args })
      return { created, createdAt: (await f.page(session.id))!.updatedAt }
    }
    const unbudgeted = await make({})
    assert.deepEqual([unbudgeted.created.intervalSeconds, unbudgeted.created.maxTicks, unbudgeted.created.expiresAt], [900, null, null])

    assert.equal((await make({ intervalSeconds: 5 })).created.intervalSeconds, 60, "checks are never closer than a minute")
    assert.equal((await make({ intervalSeconds: 7 * 24 * 60 * 60 })).created.intervalSeconds, 86_400, "or further apart than a day")
    assert.equal((await make({ maxTicks: 7 })).created.maxTicks, 7)
    assert.equal((await make({ maxTicks: 5_000_000 })).created.maxTicks, 100_000)

    const boxed = await make({ maxHours: 2 })
    assert.equal(between(boxed.createdAt, boxed.created.expiresAt), 2 * 60 * 60 * 1000)
    assert.ok(boxed.created.reminder.startsWith(`${REMINDERS.created} Time box: the owner asked for work until ${boxed.created.expiresAt}, 2 hours from now.`), boxed.created.reminder)
    const brief = await make({ maxHours: 0.0001 })
    assert.equal(between(brief.createdAt, brief.created.expiresAt), 60_000, "a time box is at least a minute")
    const endless = await make({ maxHours: 1_000_000 })
    assert.equal(between(endless.createdAt, endless.created.expiresAt), 365 * DAY, "and at most a year")
  })

  it("refuses a second goal while one is live, a goal without criteria, and a report before any goal exists", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    assert.deepEqual(await f.mcp.refused(run, "goal_update", { status: "continue", note: "started" }),
      { error: "This session has no goal. Create one first with goal_create." })
    for (const invalid of [{ objective: "x", criteria: [] }, { objective: " ", criteria: ["y"] }, { objective: "x", criteria: [" "] }, { criteria: ["y"] }]) {
      const refusal = await f.mcp.refused(run, "goal_create", invalid)
      assert.match(refusal.error, /Invalid arguments for tool goal_create/)
    }
    assert.equal(await f.page(session.id), null, "a refused goal is not stored")

    await f.mcp.ok(run, "goal_create", GOAL)
    const before = await visible(f, session.id, run)
    const duplicate = await f.mcp.raw(run, "goal_create", { objective: "Something else", criteria: ["anything"] })
    assert.equal(duplicate.isError, true)
    // The refusal is a tool error line followed by the JSON body a harness reads.
    assert.deepEqual(duplicate.content.map(part => part.type), ["text", "text"])
    assert.match(duplicate.content[0].text, /^Moyai tool error: orchestration\.operation_failed/)
    assert.deepEqual(JSON.parse(duplicate.content[1].text), { error: "This session already has a active goal. The owner can close it with !goal cancel." })
    assert.deepEqual(await visible(f, session.id, run), before, "the live goal is untouched")

    // Every live state blocks a second goal, and names itself in the refusal.
    assert.equal((await f.control(session.id, "pause")).statusCode, 200)
    assert.match((await f.mcp.refused(run, "goal_create", GOAL)).error, /^This session already has a paused goal\./)
  })

  it("a closed goal is replaced by the next goal_create, which starts from a clean slate", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", { ...GOAL, maxTicks: 9 })
    await f.mcp.ok(run, "goal_update", { status: "continue", note: "first goal", criteria: [EVIDENCE[0]] })
    assert.equal((await f.control(session.id, "cancel")).statusCode, 200)

    const next = await f.mcp.ok(run, "goal_create", { objective: "Ship the fix", criteria: ["PR merged"] })
    assert.deepEqual(next, {
      sessionId: session.id, objective: "Ship the fix", criteria: [{ text: "PR merged", status: "pending" }],
      state: "active", note: "", ticks: 1, maxTicks: null, expiresAt: null, intervalSeconds: 900, reminder: REMINDERS.created,
    })
    assert.equal((await f.page(session.id))?.objective, "Ship the fix")
    assert.equal(await f.check(session.id), undefined)
  })
})

describe("session goals: reporting with goal_update", () => {
  it("a continue report spends a tick, stores the note and schedules the next check one interval out", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", GOAL)

    const first = await f.mcp.ok(run, "goal_update", { status: "continue", note: "  rebased the branch  " })
    const shown = (await f.page(session.id))!
    assert.deepEqual(first, {
      sessionId: session.id, objective: GOAL.objective,
      criteria: GOAL.criteria.map(text => ({ text, status: "pending" })),
      state: "active", note: "rebased the branch", ticks: 2, maxTicks: null, expiresAt: null, intervalSeconds: 900,
      nextCheckAt: first.nextCheckAt, reminder: REMINDERS.scheduled,
    })
    assert.equal(between(shown.updatedAt, first.nextCheckAt), 900_000, "the default interval")
    assert.deepEqual([shown.note, shown.ticks, shown.state], ["rebased the branch", 2, "active"])

    const check = await f.check(session.id)
    assert.ok(check, "the next check is scheduled")
    const { prompt } = check
    assert.deepEqual(
      [check.id, check.sessionId, check.userId, check.teamId, check.originRunId, check.slack, check.goalId, check.dueAt, check.authorized],
      [`goal:${session.id}`, session.id, OWNER, null, run, false, session.id, first.nextCheckAt, true],
      "one timer per goal, owned by the session's owner, bound to the turn that created the goal, and keeping the owner's access",
    )
    assert.ok(!check.resumedDuringRunIds?.length)
    // The check tells the next turn what the goal is and how far it got.
    assert.ok(prompt.startsWith("Persistent goal check for this session.\n\nObjective: Get the build green\n\nAcceptance criteria:\n1. [·] CI on main passes\n2. [·] no open P0 issue\n\nLast note: rebased the branch\n\n"), prompt)
    assert.match(prompt, /call goal_update with status "continue"/)

    // nextCheckSeconds picks this wait, is clamped like the interval, and becomes the goal's interval.
    const second = await f.mcp.ok(run, "goal_update", { status: "continue", note: "waiting on CI", nextCheckSeconds: 120 })
    assert.deepEqual([second.ticks, second.intervalSeconds], [3, 120])
    assert.equal(between((await f.page(session.id))!.updatedAt, second.nextCheckAt), 120_000)
    assert.equal((await f.check(session.id))!.dueAt, second.nextCheckAt, "the one pending check moves; a second is never added")
    const third = await f.mcp.ok(run, "goal_update", { status: "continue", note: "still waiting" })
    assert.equal(between((await f.page(session.id))!.updatedAt, third.nextCheckAt), 120_000, "later reports keep the chosen interval")
    assert.equal((await f.mcp.ok(run, "goal_update", { status: "continue", note: "poll", nextCheckSeconds: 1 })).intervalSeconds, 60)
    assert.equal((await f.mcp.ok(run, "goal_update", { status: "continue", note: "sleep", nextCheckSeconds: 999_999 })).intervalSeconds, 86_400)
  })

  it("criteria carry their status and evidence from report to report, and a refused report changes nothing", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", GOAL)
    const report = (criteria: unknown[]) => f.mcp.ok(run, "goal_update", { status: "continue", note: "checked", criteria })

    assert.deepEqual((await report([{ index: 1, status: "passed", evidence: "  CI run 812 is green  " }])).criteria, [
      { text: GOAL.criteria[0], status: "passed", evidence: "CI run 812 is green" },
      { text: GOAL.criteria[1], status: "pending" },
    ])
    assert.deepEqual((await f.page(session.id))!.criteria, (await f.mcp.ok(run, "goal_status")).criteria)
    assert.match((await f.check(session.id))!.prompt, /1\. \[✓\] CI on main passes — evidence: CI run 812 is green\n2\. \[·\] no open P0 issue/)

    // Evidence once recorded stays until the criterion is reset to pending.
    assert.deepEqual((await report([{ index: 1, status: "passed" }])).criteria[0], { text: GOAL.criteria[0], status: "passed", evidence: "CI run 812 is green" })
    assert.deepEqual((await report([{ index: 1, status: "failed" }])).criteria[0], { text: GOAL.criteria[0], status: "failed", evidence: "CI run 812 is green" })
    assert.match((await f.check(session.id))!.prompt, /1\. \[✗\] CI on main passes/)
    assert.deepEqual((await report([{ index: 1, status: "pending" }])).criteria[0], { text: GOAL.criteria[0], status: "pending" })
    // Later entries for the same criterion win, and untouched criteria keep their state.
    assert.deepEqual((await report([{ index: 2, status: "failed", evidence: "P0 #41 is open" }, { index: 2, status: "passed", evidence: "P0 #41 closed" }])).criteria, [
      { text: GOAL.criteria[0], status: "pending" },
      { text: GOAL.criteria[1], status: "passed", evidence: "P0 #41 closed" },
    ])

    const before = await visible(f, session.id, run)
    assert.deepEqual(await f.mcp.refused(run, "goal_update", { status: "continue", note: "lost", criteria: [{ index: 1, status: "passed" }] }),
      { error: "Criterion 1 cannot pass without evidence: cite the external check (test run, PR state, file) that proves it." })
    assert.deepEqual(await f.mcp.refused(run, "goal_update", { status: "continue", note: "lost", criteria: [{ index: 3, status: "failed" }] }),
      { error: "There is no criterion 3; the goal has 2. Indexes are 1-based." })
    assert.deepEqual(await f.mcp.refused(run, "goal_update", { status: "done", note: "lost" }), {
      error: "The goal is not done; these criteria lack a passed status with evidence: 1. [·] CI on main passes. Record each through the criteria field ({index, status, evidence}), or keep working with status \"continue\".",
    })
    for (const invalid of [{ status: "finished", note: "x" }, { status: "continue" }, { status: "continue", note: " " }, { status: "continue", note: "x", criteria: [{ index: 0, status: "passed", evidence: "e" }] }]) {
      assert.match((await f.mcp.refused(run, "goal_update", invalid)).error, /Invalid arguments for tool goal_update/)
    }
    assert.deepEqual(await visible(f, session.id, run), before, "no tick, note, criterion or check moved")
  })

  it("a done claim is only closed by the separate verification turn, which must bring its own evidence", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", GOAL)

    const claimed = await f.mcp.ok(run, "goal_update", { status: "done", note: "everything passes", criteria: EVIDENCE })
    assert.deepEqual([claimed.state, claimed.ticks, claimed.reminder], ["verifying", 1, REMINDERS.claimed])
    assert.ok(!("nextCheckAt" in claimed))
    const shown = (await f.page(session.id))!
    assert.equal(shown.state, "verifying")
    assert.equal((await f.listed(session.id))?.state, "verifying", "a goal under verification is still live")
    const check = (await f.check(session.id))!
    assert.equal(check.dueAt, shown.updatedAt, "verification is due at once")
    assert.ok(check.prompt.startsWith("Independent verification of this session's persistent goal."), check.prompt)
    assert.match(check.prompt, /Claimed criteria:\n1\. \[✓\] CI on main passes — evidence: CI run 812 is green\n2\. \[✓\] no open P0 issue — evidence: issue search returns none\n\nCompletion note: everything passes\n/)

    // The claiming turn cannot confirm or withdraw its own claim.
    const locked = { error: "Only the scheduled verification turn can update this claim. Finish your turn and wait for verification." }
    assert.deepEqual(await f.mcp.refused(run, "goal_update", { status: "done", note: "really", criteria: EVIDENCE }), locked)
    assert.deepEqual(await f.mcp.refused(run, "goal_update", { status: "continue", note: "never mind" }), locked)

    // The claiming turn ends, and the verification turn is delivered.
    const [verifier] = await deliverDueWakes(f.server, session.id, new Date(Date.now() + 1000), () => endTurn(f.server, run))
    assert.ok(verifier, "the verification turn is queued")
    assert.match(verifier.prompt, /Independent verification of this session's persistent goal\./)
    assert.equal(await f.check(session.id), undefined, "delivering the check consumes it")

    // The claimed evidence does not count: the verifier starts from pending criteria.
    assert.deepEqual(await f.mcp.refused(verifier.id, "goal_update", { status: "done", note: "looks right" }), {
      error: "The goal is not done; these criteria lack a passed status with evidence: 1. [·] CI on main passes; 2. [·] no open P0 issue. Record each through the criteria field ({index, status, evidence}), or keep working with status \"continue\".",
    })
    assert.equal((await f.page(session.id))!.state, "verifying")

    const fresh = [{ index: 1, status: "passed", evidence: "re-ran CI: run 813 green" }, { index: 2, status: "passed", evidence: "searched again: none" }]
    const done = await f.mcp.ok(verifier.id, "goal_update", { status: "done", note: "verified independently", criteria: fresh })
    assert.deepEqual(done, {
      sessionId: session.id, objective: GOAL.objective,
      criteria: [
        { text: GOAL.criteria[0], status: "passed", evidence: "re-ran CI: run 813 green" },
        { text: GOAL.criteria[1], status: "passed", evidence: "searched again: none" },
      ],
      state: "done", note: "verified independently", ticks: 1, maxTicks: null, expiresAt: null, intervalSeconds: 900,
      reminder: REMINDERS.completed,
    })
    assert.equal(await f.check(session.id), undefined, "a finished goal schedules nothing")

    // A finished goal stays on the session page, leaves the session list, and takes no more reports or controls.
    assert.equal((await f.page(session.id))!.state, "done")
    assert.equal(await f.listed(session.id), undefined)
    assert.deepEqual(await f.mcp.refused(verifier.id, "goal_update", { status: "continue", note: "one more thing" }), { error: "This goal is already done." })
    for (const [op, error] of [
      ["pause", "This goal is done; only an active, verifying or blocked goal can be paused."],
      ["resume", "This goal is done; only a paused or blocked goal can be resumed."],
      ["cancel", "This goal is already done."],
    ]) {
      const refused = await f.control(session.id, op)
      assert.deepEqual([refused.statusCode, refused.json()], [409, { error }])
    }
    const removed = await f.server.app.inject({ method: "DELETE", url: `/api/sessions/${session.id}` })
    assert.deepEqual([removed.statusCode, removed.json()], [200, { ok: true }], "a closed goal does not guard its session")
  })

  it("a verification turn that finds a gap sends the goal back to work", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", GOAL)
    await f.mcp.ok(run, "goal_update", { status: "done", note: "everything passes", criteria: EVIDENCE })
    const [verifier] = await deliverDueWakes(f.server, session.id, new Date(Date.now() + 1000), () => endTurn(f.server, run))

    const rejected = await f.mcp.ok(verifier.id, "goal_update", {
      status: "continue", note: "main went red again", criteria: [{ index: 1, status: "failed", evidence: "run 814 failed" }],
    })
    assert.deepEqual([rejected.state, rejected.ticks, rejected.reminder], ["active", 2, REMINDERS.scheduled])
    assert.deepEqual(rejected.criteria, [
      { text: GOAL.criteria[0], status: "failed", evidence: "run 814 failed" },
      { text: GOAL.criteria[1], status: "passed", evidence: "issue search returns none" },
    ], "a rejected claim keeps what the working turn recorded")
    const check = (await f.check(session.id))!
    assert.equal(check.dueAt, rejected.nextCheckAt)
    assert.ok(check.prompt.startsWith("Persistent goal check for this session."), "work resumes with an ordinary check")
    // Once work has resumed, any later turn may report again.
    await endTurn(f.server, verifier.id)
    const later = await ownerTurn(f.server, session)
    assert.equal((await f.mcp.ok(later, "goal_update", { status: "continue", note: "fixing main" })).ticks, 3)
  })

  it("a blocked report parks the goal for a day, and the owner's resume puts it straight back to work", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", GOAL)

    const blocked = await f.mcp.ok(run, "goal_update", { status: "blocked", note: "need the deploy key", criteria: [EVIDENCE[1]] })
    assert.deepEqual(blocked, {
      sessionId: session.id, objective: GOAL.objective,
      criteria: [{ text: GOAL.criteria[0], status: "pending" }, { text: GOAL.criteria[1], status: "passed", evidence: "issue search returns none" }],
      state: "blocked", note: "need the deploy key", ticks: 2, maxTicks: null, expiresAt: null, intervalSeconds: 900,
      reminder: REMINDERS.blocked,
    })
    const parked = (await f.page(session.id))!
    assert.equal((await f.listed(session.id))?.state, "blocked")
    const recheck = (await f.check(session.id))!
    assert.equal(between(parked.updatedAt, recheck.dueAt), DAY)
    assert.match(recheck.prompt, /Last note: need the deploy key\n\nThis goal is blocked\. Re-check whether the blocker cleared/)
    // A second blocked report from a turn that is not the goal's own recheck starts the day again.
    const again = await f.mcp.ok(run, "goal_update", { status: "blocked", note: "still need the deploy key" })
    assert.deepEqual([again.state, again.ticks, again.reminder], ["blocked", 3, REMINDERS.blocked])
    assert.equal(between((await f.page(session.id))!.updatedAt, (await f.check(session.id))!.dueAt), DAY)

    const resumed = await f.control(session.id, "resume")
    assert.equal(resumed.statusCode, 200)
    const body = resumed.json() as { ok: boolean; goal: SessionGoal }
    assert.deepEqual(body, { ok: true, goal: { ...(await f.page(session.id))!, state: "active" } })
    assert.deepEqual([body.goal.state, body.goal.ticks, body.goal.note], ["active", 3, "still need the deploy key"], "a resume spends no tick")
    const next = (await f.check(session.id))!
    assert.equal(next.dueAt, body.goal.updatedAt, "the resumed goal is checked at once")
    assert.deepEqual(next.resumedDuringRunIds, [run], "the check remembers which turns were running when the owner resumed")
    assert.ok(next.prompt.startsWith("Persistent goal check for this session."))
    assert.doesNotMatch(next.prompt, /This goal is blocked/)

    // The turn that reported the blocker was still running: its stale blocker cannot re-park the resumed goal.
    const stale = await f.mcp.ok(run, "goal_update", { status: "blocked", note: "need the deploy key (sent earlier)" })
    assert.deepEqual([stale.state, stale.ticks, stale.reminder], ["active", 3, REMINDERS.resumedBlocker])
    assert.equal((await f.check(session.id))!.dueAt, next.dueAt)
  })

  it("the goal's own recheck finding the same blocker waits longer each time and stays quiet", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", GOAL)
    await f.mcp.ok(run, "goal_update", { status: "blocked", note: "need the deploy key" })
    await endTurn(f.server, run)

    const waits: number[] = []
    let ticks = 2
    for (const expected of ["2 days", "4 days", "7 days", "7 days"]) {
      const due = new Date(Date.parse((await f.check(session.id))!.dueAt) + 1000)
      const [recheck] = await deliverDueWakes(f.server, session.id, due)
      assert.ok(recheck, "the recheck turn is queued when it comes due")
      const report = await f.mcp.ok(recheck.id, "goal_update", { status: "blocked", note: "no reply yet" })
      assert.deepEqual([report.state, report.ticks], ["blocked", ++ticks])
      assert.equal(report.reminder, `Still blocked. The owner already has your request, so do not repeat it: end this turn with no visible text unless something changed since the last check. It re-checks in ${expected} and resumes when they reply or send !goal resume.`)
      // A corrected note from the same recheck neither spends a tick nor backs off twice.
      const repeat = await f.mcp.ok(recheck.id, "goal_update", { status: "blocked", note: "no reply yet (checked Slack too)" })
      assert.deepEqual([repeat.ticks, repeat.reminder], [ticks, report.reminder])
      waits.push(between((await f.page(session.id))!.updatedAt, (await f.check(session.id))!.dueAt) / DAY)
      await endTurn(f.server, recheck.id)
    }
    assert.deepEqual(waits, [2, 4, 7, 7])
  })
})

describe("session goals: owner controls over PATCH /api/sessions/:id/goal", () => {
  it("pause stops the checks and wins over every late report; resume and cancel answer with the goal card", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", GOAL)
    await f.mcp.ok(run, "goal_update", { status: "continue", note: "working" })
    assert.ok(await f.check(session.id))

    const paused = await f.control(session.id, "pause")
    assert.equal(paused.statusCode, 200)
    assert.deepEqual(paused.json(), { ok: true, goal: await f.page(session.id) })
    assert.deepEqual([paused.json().goal.state, paused.json().goal.ticks, paused.json().goal.note], ["paused", 2, "working"])
    assert.equal(await f.check(session.id), undefined, "a paused goal has no pending check")
    assert.equal((await f.listed(session.id))?.state, "paused", "a paused goal is still live")
    assert.equal((await f.mcp.ok(run, "goal_status")).state, "paused")

    // Reports that arrive while paused are recorded, but spend nothing and schedule nothing.
    const note = await f.mcp.ok(run, "goal_update", { status: "continue", note: "late note" })
    assert.deepEqual([note.state, note.ticks, note.note, note.nextCheckAt, note.reminder], ["paused", 2, "late note", null, REMINDERS.pausedNote])
    const blocker = await f.mcp.ok(run, "goal_update", { status: "blocked", note: "late blocker" })
    assert.deepEqual([blocker.state, blocker.ticks, blocker.note, blocker.reminder], ["paused", 2, "late blocker", REMINDERS.pausedBlocker])
    const claim = await f.mcp.ok(run, "goal_update", { status: "done", note: "late claim", criteria: EVIDENCE })
    assert.deepEqual([claim.state, claim.ticks, claim.note, claim.reminder], ["paused", 2, "late claim", REMINDERS.pausedClaim])
    assert.equal(await f.check(session.id), undefined)
    assert.deepEqual((await f.page(session.id))!.criteria.map(criterion => criterion.status), ["passed", "passed"], "the claim's evidence is kept for the resume")

    const twice = await f.control(session.id, "pause")
    assert.deepEqual([twice.statusCode, twice.json()], [409, { error: "This goal is paused; only an active, verifying or blocked goal can be paused." }])

    const resumed = await f.control(session.id, "resume")
    assert.equal(resumed.statusCode, 200)
    assert.deepEqual(resumed.json(), { ok: true, goal: await f.page(session.id) })
    assert.deepEqual([resumed.json().goal.state, resumed.json().goal.ticks, resumed.json().goal.note], ["active", 2, "late claim"])
    assert.equal((await f.check(session.id))!.dueAt, resumed.json().goal.updatedAt)
    const active = await f.control(session.id, "resume")
    assert.deepEqual([active.statusCode, active.json()], [409, { error: "This goal is active; only a paused or blocked goal can be resumed." }])

    const cancelled = await f.control(session.id, "cancel")
    assert.deepEqual([cancelled.statusCode, cancelled.json()], [200, { ok: true, goal: null }], "a cancelled goal has no card")
    assert.equal(await f.page(session.id), null)
    assert.equal(await f.listed(session.id), undefined)
    assert.equal(await f.check(session.id), undefined, "cancelling removes the pending check")
    // The agent can still read what was cancelled, but not report on it.
    assert.equal((await f.mcp.ok(run, "goal_status")).state, "cancelled")
    assert.deepEqual(await f.mcp.refused(run, "goal_update", { status: "continue", note: "carrying on" }), { error: "This goal is already cancelled." })
    for (const [op, error] of [
      ["cancel", "This goal is already cancelled."],
      ["pause", "This goal is cancelled; only an active, verifying or blocked goal can be paused."],
      ["resume", "This goal is cancelled; only a paused or blocked goal can be resumed."],
    ]) {
      const refused = await f.control(session.id, op)
      assert.deepEqual([refused.statusCode, refused.json()], [409, { error }])
    }
  })

  it("answers 404 without a goal or a session, and 400 for an operation it does not know", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    for (const op of ["pause", "resume", "cancel"]) {
      const missing = await f.control(session.id, op)
      assert.deepEqual([missing.statusCode, missing.json()], [404, { error: "This session has no goal." }])
    }
    const unknown = await f.control("sess-does-not-exist", "pause")
    assert.deepEqual([unknown.statusCode, unknown.json()], [404, { error: "Session not found" }])

    await f.mcp.ok(run, "goal_create", GOAL)
    const before = await f.page(session.id)
    for (const payload of [{ op: "stop" }, {}, { op: "pause", force: true }]) {
      const invalid = await f.server.app.inject({ method: "PATCH", url: `/api/sessions/${session.id}/goal`, payload })
      assert.equal(invalid.statusCode, 400, invalid.body)
      assert.equal(invalid.json().error, "Validation error")
    }
    assert.deepEqual(await f.page(session.id), before)
  })

  it("pausing a goal under verification drops the pending verification, and a resume goes back to ordinary work", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", GOAL)
    await f.mcp.ok(run, "goal_update", { status: "done", note: "everything passes", criteria: EVIDENCE })
    assert.equal((await f.control(session.id, "pause")).json().goal.state, "paused")
    assert.equal(await f.check(session.id), undefined)
    assert.equal((await f.control(session.id, "resume")).json().goal.state, "active")
    assert.ok((await f.check(session.id))!.prompt.startsWith("Persistent goal check for this session."))
    assert.deepEqual((await f.page(session.id))!.criteria.map(criterion => criterion.status), ["passed", "passed"])
  })
})

describe("session goals: budgets and the watchdog", () => {
  it("a goal that runs out of ticks expires on the report that would exceed them, then takes a final note or a final done", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", { ...GOAL, maxTicks: 2 })
    assert.equal((await f.mcp.ok(run, "goal_update", { status: "continue", note: "tick two" })).ticks, 2)
    assert.ok(await f.check(session.id))

    const spent = await f.mcp.ok(run, "goal_update", { status: "continue", note: "tick three would exceed the budget" })
    assert.deepEqual([spent.state, spent.ticks, spent.maxTicks, spent.note, spent.reminder],
      ["expired", 2, 2, "tick three would exceed the budget", REMINDERS.expired])
    assert.ok(!("nextCheckAt" in spent))
    assert.equal(await f.check(session.id), undefined, "an expired goal schedules nothing")
    assert.equal((await f.page(session.id))!.state, "expired", "the session page keeps the expired goal")
    assert.equal(await f.listed(session.id), undefined, "the session list does not")

    const wrapUp = await f.mcp.ok(run, "goal_update", { status: "blocked", note: "final state: CI still red" })
    assert.deepEqual([wrapUp.state, wrapUp.ticks, wrapUp.note, wrapUp.reminder], ["expired", 2, "final state: CI still red", REMINDERS.afterExpiry])
    assert.equal(await f.check(session.id), undefined)
    for (const [op, error] of [
      ["pause", "This goal is expired; only an active, verifying or blocked goal can be paused."],
      ["resume", "This goal is expired; only a paused or blocked goal can be resumed."],
      ["cancel", "This goal is already expired."],
    ]) {
      const refused = await f.control(session.id, op)
      assert.deepEqual([refused.statusCode, refused.json()], [409, { error }])
    }
    // The wrap-up may still close the goal, and needs no second verification turn.
    const done = await f.mcp.ok(run, "goal_update", { status: "done", note: "it went green after all", criteria: EVIDENCE })
    assert.deepEqual([done.state, done.reminder], ["done", REMINDERS.completed])
  })

  it("a blocked report that would exceed the tick budget expires the goal instead of parking it", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", { ...GOAL, maxTicks: 1 })
    const spent = await f.mcp.ok(run, "goal_update", { status: "blocked", note: "need the deploy key" })
    assert.deepEqual([spent.state, spent.ticks, spent.reminder], ["expired", 1, REMINDERS.expired])
    assert.equal(await f.check(session.id), undefined)
  })

  it("a time-boxed goal expires on the first report after its time is up, and each delivered check says how much time is left", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    const created = await f.mcp.ok(run, "goal_create", { ...GOAL, maxHours: 1, intervalSeconds: 60 })
    assert.equal(created.expiresAt, new Date(START + 60 * 60_000).toISOString())
    const reported = await f.mcp.ok(run, "goal_update", { status: "continue", note: "working" })
    assert.deepEqual([reported.state, reported.expiresAt, reported.nextCheckAt], ["active", created.expiresAt, new Date(START + 60_000).toISOString()])
    await endTurn(f.server, run)

    // The time left is counted when the check is delivered, not when it was scheduled: here 61 seconds in.
    t.mock.timers.setTime(START + 61_000)
    const [check] = await deliverDueWakes(f.server, session.id, new Date())
    assert.ok(check.prompt.includes(`\n\nTime box: the owner asked for work until ${created.expiresAt}, 58 minutes from now. Criteria passing early does not end a time box.`), check.prompt)

    // The hour is up when this turn reports.
    t.mock.timers.setTime(Date.parse(created.expiresAt))
    const late = await f.mcp.ok(check.id, "goal_update", { status: "continue", note: "out of time" })
    assert.deepEqual([late.state, late.ticks, late.note, late.reminder], ["expired", 2, "out of time", REMINDERS.expired])
    assert.equal(await f.check(session.id), undefined)
    assert.equal((await f.page(session.id))!.updatedAt, created.expiresAt)
  })

  it("the sweep expires a goal whose time box ran out, and gives it one wrap-up turn in place of its pending check", async t => {
    const f = await fixture(t)
    const reporting = await f.start()
    const silent = await f.start()
    for (const { run } of [reporting, silent]) {
      await f.mcp.ok(run, "goal_create", { ...GOAL, maxHours: 1 })
      await f.mcp.ok(run, "goal_update", { status: "continue", note: "working" })
    }
    const expiresAt = (await f.page(silent.session.id))!.expiresAt!

    // The sweep runs on the server's clock; here it is asked what it would do once the hour is up.
    const late = new Date(Date.parse(expiresAt) + 1000)
    await sweepGoals(f.server, late)
    for (const { session } of [reporting, silent]) {
      const shown = (await f.page(session.id))!
      assert.deepEqual([shown.state, shown.ticks, shown.note, shown.updatedAt], ["expired", 2, "working", late.toISOString()])
      const wrapUp = (await f.check(session.id))!
      assert.equal(wrapUp.dueAt, late.toISOString(), "one wrap-up turn replaces the pending check")
      assert.equal(wrapUp.prompt, [
        "This session's persistent goal ran out of budget and is now expired.",
        "Objective: Get the build green",
        "Do not schedule more work. Verify the acceptance criteria one final time, then report to the owner what is done, what is not, and what they should do next. You may call goal_update with status \"done\" only if every criterion verifiably passes.",
      ].join("\n\n"))
    }
    await sweepGoals(f.server, new Date(late.getTime() + DAY))
    assert.equal((await f.check(silent.session.id))!.dueAt, late.toISOString(), "an expired goal is not swept again")
    const final = await f.mcp.ok(reporting.run, "goal_update", { status: "continue", note: "ran out of time at 80%" })
    assert.deepEqual([final.state, final.reminder], ["expired", REMINDERS.afterExpiry])
  })

  it("a check that ends without goal_update is re-armed after the grace period, and the goal is paused once four in a row go missing", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", { ...GOAL, intervalSeconds: 60 })
    const reported = await f.mcp.ok(run, "goal_update", { status: "continue", note: "working" })
    await endTurn(f.server, run)
    const sweep = (at: Date) => sweepGoals(f.server, at)
    // Grace is twice the interval and never under ten minutes.
    const GRACE = 10 * 60_000

    let at = new Date(Date.parse(reported.nextCheckAt) + 1000)
    await sweep(new Date(at.getTime() + DAY))
    assert.equal((await f.page(session.id))!.ticks, 2, "a goal with a pending check is left alone, however late")

    let ticks = 2
    for (let missed = 1; missed <= 3; missed++) {
      // The check is delivered and its turn dies without reporting.
      const [dead] = await deliverDueWakes(f.server, session.id, at)
      assert.ok(dead, `check ${missed} is delivered`)
      await sweep(new Date(at.getTime() + DAY))
      assert.equal((await f.page(session.id))!.ticks, ticks, "a goal whose turn is still running is left alone")
      await endTurn(f.server, dead.id)
      const lastTick = Date.parse((await f.page(session.id))!.updatedAt)
      await sweep(new Date(lastTick + GRACE - 1000))
      assert.equal(await f.check(session.id), undefined, "nothing is re-armed inside the grace period")
      at = new Date(lastTick + GRACE)
      await sweep(at)
      const shown = (await f.page(session.id))!
      assert.deepEqual([shown.state, shown.ticks, shown.note, shown.updatedAt], ["active", ++ticks, "working", at.toISOString()], "the re-arm spends a tick")
      assert.equal((await f.check(session.id))!.dueAt, at.toISOString(), "and schedules a check at once")
    }

    const [dead] = await deliverDueWakes(f.server, session.id, at)
    await endTurn(f.server, dead.id)
    at = new Date(at.getTime() + GRACE)
    await sweep(at)
    const stalled = (await f.page(session.id))!
    assert.deepEqual([stalled.state, stalled.ticks], ["paused", 5])
    assert.equal(stalled.note, "Paused by Moyai: 4 checks in a row ended without goal_update, so no progress could be recorded. Send !goal resume to try again, or !goal cancel.\n\nworking")
    assert.equal(await f.check(session.id), undefined)

    // The owner's resume clears the notice and starts the count again.
    let resumed!: SessionGoal
    const [retry] = await deliverDueWakes(f.server, session.id, new Date(Date.now() + 5000), async () => {
      resumed = (await f.control(session.id, "resume")).json().goal
    })
    assert.deepEqual([resumed.state, resumed.note, resumed.ticks], ["active", "working", 5])
    assert.ok(retry, "the resumed goal's check is delivered")
    await endTurn(f.server, retry.id)
    await sweep(new Date(at.getTime() + GRACE))
    assert.deepEqual([(await f.page(session.id))!.state, (await f.page(session.id))!.ticks], ["active", 6], "one more miss re-arms instead of pausing")
  })

  it("a goal created by a turn without the owner's authority is parked when its first check comes due", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start({ unattended: true })
    await f.mcp.ok(run, "goal_create", GOAL)
    const reported = await f.mcp.ok(run, "goal_update", { status: "continue", note: "working" })
    assert.ok(!("authorized" in (await f.check(session.id))!), "its checks do not keep the owner's access")
    await endTurn(f.server, run)

    const queued = await deliverDueWakes(f.server, session.id, new Date(Date.parse(reported.nextCheckAt) + 1000))
    assert.deepEqual(queued, [], "no turn is started that could not report")
    const parked = (await f.page(session.id))!
    assert.deepEqual([parked.state, parked.ticks], ["paused", 2])
    assert.equal(parked.note, "Paused by Moyai: scheduled checks in this session run without the goal tools, so they cannot report progress or close the goal. Message the session to keep working it.\n\nworking")
    assert.equal(await f.check(session.id), undefined)
  })
})

describe("session goals: the session they belong to", () => {
  it("a live goal guards its session against deletion, and a forced delete takes the goal and its check with it", async t => {
    const f = await fixture(t)
    const { session, run } = await f.start()
    await f.mcp.ok(run, "goal_create", GOAL)
    await f.mcp.ok(run, "goal_update", { status: "continue", note: "working" })
    const remove = (query = "") => f.server.app.inject({ method: "DELETE", url: `/api/sessions/${session.id}${query}` })

    for (const [op, state] of [[undefined, "active"], ["pause", "paused"]] as const) {
      if (op) await f.control(session.id, op)
      const guarded = await remove()
      assert.deepEqual([guarded.statusCode, guarded.json()], [409, { error: `This session has a ${state} goal. Cancel it first, or delete with ?force=true.` }])
    }
    assert.equal((await f.page(session.id))!.state, "paused", "the guarded session and its goal survive")

    // Back at work, the goal has a pending check again for the delete to take with it.
    await f.control(session.id, "resume")
    assert.ok(await f.check(session.id), "a check is pending before the delete")
    const forced = await remove("?force=true")
    assert.deepEqual([forced.statusCode, forced.json()], [200, { ok: true }])
    assert.equal((await f.server.app.inject({ method: "GET", url: `/api/sessions/${session.id}` })).statusCode, 404)
    assert.equal(await f.check(session.id), undefined, "the deleted session's check is gone")
    assert.equal(await f.listed(session.id), undefined)
  })

  it("one owner's goals never show on, or answer from, another session", async t => {
    const f = await fixture(t)
    const mine = await f.start()
    const other = await f.start()
    await f.mcp.ok(mine.run, "goal_create", GOAL)
    assert.deepEqual(await f.mcp.ok(other.run, "goal_status"), { goal: null })
    assert.equal(await f.page(other.session.id), null)
    assert.deepEqual(await f.mcp.refused(other.run, "goal_update", { status: "continue", note: "not mine" }),
      { error: "This session has no goal. Create one first with goal_create." })
    assert.deepEqual((await f.control(other.session.id, "cancel")).json(), { error: "This session has no goal." })
    await f.mcp.ok(other.run, "goal_create", { objective: "A different goal", criteria: ["done"] })
    assert.equal((await f.page(mine.session.id))!.objective, GOAL.objective)
    assert.equal((await f.listed(other.session.id))!.objective, "A different goal")
  })
})
