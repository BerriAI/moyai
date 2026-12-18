import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { describe, it } from "node:test"
import { MemoryStore } from "../db/store.js"
import {
  GoalError,
  GoalService,
  applyGoalAction,
  applyGoalCompletion,
  applyGoalUpdate,
  buildGoal,
  evaluateGoalAfterTurn,
  formatGoalStatus,
  unblockGoalForUserTurn,
} from "./goals.js"
import { SessionWakes } from "./session-wakes.js"

function makeSession(store: MemoryStore, userId = "user-1") {
  const now = new Date().toISOString()
  return store.createSession({
    id: `sess-${randomUUID()}`,
    title: "Goal test session",
    userId,
    teamId: null,
    folderId: null,
    parentSessionId: null,
    linkedFromSessionId: null,
    botId: null,
    harnessId: "claude-code",
    blueprintId: "portable-default",
    modelId: "anthropic/claude-sonnet-4-5",
    runtimeProfile: "portable",
    status: "idle",
    nativeSessionId: null,
    sandboxId: null,
    sandboxEndpoint: null,
    writerEpoch: 1,
    latestCheckpointKey: null,
    latestEventSeq: 0,
    lastActiveAt: now,
    createdAt: now,
    updatedAt: now,
  })
}

function makeRun(store: MemoryStore, sessionId: string) {
  return store.createRun({
    id: `run-${randomUUID()}`,
    sessionId,
    operationKey: `op-${randomUUID()}`,
    status: "running",
    prompt: "Work on goal",
    harnessId: "claude-code",
    modelId: "anthropic/claude-sonnet-4-5",
    sandboxId: null,
    writerEpoch: 1,
    traceId: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  })
}

describe("goal state machine", () => {
  it("enforces acceptance criteria and evidence before completion", () => {
    const now = new Date("2026-12-17T10:00:00Z")
    const goal = buildGoal({ objective: "Ship persistent goal mode", maxTurns: 10 }, now)
    assert.equal(goal.state, "active")
    assert.equal(goal.criteria.length, 0)

    assert.throws(() => applyGoalCompletion(goal, "Done", now), /at least one acceptance criterion/)

    const withCriteria = applyGoalUpdate(
      goal,
      { criteria: [{ text: "Unit tests pass" }, { text: "PR opened" }] },
      { hasActiveWakes: false, now },
    )
    assert.equal(withCriteria.criteria.length, 2)
    assert.equal(withCriteria.criteria[0].id, "c1")
    assert.equal(withCriteria.criteria[1].id, "c2")

    assert.throws(() => applyGoalCompletion(withCriteria, "Done", now), /criteria remain unmet/)

    const passedWithoutEvidence = applyGoalUpdate(
      withCriteria,
      { criteria: [{ id: "c1", status: "passed" }, { id: "c2", status: "passed" }] },
      { hasActiveWakes: false, now },
    )
    assert.throws(() => applyGoalCompletion(passedWithoutEvidence, "Done", now), /requires verification evidence/)

    const verified = applyGoalUpdate(
      passedWithoutEvidence,
      {
        criteria: [
          { id: "c1", status: "passed", evidence: "npm test exited 0" },
          { id: "c2", status: "passed", evidence: "https://github.com/BerriAI/moyai/pull/999" },
        ],
      },
      { hasActiveWakes: false, now },
    )
    const done = applyGoalCompletion(verified, "Shipped and verified.", now)
    assert.equal(done.state, "done")
    assert.equal(done.budget.turnsUsed, 1)
    assert.equal(done.summary, "Shipped and verified.")
    assert.throws(() => applyGoalUpdate(done, { state: "active" }, { hasActiveWakes: false, now }), /already done/)
  })

  it("requires an active wake to park in waiting and a reason to block", () => {
    const goal = buildGoal({ objective: "Wait for CI" })
    assert.throws(
      () => applyGoalUpdate(goal, { state: "waiting" }, { hasActiveWakes: false }),
      /without an active watch or schedule_task/,
    )
    const waiting = applyGoalUpdate(goal, { state: "waiting" }, { hasActiveWakes: true })
    assert.equal(waiting.state, "waiting")

    assert.throws(
      () => applyGoalUpdate(waiting, { state: "blocked" }, { hasActiveWakes: true }),
      /non-empty blocker reason/,
    )
    const blocked = applyGoalUpdate(
      waiting,
      { state: "blocked", blocker: "Need repo admin to approve workflow" },
      { hasActiveWakes: false },
    )
    assert.equal(blocked.state, "blocked")
    assert.equal(blocked.blocker?.reason, "Need repo admin to approve workflow")

    const unblocked = unblockGoalForUserTurn(blocked)
    assert.ok(unblocked)
    assert.equal(unblocked.state, "active")
    assert.equal(unblocked.blocker, undefined)
  })

  it("evaluates post-turn continuation, wake parking, nudge cap, budget cap, and failures", () => {
    const now = new Date("2026-12-17T10:00:00Z")
    const goal = buildGoal({
      objective: "Finish migration",
      criteria: ["All tests green"],
      maxTurns: 4,
      maxConsecutiveNudges: 2,
    }, now)

    const step1 = evaluateGoalAfterTurn(goal, "completed", { hasActiveWakes: false, now })
    assert.equal(step1.kind, "continue")
    assert.equal(step1.goal.budget.turnsUsed, 1)
    assert.equal(step1.goal.budget.consecutiveNudges, 1)
    assert.match(step1.prompt, /All tests green/)

    const step2 = evaluateGoalAfterTurn(step1.goal, "completed", { hasActiveWakes: false, now })
    assert.equal(step2.kind, "continue")
    assert.equal(step2.goal.budget.consecutiveNudges, 2)

    // Third turn without goal_update / wake / complete hits the nudge cap.
    const step3 = evaluateGoalAfterTurn(step2.goal, "completed", { hasActiveWakes: false, now })
    assert.equal(step3.kind, "transition")
    assert.equal(step3.goal.state, "blocked")
    assert.match(step3.goal.blocker?.reason ?? "", /without completing the goal/)

    // When a wake exists, the goal parks cleanly in waiting.
    const parked = evaluateGoalAfterTurn(goal, "completed", { hasActiveWakes: true, now })
    assert.equal(parked.kind, "transition")
    assert.equal(parked.goal.state, "waiting")

    // Interrupted turns never auto-continue.
    const interrupted = evaluateGoalAfterTurn(goal, "interrupted", { hasActiveWakes: false, now })
    assert.equal(interrupted.kind, "noop")

    // Failed turns block immediately instead of looping.
    const failed = evaluateGoalAfterTurn(goal, "failed", { hasActiveWakes: false, error: "Sandbox OOM", now })
    assert.equal(failed.kind, "transition")
    assert.equal(failed.goal.state, "blocked")
    assert.match(failed.goal.blocker?.reason ?? "", /Sandbox OOM/)

    // Turn budget exhaustion blocks.
    const nearLimit = { ...goal, budget: { ...goal.budget, turnsUsed: 3 } }
    const exhausted = evaluateGoalAfterTurn(nearLimit, "completed", { hasActiveWakes: false, now })
    assert.equal(exhausted.kind, "transition")
    assert.equal(exhausted.goal.state, "blocked")
    assert.match(exhausted.goal.blocker?.reason ?? "", /turn budget reached/)
  })

  it("handles pause, resume, cancel actions and formats status", () => {
    const goal = buildGoal({ objective: "Ship docs", criteria: ["Write guide"] })
    const paused = applyGoalAction(goal, "pause")
    assert.equal(paused.state, "paused")
    const resumed = applyGoalAction(paused, "resume")
    assert.equal(resumed.state, "active")
    const cancelled = applyGoalAction(resumed, "cancel")
    assert.equal(cancelled.state, "cancelled")
    assert.throws(() => applyGoalAction(cancelled, "pause"), GoalError)

    const summary = formatGoalStatus(goal, 1)
    assert.match(summary, /\*Goal \(active\)\*: Ship docs/)
    assert.match(summary, /1 active wake/)
  })
})

