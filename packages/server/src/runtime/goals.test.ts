import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore, type Store } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { WarmEndpointPoolProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { GoalManager, MAX_MISSED_UPDATES, goalWakeId, timeBoxReminder, UNREPORTABLE_NOTE } from "./goals.js"
import { goalStore } from "../plugins/goals/store.js"

function fixture(store: Store) {
  const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local" })
  return new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
    createCheckpointStorage(config), new LiteLLMGateway(config))
}

/** `owner` makes the creating turn the owner's own web turn, so the goal's checks keep their access. */
async function setup(store: Store, options: { owner?: boolean } = {}) {
  const sessions = fixture(store)
  const session = await sessions.createSession({ userId: randomUUID() })
  const run = await store.createRun({
    id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "running",
    prompt: "/goal get the build green", harnessId: session.harnessId, modelId: session.modelId,
    ...(options.owner && { initiatorUserId: session.userId, initiatorSource: "web" as const }),
    sandboxId: null, writerEpoch: 1, traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  if (options.owner) await store.appendEvent(session.id, run.id, "user_message", { text: "/goal get the build green" })
  return { session, run }
}

async function deliverVerification(store: Store, sessionId: string, now: Date) {
  const sessions = fixture(store)
  // Exercise the real queue transaction without starting a sandbox.
  Object.assign(sessions, { dispatchTaskFollowup() {} })
  await sessions.wakes.tick(now)
  const verifier = (await store.listRuns(sessionId)).find(run => run.status === "queued")
  assert.ok(verifier)
  assert.match(verifier.prompt, /Independent verification/)
  return verifier
}

function clockFrom(start: string) {
  let now = new Date(start)
  return {
    now: () => now,
    advance(ms: number) { now = new Date(now.getTime() + ms) },
  }
}

const params = { objective: "Get the build green", criteria: ["CI on main passes", "no open P0 issue"] }

it("creates one goal per session, bound to the creating turn's Slack thread", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  await store.appendEvent(session.id, run.id, "user_message", {
    text: "/goal get the build green",
    source: { kind: "slack", linkId: "L1", senderId: "U1", channel: "C1", threadTs: "1.2", delivery: "thread", botUserId: "B1", ts: "1.3" },
  })
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  const created = await goals.create(session, run, params)
  assert.equal(created.state, "active")
  assert.equal(created.ticks, 1)
  const stored = await goalStore(store).sessionGoal(session.id)
  assert.deepEqual(stored?.slack, { linkId: "L1", senderId: "U1" })
  assert.equal(stored?.originRunId, run.id)
  await assert.rejects(goals.create(session, run, params), /already has a active goal/)
  await assert.rejects(goals.create(session, run, { objective: " ", criteria: [" "] }))
  // Callers see only the summary: internal identity never crosses the tool surface.
  const status = await goals.status(session.id)
  assert.ok(status)
  for (const key of ["slack", "userId", "teamId", "originRunId"]) assert.ok(!(key in status), `${key} must stay server-side`)
  assert.ok(!("slack" in created) && !("userId" in created) && !("originRunId" in created))
})

it("reports goal changes so live session-list watchers refresh", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const changes: string[] = []
  const goals = new GoalManager(store, { ...clockFrom("2026-01-01T00:00:00Z"), onChange: userId => changes.push(userId) })
  await goals.create(session, run, params)
  await goals.update(session, run, { status: "continue", note: "working" })
  await goals.pause(session)
  await goals.cancel(session)
  assert.deepEqual(changes, [session.userId, session.userId, session.userId, session.userId])
  changes.length = 0
  await goals.pause(session) // already cancelled: refused with a message, nothing changed
  assert.deepEqual(changes, [])
})

