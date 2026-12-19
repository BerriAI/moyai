import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore, type Store } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { WarmEndpointPoolProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { GoalManager, goalWakeId } from "./goals.js"

function fixture(store: Store) {
  const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local" })
  return new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
    createCheckpointStorage(config), new LiteLLMGateway(config))
}

async function setup(store: Store) {
  const sessions = fixture(store)
  const session = await sessions.createSession({ userId: randomUUID() })
  const run = await store.createRun({
    id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "running",
    prompt: "/goal get the build green", harnessId: session.harnessId, modelId: session.modelId,
    sandboxId: null, writerEpoch: 1, traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  return { session, run }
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
  const stored = await store.sessionGoal(session.id)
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
  const { session, run } = await setup(store)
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
  const done = await goals.update(session, run, { status: "done", note: "CI run 42 green, no P0 open" })
  assert.equal(done.state, "done")
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
  assert.equal((await store.sessionGoal(session.id))?.note, "CI run 42 green, no P0 open")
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
  assert.equal((await store.sessionGoal(session.id))?.state, "expired")
  const final = await goals.update(session, run, { status: "continue", note: "final state: CI green, PR unmerged" })
  assert.match(final.reminder ?? "", /expired/)
  assert.equal((await store.sessionGoal(session.id))?.note, "final state: CI green, PR unmerged")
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
  assert.equal((await store.sessionGoal(session.id))?.note, "need approval")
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
  assert.equal((await store.sessionGoal(session.id))?.state, "expired")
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
  assert.equal((await store.sessionGoal(session.id))?.state, "active", "months later it still works the goal")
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
  assert.equal(await store.sessionGoal(session.id), null)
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
  const done = await goals.update(session, run, { status: "done", note: "verified anyway" })
  assert.equal(done.state, "done")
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
  const stored = await store.sessionGoal(session.id)
  assert.equal(stored?.state, "expired")
  const [wake] = await store.sessionWakes({ sessionId: session.id })
  assert.match(wake.prompt, /ran out of budget/)
  assert.equal(wake.dueAt, clock.now().toISOString())
  await goals.sweep()
  assert.equal((await store.sessionWakes({ sessionId: session.id })).length, 1, "the wrap-up wake is delivered once")
})