describe("GoalService and SessionWakes integration", () => {
  it("persists goal updates, clears wakes on completion/cancel, and pauses wake delivery", async () => {
    const store = new MemoryStore()
    const published: string[] = []
    const goals = new GoalService(store, (_sid, event) => published.push(event.kind))
    const session = await makeSession(store)
    const run = await makeRun(store, session.id)

    let wakeDeliveries = 0
    const wakes = new SessionWakes(
      store,
      { async sessionPullRequestDetails() { throw new Error("unused") } },
      async () => () => { wakeDeliveries++ },
    )

    await goals.setGoal(session.id, session.userId, { objective: "Monitor release", criteria: ["Release green"] })
    await wakes.schedule(session, run, "Check release status", { delaySeconds: 10 }, new Date("2026-12-17T10:00:00Z"))
    await store.updateRun(run.id, { status: "completed", finishedAt: new Date("2026-12-17T10:00:05Z").toISOString() })

    // Pause goal -> due wake must not fire while paused.
    await goals.applyAction(session.id, session.userId, "pause")
    await wakes.tick(new Date("2026-12-17T10:01:00Z"))
    assert.equal(wakeDeliveries, 0)

    // Resume goal -> due wake fires.
    await goals.applyAction(session.id, session.userId, "resume")
    await wakes.tick(new Date("2026-12-17T10:01:00Z"))
    assert.equal(wakeDeliveries, 1)

    // Add another wake, then complete the goal in a live turn -> wake is cleaned up.
    const run2 = await makeRun(store, session.id)
    await wakes.schedule(session, run2, "Follow up", { delaySeconds: 60 }, new Date("2026-12-17T10:02:00Z"))
    assert.equal((await store.sessionWakes({ sessionId: session.id })).length, 1)

    await goals.updateFromTurn(session, run2, {
      criteria: [{ id: "c1", status: "passed", evidence: "Release tag v1.2.3 deployed" }],
    })
    const completed = await goals.completeFromTurn(session, run2, "Release v1.2.3 verified green.")
    assert.equal(completed.state, "done")
    assert.equal((await store.sessionWakes({ sessionId: session.id })).length, 0)
    assert.ok(published.includes("goal_updated"))
  })
})