it("schedules the next check on continue and stops scheduling on done", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store, { owner: true })
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, params)
  const updated = await goals.update(session, run, { status: "continue", note: "tests fixed, CI pending", nextCheckSeconds: 300 })
  assert.equal(updated.ticks, 2)
  const [wake] = await store.sessionWakes({ sessionId: session.id })
  assert.equal(wake.id, goalWakeId(session.id))
  assert.equal(wake.goalId, session.id)
  assert.equal(wake.dueAt, "2026-01-01T00:05:00.000Z")
  assert.match(wake.prompt, /Objective: Get the build green/)
  // Completion is evidence-gated: done is refused until every criterion passed with evidence.
  await assert.rejects(goals.update(session, run, { status: "done", note: "CI run 42 green, no P0 open" }), /not done/)
  await assert.rejects(goals.update(session, run, {
    status: "done", note: "CI run 42 green, no P0 open",
    criteria: [{ index: 1, status: "passed" }, { index: 2, status: "passed", evidence: "issue search empty" }],
  }), /without evidence/)
  // A complete claim is still not final: an independent verification turn re-checks it.
  const claimed = await goals.update(session, run, {
    status: "done", note: "CI run 42 green, no P0 open",
    criteria: [{ index: 1, status: "passed", evidence: "CI run 42 green" }, { index: 2, status: "passed", evidence: "issue search empty" }],
  })
  assert.equal(claimed.state, "verifying")
  const [verification] = await store.sessionWakes({ sessionId: session.id })
  assert.equal(verification.dueAt, clock.now().toISOString())
  assert.match(verification.prompt, /Independent verification/)
  assert.match(verification.prompt, /falsify/)
  const confirm = { status: "done" as const, note: "re-verified from scratch" }
  await assert.rejects(goals.update(session, run, confirm), /scheduled verification turn/)
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  const other = await store.createRun({ ...run, id: randomUUID(), operationKey: randomUUID() })
  await assert.rejects(goals.update(session, other, confirm), /scheduled verification turn/)
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [verification])
  await store.updateRun(other.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  const verifier = await deliverVerification(store, session.id, clock.now())
  await assert.rejects(goals.update(session, other, confirm), /scheduled verification turn/)
  await assert.rejects(goals.update(session, verifier, confirm), /not done/)
  const fresh = [
    { index: 1, status: "passed" as const, evidence: "CI run 43 green" },
    { index: 2, status: "passed" as const, evidence: "rechecked the issue tracker" },
  ]
  await assert.rejects(goals.update(session, verifier, { ...confirm, criteria: fresh.slice(0, 1) }), /not done/)
  await assert.rejects(goals.update(session, verifier, {
    ...confirm, criteria: [fresh[0], { index: 2, status: "passed" }],
  }), /without evidence/)
  const done = await goals.update(session, verifier, { ...confirm, criteria: fresh })
  assert.equal(done.state, "done")
  assert.deepEqual(done.criteria.map(criterion => criterion.status), ["passed", "passed"])
  assert.equal(done.criteria[0].evidence, "CI run 43 green")
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
  assert.equal((await goalStore(store).sessionGoal(session.id))?.note, "re-verified from scratch")
  await assert.rejects(goals.update(session, run, { status: "continue", note: "more" }), /already done/)
})

it("parks a blocked goal with a daily recheck and resumes on owner command", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, params)
  const blocked = await goals.update(session, run, { status: "blocked", note: "need repo admin approval" })
  assert.equal(blocked.state, "blocked")
  const [recheck] = await store.sessionWakes({ sessionId: session.id })
  assert.equal(recheck.dueAt, "2026-01-02T00:00:00.000Z")
  assert.match(recheck.prompt, /blocked/)
  const resumed = await goals.resume(session)
  assert.equal(typeof resumed === "object" && resumed?.state, "active")
  const [wake] = await store.sessionWakes({ sessionId: session.id })
  assert.equal(wake.dueAt, clock.now().toISOString())
})

it("waits longer between rechecks each time a blocked goal's own check finds the same blocker", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, params)
  const day = 24 * 60 * 60_000
  const first = await goals.update(session, run, { status: "blocked", note: "need repo admin approval" })
  assert.match(first.reminder ?? "", /Tell the owner exactly what you need/)
  const recheckRun = () => ({ ...run, id: randomUUID(), operationKey: `session-wake:${goalWakeId(session.id)}:${clock.now().toISOString()}` })
  for (const expected of [2, 4, 7, 7]) {
    const [due] = await store.sessionWakes({ sessionId: session.id })
    clock.advance(Date.parse(due.dueAt!) - clock.now().getTime())
    const thisRecheck = recheckRun()
    const again = await goals.update(session, thisRecheck, { status: "blocked", note: "need repo admin approval" })
    assert.match(again.reminder ?? "", new RegExp(`no visible text[\\s\\S]*re-checks in ${expected} days`))
    const [recheck] = await store.sessionWakes({ sessionId: session.id })
    assert.equal(Date.parse(recheck.dueAt!) - clock.now().getTime(), expected * day)
    // A second report from the same recheck neither doubles the wait again nor spends a tick.
    const ticks = (await goalStore(store).sessionGoal(session.id))?.ticks
    const retried = await goals.update(session, thisRecheck, { status: "blocked", note: "need repo admin approval (retry)" })
    assert.match(retried.reminder ?? "", new RegExp(`re-checks in ${expected} days`))
    assert.equal(Date.parse((await store.sessionWakes({ sessionId: session.id }))[0].dueAt!) - clock.now().getTime(), expected * day)
    assert.equal((await goalStore(store).sessionGoal(session.id))?.ticks, ticks)
  }
  // The owner writing into a running recheck makes it a turn that answers them: a day again, and free to reply.
  const answered = recheckRun()
  await store.appendEvent(session.id, answered.id, "user_message", { text: "what do you still need?", steered: true })
  const replied = await goals.update(session, answered, { status: "blocked", note: "need repo admin approval" })
  assert.match(replied.reminder ?? "", /Tell the owner exactly what you need/)
  assert.equal(Date.parse((await store.sessionWakes({ sessionId: session.id }))[0].dueAt!) - clock.now().getTime(), day)
  assert.equal((await goalStore(store).sessionGoal(session.id))?.blockedRechecks, undefined)
  await goals.update(session, recheckRun(), { status: "blocked", note: "need repo admin approval" })
  assert.equal((await goalStore(store).sessionGoal(session.id))?.blockedRechecks, 1)
  // The owner replying in the session and the blocker being restated starts over at a day.
  const restated = await goals.update(session, run, { status: "blocked", note: "now need a second approval" })
  assert.match(restated.reminder ?? "", /Tell the owner exactly what you need/)
  const [recheck] = await store.sessionWakes({ sessionId: session.id })
  assert.equal(Date.parse(recheck.dueAt!) - clock.now().getTime(), day)
  assert.equal((await goalStore(store).sessionGoal(session.id))?.blockedRechecks, undefined)
  assert.equal((await goalStore(store).sessionGoal(session.id))?.blockedRecheckRunId, undefined)
})

it("re-arms a tick whose turn died without reporting, once the grace period passes", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, params)
  await goals.update(session, run, { status: "continue", note: "step one", nextCheckSeconds: 60 })
  // The wake fires (one-shot wakes are removed on delivery) and the turn dies mid-way.
  await store.removeWake(session.id, goalWakeId(session.id))
  await goals.sweep()
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [], "a running turn is never doubled")
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  clock.advance(5 * 60_000)
  await goals.sweep()
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [], "inside the grace period nothing re-arms")
  clock.advance(6 * 60_000)
  await goals.sweep()
  const [wake] = await store.sessionWakes({ sessionId: session.id })
  assert.equal(wake.dueAt, clock.now().toISOString())
  assert.equal(wake.goalId, session.id)
  // A re-armed turn that keeps dying costs one re-arm per grace period, not one per sweep.
  await store.removeWake(session.id, goalWakeId(session.id))
  clock.advance(60_000)
  await goals.sweep()
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [], "the re-arm restarted the grace clock")
  clock.advance(10 * 60_000)
  await goals.sweep()
  assert.equal((await store.sessionWakes({ sessionId: session.id })).length, 1)
})

it("pauses a goal whose checks keep ending without goal_update, and a resume starts the count over", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, params)
  await goals.update(session, run, { status: "continue", note: "waiting on review", nextCheckSeconds: 60 })
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  // Each delivered check ends without goal_update, the way a turn without the tool does.
  async function missedCheck() {
    await store.removeWake(session.id, goalWakeId(session.id))
    clock.advance(11 * 60_000)
    await goals.sweep()
  }
  for (let rearm = 1; rearm <= MAX_MISSED_UPDATES; rearm++) {
    await missedCheck()
    assert.equal((await store.sessionWakes({ sessionId: session.id })).length, 1, `re-arm ${rearm} still wakes the session`)
    assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "active")
  }
  await missedCheck()
  const stalled = await goalStore(store).sessionGoal(session.id)
  assert.equal(stalled?.state, "paused")
  assert.match(stalled?.note ?? "", /^Paused by Moyai: 4 checks in a row ended without goal_update/)
  assert.match(stalled?.note ?? "", /waiting on review$/, "the last reported note is kept")
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [], "a stalled goal stops waking the session")
  clock.advance(24 * 60 * 60_000)
  await goals.sweep()
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [], "and stays quiet until the owner acts")

  // The owner's resume gives the goal a full new allowance and drops the notice from the next check's prompt.
  const resumed = await goals.resume(session)
  assert.equal(typeof resumed === "object" && resumed?.state, "active")
  assert.equal((await goalStore(store).sessionGoal(session.id))?.missedUpdates, undefined)
  assert.equal((await goalStore(store).sessionGoal(session.id))?.note, "waiting on review")
  assert.doesNotMatch((await store.sessionWakes({ sessionId: session.id }))[0].prompt, /Paused by Moyai/)
  await missedCheck()
  assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "active")

  // A check that does report clears the count, so only consecutive misses pause a goal.
  await goals.update(session, run, { status: "continue", note: "reported", nextCheckSeconds: 60 })
  assert.equal((await goalStore(store).sessionGoal(session.id))?.missedUpdates, undefined)
  for (let rearm = 1; rearm <= MAX_MISSED_UPDATES; rearm++) await missedCheck()
  assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "active")

  // A second stall carries one notice, not two.
  await missedCheck()
  assert.equal((await goalStore(store).sessionGoal(session.id))?.note.match(/Paused by Moyai/g)?.length, 1)
  await goals.resume(session)
  await goalStore(store).saveGoal({ ...(await goalStore(store).sessionGoal(session.id))!, missedUpdates: MAX_MISSED_UPDATES, note: (await goalStore(store).sessionGoal(session.id))!.note })
  await missedCheck()
  const again = await goalStore(store).sessionGoal(session.id)
  assert.equal(again?.state, "paused")
  assert.equal(again?.note.match(/Paused by Moyai/g)?.length, 1)
  assert.match(again?.note ?? "", /reported$/)
})

it("an exhausted tick budget still gets its wrap-up turn when the stall limit is reached on the same check", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, { ...params, maxTicks: 100 })
  await goals.update(session, run, { status: "continue", note: "working", nextCheckSeconds: 60 })
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  for (let rearm = 1; rearm <= MAX_MISSED_UPDATES; rearm++) {
    await store.removeWake(session.id, goalWakeId(session.id))
    clock.advance(11 * 60_000)
    await goals.sweep()
  }
  // The next miss would trip the stall limit, and it is also the one that spends the last tick.
  const live = (await goalStore(store).sessionGoal(session.id))!
  assert.equal(live.missedUpdates, MAX_MISSED_UPDATES)
  await goalStore(store).saveGoal({ ...live, maxTicks: live.ticks })
  await store.removeWake(session.id, goalWakeId(session.id))
  clock.advance(11 * 60_000)
  await goals.sweep()
  assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "expired")
  const [wrapUp] = await store.sessionWakes({ sessionId: session.id })
  assert.match(wrapUp.prompt, /ran out of budget/)
})

it("pauses a blocked goal whose daily rechecks keep ending without goal_update", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, params)
  await goals.update(session, run, { status: "blocked", note: "need repo admin approval" })
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  async function missedRecheck() {
    await store.removeWake(session.id, goalWakeId(session.id))
    clock.advance(60_000)
    await goals.sweep()
  }
  for (let rearm = 1; rearm <= MAX_MISSED_UPDATES; rearm++) {
    await missedRecheck()
    const [recheck] = await store.sessionWakes({ sessionId: session.id })
    assert.equal(Date.parse(recheck.dueAt!) - clock.now().getTime(), 24 * 60 * 60_000, `recheck ${rearm} keeps the daily schedule`)
    assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "blocked")
  }
  await missedRecheck()
  const stalled = await goalStore(store).sessionGoal(session.id)
  assert.equal(stalled?.state, "paused")
  assert.match(stalled?.note ?? "", /^Paused by Moyai[\s\S]*need repo admin approval$/)
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])

  // A recheck that does report blocked again starts the count over.
  await goals.resume(session)
  await missedRecheck()
  await goals.update(session, run, { status: "blocked", note: "still waiting" })
  assert.equal((await goalStore(store).sessionGoal(session.id))?.missedUpdates, undefined)
  assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "blocked")
})

it("pause removes the pending check; cancel closes the goal for good", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, params)
  await goals.update(session, run, { status: "continue", note: "working" })
  const paused = await goals.pause(session)
  assert.equal(typeof paused === "object" && paused?.state, "paused")
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
  // A paused goal accepts a late report but never schedules.
  const report = await goals.update(session, run, { status: "continue", note: "late report" })
  assert.equal(report.state, "paused")
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
  clock.advance(60 * 60_000)
  await goals.sweep()
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [], "the watchdog leaves paused goals alone")
  const cancelled = await goals.cancel(session)
  assert.equal(typeof cancelled === "object" && cancelled?.state, "cancelled")
  assert.equal(typeof await goals.pause(session), "string")
  assert.equal(await goals.cancel(await fixtureSession(store)), null)
})

async function fixtureSession(store: Store) {
  return fixture(store).createSession({ userId: randomUUID() })
}

it("a pause always wins over the budget: a late continue report spends no ticks and cannot expire a paused goal", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const goals = new GoalManager(store, clockFrom("2026-01-01T00:00:00Z"))
  await goals.create(session, run, { ...params, maxTicks: 2 })
  await goals.update(session, run, { status: "continue", note: "tick two" })
  await goals.pause(session)
  const report = await goals.update(session, run, { status: "continue", note: "late report at the budget edge" })
  assert.equal(report.state, "paused")
  assert.equal(report.ticks, 2, "no tick is spent while paused")
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
  const resumed = await goals.resume(session)
  assert.equal(typeof resumed === "object" && resumed?.state, "active", "the pause never became a permanent expiry")
})

it("an expired goal still records the wrap-up note for status surfaces", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, { ...params, maxTicks: 2 })
  await goals.update(session, run, { status: "continue", note: "tick two" })
  await goals.update(session, run, { status: "continue", note: "tick three" })
  assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "expired")
  const final = await goals.update(session, run, { status: "continue", note: "final state: CI green, PR unmerged" })
  assert.match(final.reminder ?? "", /expired/)
  assert.equal((await goalStore(store).sessionGoal(session.id))?.note, "final state: CI green, PR unmerged")
})

it("a pause always wins: a late blocked report never re-arms a paused goal", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const goals = new GoalManager(store, clockFrom("2026-01-01T00:00:00Z"))
  await goals.create(session, run, params)
  await goals.pause(session)
  const report = await goals.update(session, run, { status: "blocked", note: "need approval" })
  assert.equal(report.state, "paused")
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
  assert.equal((await goalStore(store).sessionGoal(session.id))?.note, "need approval")
})

it("a blocked goal the owner never unblocks ages out instead of pinging forever", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, { ...params, maxHours: 24 })
  await goals.update(session, run, { status: "blocked", note: "need approval" })
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  clock.advance(2 * 24 * 60 * 60_000)
  await goals.sweep()
  assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "expired")
  const [wake] = await store.sessionWakes({ sessionId: session.id })
  assert.match(wake.prompt, /ran out of budget/)
})

it("an unbudgeted goal never expires: it keeps working until met or stopped", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  const created = await goals.create(session, run, params)
  assert.equal(created.maxTicks, null)
  assert.equal(created.expiresAt, null)
  for (let tick = 0; tick < 500; tick++) {
    const updated = await goals.update(session, run, { status: "continue", note: `tick ${tick}` })
    assert.equal(updated.state, "active")
  }
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  clock.advance(90 * 24 * 60 * 60_000)
  await goals.sweep()
  assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "active", "months later it still works the goal")
})

it("refuses goal changes from a participant-steered Slack turn", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  await store.appendEvent(session.id, run.id, "user_message", {
    text: "/goal take over",
    source: { kind: "slack", linkId: "L1", senderId: "U2", ownerId: "U1", channel: "C1", threadTs: "1.2", delivery: "thread", botUserId: "B1", ts: "1.3" },
  })
  const goals = new GoalManager(store, clockFrom("2026-01-01T00:00:00Z"))
  await assert.rejects(goals.create(session, run, params), /originating account/)
  assert.equal(await goalStore(store).sessionGoal(session.id), null)
})

it("a new goal replaces a closed predecessor's stale wrap-up wake", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, { ...params, maxHours: 24 })
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  clock.advance(2 * 24 * 60 * 60_000)
  await goals.sweep()
  assert.match((await store.sessionWakes({ sessionId: session.id }))[0].prompt, /ran out of budget/)
  const replaced = await goals.create(session, run, { objective: "Ship the docs", criteria: ["docs page deployed"] })
  assert.equal(replaced.state, "active")
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [], "the predecessor's wrap-up wake is gone")
})

it("expires a goal past its tick budget mid-update and tells the agent to wrap up", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, { ...params, maxTicks: 2 })
  await goals.update(session, run, { status: "continue", note: "tick two" })
  const expired = await goals.update(session, run, { status: "continue", note: "tick three" })
  assert.equal(expired.state, "expired")
  assert.match(expired.reminder ?? "", /Budget exhausted/)
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
  // A final done report is still honoured so a finished goal is never recorded as expired.
  const done = await goals.update(session, run, {
    status: "done", note: "verified anyway",
    criteria: [{ index: 1, status: "passed", evidence: "CI run 7 green" }, { index: 2, status: "passed", evidence: "no P0 in tracker" }],
  })
  assert.equal(done.state, "done")
})

it("tracks per-criterion verification across turns and validates criterion indexes", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const goals = new GoalManager(store, clockFrom("2026-01-01T00:00:00Z"))
  const created = await goals.create(session, run, params)
  assert.deepEqual(created.criteria, [
    { text: "CI on main passes", status: "pending" },
    { text: "no open P0 issue", status: "pending" },
  ])
  const partial = await goals.update(session, run, {
    status: "continue", note: "CI fixed", criteria: [{ index: 1, status: "passed", evidence: "CI run 42 green" }],
  })
  assert.deepEqual(partial.criteria[0], { text: "CI on main passes", status: "passed", evidence: "CI run 42 green" })
  assert.equal(partial.criteria[1].status, "pending")
  // The record persists: the next turn sees the verified criterion in the tick prompt.
  const [wake] = await store.sessionWakes({ sessionId: session.id })
  assert.match(wake.prompt, /\[✓\] CI on main passes — evidence: CI run 42 green/)
  // A regression flips it back without erasing why it once passed.
  const failed = await goals.update(session, run, {
    status: "continue", note: "CI broke again", criteria: [{ index: 1, status: "failed" }],
  })
  assert.equal(failed.criteria[0].status, "failed")
  await assert.rejects(goals.update(session, run, {
    status: "continue", note: "typo", criteria: [{ index: 3, status: "passed", evidence: "x" }],
  }), /no criterion 3/)
  await assert.rejects(goals.update(session, run, {
    status: "continue", note: "typo", criteria: [{ index: 0, status: "passed", evidence: "x" }],
  }), /no criterion 0/)
})

it("verification can reject a done claim, and a pause defers verification to the owner", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store, { owner: true })
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, params)
  const evidence = [
    { index: 1, status: "passed" as const, evidence: "CI run 42 green" },
    { index: 2, status: "passed" as const, evidence: "issue search empty" },
  ]
  const claimed = await goals.update(session, run, { status: "done", note: "all verified", criteria: evidence })
  assert.equal(claimed.state, "verifying")
  // The verification turn disagrees: the goal goes back to work with the failure recorded.
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  const verifier = await deliverVerification(store, session.id, clock.now())
  const rejected = await goals.update(session, verifier, {
    status: "continue", note: "CI run 42 was on a stale commit", criteria: [{ index: 1, status: "failed" }],
  })
  assert.equal(rejected.state, "active")
  assert.equal(rejected.criteria[0].status, "failed")
  const [wake] = await store.sessionWakes({ sessionId: session.id })
  assert.match(wake.prompt, /Persistent goal check/)
  // A crashed verification turn is re-armed by the watchdog with the verification prompt.
  await store.updateRun(verifier.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  clock.advance(15 * 60_000)
  await goals.update(session, run, { status: "done", note: "fixed and verified", criteria: evidence })
  const crashed = await deliverVerification(store, session.id, clock.now())
  await store.updateRun(crashed.id, { finishedAt: clock.now().toISOString(), status: "failed" })
  clock.advance(31 * 60_000)
  await goals.sweep()
  const [rearmed] = await store.sessionWakes({ sessionId: session.id })
  assert.match(rearmed.prompt, /Independent verification/)
  await assert.rejects(goals.update(session, crashed, { status: "done", note: "late retry" }), /scheduled verification turn/)
  // A pause always wins: a done claim while paused records the evidence but never schedules.
  await goals.pause(session)
  const deferred = await goals.update(session, run, { status: "done", note: "claimed while paused", criteria: evidence })
  assert.equal(deferred.state, "paused")
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
})

it("a pending check cannot hide a new blocker or bypass the tick budget", async () => {
  for (const maxTicks of [2, 3]) {
    const store = new MemoryStore()
    const { session, run } = await setup(store)
    const clock = clockFrom("2026-01-01T00:00:00Z")
    const goals = new GoalManager(store, clock)
    await goals.create(session, run, { ...params, maxTicks })
    await goals.update(session, run, { status: "continue", note: "working" })
    await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
    const followup = await store.createRun({ ...run, id: randomUUID(), operationKey: randomUUID() })
    const result = await goals.update(session, followup, { status: "blocked", note: "need approval" })
    assert.equal(result.state, maxTicks === 2 ? "expired" : "blocked")
    const pending = await store.sessionWakes({ sessionId: session.id })
    assert.deepEqual(pending.map(wake => wake.dueAt), maxTicks === 2 ? [] : ["2026-01-02T00:00:00.000Z"])
  }
})

it("a resume always wins: a stale blocked report never re-parks a resumed goal", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, params)
  await goals.update(session, run, { status: "blocked", note: "need approval" })
  const resumed = await goals.resume(session)
  assert.equal(typeof resumed === "object" && resumed?.state, "active")
  const [immediate] = await store.sessionWakes({ sessionId: session.id })
  assert.equal(immediate.dueAt, clock.now().toISOString())
  // The old turn's blocked report lands after the resume: recorded, but never parks the goal.
  const stale = await goals.update(session, run, { status: "blocked", note: "still waiting (stale)" })
  assert.equal(stale.state, "active")
  const [kept] = await store.sessionWakes({ sessionId: session.id })
  assert.equal(kept.dueAt, immediate.dueAt, "the owner's immediate check stands")
  assert.equal((await goalStore(store).sessionGoal(session.id))?.note, "still waiting (stale)")
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  const later = await store.createRun({ ...run, id: randomUUID(), operationKey: randomUUID() })
  const blocked = await goals.update(session, later, { status: "blocked", note: "new blocker" })
  assert.equal(blocked.state, "blocked")
})

it("expires an aged-out goal from the sweep with one wrap-up turn", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, { ...params, maxHours: 24 })
  await goals.update(session, run, { status: "continue", note: "working" })
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  clock.advance(2 * 24 * 60 * 60_000)
  await goals.sweep()
  const stored = await goalStore(store).sessionGoal(session.id)
  assert.equal(stored?.state, "expired")
  const [wake] = await store.sessionWakes({ sessionId: session.id })
  assert.match(wake.prompt, /ran out of budget/)
  assert.equal(wake.dueAt, clock.now().toISOString())
  await goals.sweep()
  assert.equal((await store.sessionWakes({ sessionId: session.id })).length, 1, "the wrap-up wake is delivered once")
})

it("propagates owner authority to scheduled goal wakes, and denies it to background turns", async () => {
  const store = new MemoryStore()
  const sessions = fixture(store)
  const owner = await sessions.createSession({ userId: randomUUID() })
  const ownerRun = await store.createRun({
    id: randomUUID(), sessionId: owner.id, operationKey: randomUUID(), status: "running",
    prompt: "/goal get the build green", harnessId: owner.harnessId, modelId: owner.modelId,
    initiatorUserId: owner.userId, initiatorSource: "web",
    sandboxId: null, writerEpoch: 1, traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  await store.appendEvent(owner.id, ownerRun.id, "user_message", { text: "/goal get the build green" })
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  const created = await goals.create(owner, ownerRun, { ...params, maxHours: 1 })
  assert.ok(!("authorized" in created), "authorized stays server-side")
  await goals.update(owner, ownerRun, { status: "continue", note: "working" })
  const [ownerWake] = await store.sessionWakes({ sessionId: owner.id })
  assert.equal(ownerWake.authorized, true, "owner-initiated goal wakes keep authority for orchestration tools")

  await store.updateRun(ownerRun.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  clock.advance(2 * 60 * 60_000)
  await goals.sweep()
  const [wrapUp] = await store.sessionWakes({ sessionId: owner.id })
  assert.equal(wrapUp.authorized, true, "wrap-up wakes keep authority so the final turn can call goal_update")

  const bg = await sessions.createSession({ userId: randomUUID() })
  const bgRun = await store.createRun({
    id: randomUUID(), sessionId: bg.id, operationKey: randomUUID(), status: "running",
    prompt: "/goal bg", harnessId: bg.harnessId, modelId: bg.modelId,
    initiatorUserId: bg.userId, initiatorSource: "web",
    sandboxId: null, writerEpoch: 1, traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  await store.appendEvent(bg.id, bgRun.id, "user_message", { text: "/goal bg", background: true })
  await goals.create(bg, bgRun, params)
  await goals.update(bg, bgRun, { status: "continue", note: "bg" })
  const [bgWake] = await store.sessionWakes({ sessionId: bg.id })
  assert.equal(bgWake.authorized, undefined, "background turns must not mint authorized goal wakes")
})

it("refuses goal writes when a teammate steers an owner-started Slack turn", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  await store.appendEvent(session.id, run.id, "user_message", {
    text: "/goal get the build green",
    source: { kind: "slack", linkId: "L1", senderId: "U1", channel: "C1", threadTs: "1.2", delivery: "thread", botUserId: "B1", ts: "1.3" },
  })
  const goals = new GoalManager(store, clockFrom("2026-01-01T00:00:00Z"))
  await goals.create(session, run, params)
  await store.updateGatewayGrant(`slack:turn:${run.id}:participant:U2`, async () => "encrypted")
  await assert.rejects(goals.update(session, run, { status: "continue", note: "hijacked" }), /originating account/)
})

it("enforces maxTicks on blocked reports and watchdog recovery re-arms", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, { ...params, maxTicks: 2 })
  const blocked = await goals.update(session, run, { status: "blocked", note: "need approval" })
  assert.equal(blocked.state, "blocked")
  assert.equal(blocked.ticks, 2)
  // Another blocked report past maxTicks expires instead of re-arming forever.
  const expired = await goals.update(session, run, { status: "blocked", note: "still waiting" })
  assert.equal(expired.state, "expired")
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])

  // Watchdog recovery also respects maxTicks when turns crash without calling goal_update.
  const crashed = await setup(store)
  await goals.create(crashed.session, crashed.run, { ...params, maxTicks: 2 })
  await store.updateRun(crashed.run.id, { finishedAt: clock.now().toISOString(), status: "failed" })
  clock.advance(35 * 60_000)
  await goals.sweep()
  assert.equal((await goalStore(store).sessionGoal(crashed.session.id))?.ticks, 2)
  assert.equal((await goalStore(store).sessionGoal(crashed.session.id))?.state, "active")
  // Second crash exceeds maxTicks: expires with a wrap-up wake instead of re-arming again.
  await store.removeWake(crashed.session.id, goalWakeId(crashed.session.id))
  clock.advance(35 * 60_000)
  await goals.sweep()
  assert.equal((await goalStore(store).sessionGoal(crashed.session.id))?.state, "expired")
  const [wrapUp] = await store.sessionWakes({ sessionId: crashed.session.id })
  assert.match(wrapUp.prompt, /ran out of budget/)
})

it("parks a goal instead of starting a check that has no goal tools", async () => {
  const store = new MemoryStore()
  const sessions = fixture(store)
  Object.assign(sessions, { dispatchTaskFollowup() {} })
  const changes: string[] = []
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, { ...clock, onChange: userId => changes.push(userId) })
  Object.assign(sessions, { goals })
  // A child session never keeps the owner's access on a wake, whoever started its turn.
  const parent = await sessions.createSession({ userId: randomUUID() })
  const child = await sessions.createSession({ userId: parent.userId, parentSessionId: parent.id })
  const run = await store.createRun({
    id: randomUUID(), sessionId: child.id, operationKey: randomUUID(), status: "running",
    prompt: "drive the PR to merge", harnessId: child.harnessId, modelId: child.modelId,
    initiatorUserId: child.userId, initiatorSource: "web",
    sandboxId: null, writerEpoch: 1, traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  await store.appendEvent(child.id, run.id, "user_message", { text: "drive the PR to merge" })
  await goals.create(child, run, params)
  await goals.update(child, run, { status: "continue", note: "PR opened", nextCheckSeconds: 300 })
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  changes.length = 0

  clock.advance(5 * 60_000)
  await sessions.wakes.tick(clock.now())
  assert.deepEqual((await store.listRuns(child.id)).filter(queued => queued.id !== run.id), [], "no turn starts for a check that cannot report")
  assert.deepEqual(await store.sessionWakes({ sessionId: child.id }), [])
  const parked = await goalStore(store).sessionGoal(child.id)
  assert.equal(parked?.state, "paused")
  assert.equal(parked?.note, `${UNREPORTABLE_NOTE}\n\nPR opened`)
  assert.deepEqual(changes, [child.userId])

  // The watchdog leaves it alone, and a resume parks it again without repeating the notice or spending a turn.
  clock.advance(60 * 60_000)
  await goals.sweep()
  assert.deepEqual(await store.sessionWakes({ sessionId: child.id }), [])
  await goals.resume(child)
  await sessions.wakes.tick(clock.now())
  const again = await goalStore(store).sessionGoal(child.id)
  assert.equal(again?.state, "paused")
  assert.equal(again?.note, `${UNREPORTABLE_NOTE}\n\nPR opened`)
  assert.deepEqual((await store.listRuns(child.id)).filter(queued => queued.id !== run.id), [])
})

it("still delivers the wrap-up of an expired goal whose checks had no goal tools", async () => {
  const store = new MemoryStore()
  const sessions = fixture(store)
  Object.assign(sessions, { dispatchTaskFollowup() {} })
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  Object.assign(sessions, { goals })
  const { session, run } = await setup(store)
  await goals.create(session, run, { ...params, maxHours: 1 })
  await goals.update(session, run, { status: "blocked", note: "need a reviewer" })
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  clock.advance(2 * 60 * 60_000)
  await goals.sweep()
  await sessions.wakes.tick(clock.now())
  assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "expired")
  const wrapUp = (await store.listRuns(session.id)).find(queued => queued.status === "queued")
  assert.match(wrapUp?.prompt ?? "", /ran out of budget/)
})

it("expires a goal past its time budget instead of parking it, and delivers the wrap-up in place of the check", async () => {
  const store = new MemoryStore()
  const sessions = fixture(store)
  Object.assign(sessions, { dispatchTaskFollowup() {} })
  const changes: string[] = []
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, { ...clock, onChange: userId => changes.push(userId) })
  Object.assign(sessions, { goals })
  const { session, run } = await setup(store)
  await goals.create(session, run, { ...params, maxHours: 1 })
  await goals.update(session, run, { status: "continue", note: "working", nextCheckSeconds: 3600 })
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  changes.length = 0
  // The check comes due at the budget, before any sweep has expired the goal.
  clock.advance(60 * 60_000)
  await sessions.wakes.tick(clock.now())
  assert.equal((await goalStore(store).sessionGoal(session.id))?.state, "expired")
  const queued = (await store.listRuns(session.id)).filter(other => other.id !== run.id)
  assert.equal(queued.length, 1)
  assert.match(queued[0].prompt, /ran out of budget/)
  assert.doesNotMatch(queued[0].prompt, /Persistent goal check/)
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
  assert.deepEqual(changes, [session.userId], "live session lists hear about the expiry")
})

it("a repeated report from a blocked recheck that spent the last tick does not expire the goal", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  await goals.create(session, run, { ...params, maxTicks: 3 })
  await goals.update(session, run, { status: "blocked", note: "need repo admin approval" })
  clock.advance(24 * 60 * 60_000)
  const recheck = { ...run, id: randomUUID(), operationKey: `session-wake:${goalWakeId(session.id)}:${clock.now().toISOString()}` }
  await goals.update(session, recheck, { status: "blocked", note: "need repo admin approval" })
  assert.equal((await goalStore(store).sessionGoal(session.id))?.ticks, 3)
  const retried = await goals.update(session, recheck, { status: "blocked", note: "need repo admin approval, corrected" })
  assert.equal(retried.state, "blocked")
  assert.equal((await store.sessionWakes({ sessionId: session.id })).length, 1)
  // The next recheck would spend a fourth tick, so that one does expire it.
  const next = { ...recheck, id: randomUUID() }
  assert.equal((await goals.update(session, next, { status: "blocked", note: "need repo admin approval" })).state, "expired")
})

it("a time-boxed goal tells each check how much of the requested time is left when it is delivered, so it is not closed minutes in", async () => {
  const store = new MemoryStore()
  const sessions = fixture(store)
  Object.assign(sessions, { dispatchTaskFollowup() {} })
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  Object.assign(sessions, { goals })
  const { session, run } = await setup(store, { owner: true })
  const created = await goals.create(session, run, { ...params, maxHours: 1, intervalSeconds: 900 })
  assert.match(created.reminder, /Time box: the owner asked for work until 2026-01-01T01:00:00.000Z, 1 hour from now/)
  await goals.update(session, run, { status: "continue", note: "first pass done" })
  const [wake] = await store.sessionWakes({ sessionId: session.id })
  assert.equal(wake.dueAt, "2026-01-01T00:15:00.000Z")
  assert.doesNotMatch(wake.prompt, /Time box/, "the saved check carries no count that could go stale")
  // The check came due 15 minutes in but the session stayed busy until minute 50.
  clock.advance(50 * 60_000)
  await store.updateRun(run.id, { finishedAt: clock.now().toISOString(), status: "completed" })
  await sessions.wakes.tick(clock.now())
  const check = (await store.listRuns(session.id)).find(queued => queued.status === "queued")
  assert.match(check?.prompt ?? "", /Persistent goal check/)
  assert.match(check?.prompt ?? "", /until 2026-01-01T01:00:00.000Z, 10 minutes from now\. Criteria passing early does not end a time box/)
})

it("leaves the time box line out of unbudgeted, verifying and already expired goals, and keeps it on a blocked one", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const clock = clockFrom("2026-01-01T00:00:00Z")
  const goals = new GoalManager(store, clock)
  const created = await goals.create(session, run, params)
  assert.doesNotMatch(created.reminder, /Time box/)
  assert.equal(await goals.timeBox(store, session.id), "")
  assert.equal(timeBoxReminder("2026-01-01T01:00:00.000Z", new Date("2026-01-01T01:00:00Z")), "")
  // Never rounded up: 90 minutes is not "2 hours".
  assert.match(timeBoxReminder("2026-01-01T01:30:00.000Z", new Date("2026-01-01T00:00:00Z")), /, 1 hour 30 minutes from now/)
  assert.match(timeBoxReminder("2026-01-01T03:00:00.000Z", new Date("2026-01-01T00:00:30Z")), /, 2 hours 59 minutes from now/)

  // A blocked check continues the work once the blocker clears, so it needs the line too.
  const boxed = await setup(store)
  await goals.create(boxed.session, boxed.run, { ...params, maxHours: 48 })
  await goals.update(boxed.session, boxed.run, { status: "blocked", note: "need a reviewer" })
  clock.advance(24 * 60 * 60_000)
  assert.match(await goals.timeBox(store, boxed.session.id), /, 24 hours from now/)
  clock.advance(24 * 60 * 60_000)
  assert.equal(await goals.timeBox(store, boxed.session.id), "")

  const checked = await setup(store)
  await goals.create(checked.session, checked.run, { ...params, maxHours: 2 })
  await goals.update(checked.session, checked.run, {
    status: "done", note: "all green",
    criteria: params.criteria.map((_, index) => ({ index: index + 1, status: "passed" as const, evidence: "CI run" })),
  })
  assert.equal((await goalStore(store).sessionGoal(checked.session.id))?.state, "verifying")
  assert.equal(await goals.timeBox(store, checked.session.id), "")
})
