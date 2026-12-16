import assert from "node:assert/strict"
import test from "node:test"
import type { Run, SessionEvent } from "@moyai/shared"
import { computeFollowUpRuns } from "../src/sessionQueue"
import {
  createQueueBadgeTracker,
  recordInterruptedRun,
  settleSessionSnapshot,
  type FinishedRunSettlement,
} from "../src/sessionTranscript"

function run(id: string, startedAt: string, status: Run["status"] = "queued", sessionId = "s1"): Run {
  return {
    id, sessionId, operationKey: `op-${id}`, status, prompt: id,
    harnessId: "claude-code", modelId: "model", sandboxId: null, writerEpoch: 1,
    traceId: null, error: null, startedAt, finishedAt: null,
  }
}

function statusEvt(runId: string, status: string, sessionId = "s1", seq = 10): SessionEvent {
  return { id: `evt-${seq}`, seq, sessionId, runId, kind: "status",
    payload: { status }, createdAt: "2026-01-01T00:00:10Z" }
}

test("follow-up queue ordering is FIFO by startedAt, only queued non-finished runs", () => {
  const runs = [
    run("run-c", "2026-01-01T00:00:03Z"),
    run("run-b", "2026-01-01T00:00:02Z"),
    run("run-a", "2026-01-01T00:00:01Z", "running"),
    { ...run("run-d", "2026-01-01T00:00:04Z"), finishedAt: "2026-01-01T00:00:05Z" },
    run("run-e", "2026-01-01T00:00:00Z", "queued", "s2"),
  ]
  const result = computeFollowUpRuns(runs, "s1")
  assert.deepEqual(result.map(r => r.id), ["run-b", "run-c"],
    "queued runs must be in FIFO order, excluding running/finished/other-session runs")
})

test("a run transitioning from queued to running is removed from the follow-up queue", () => {
  const queued = run("run-b", "2026-01-01T00:00:02Z", "queued")
  const started = { ...queued, status: "running" as Run["status"] }
  assert.equal(computeFollowUpRuns([queued], "s1").length, 1)
  assert.equal(computeFollowUpRuns([started], "s1").length, 0,
    "once a run starts, it must leave the queue")
})

test("an empty runs list produces an empty follow-up queue", () => {
  assert.deepEqual(computeFollowUpRuns([], "s1"), [])
})

// --- Regression: status:running stream event removes badge without waiting for fetch ---

test("status:running event removes the queue badge immediately — no metadata fetch needed", () => {
  const tracker = createQueueBadgeTracker("s1")
  const before = [run("run-b", "2026-01-01T00:00:02Z")]

  const after = tracker.onEvent(before, statusEvt("run-b", "running"))

  assert.deepEqual(computeFollowUpRuns(after, "s1"), [],
    "queue badge must be removed before the metadata refresh arrives")
})

test("stale snapshot cannot restore the queue badge after status:running", () => {
  const tracker = createQueueBadgeTracker("s1")
  const queued = run("run-b", "2026-01-01T00:00:02Z")

  tracker.onEvent([queued], statusEvt("run-b", "running"))

  const { runs: settled } = tracker.applySnapshot([queued])

  assert.equal(settled[0].status, "running",
    "stale snapshot must not restore the queued badge")
  assert.deepEqual(computeFollowUpRuns(settled, "s1"), [])
})

test("badge cannot be restored by snapshots alone without an authoritative requeue signal", () => {
  const tracker = createQueueBadgeTracker("s1")
  const queued = run("run-b", "2026-01-01T00:00:02Z")

  tracker.onEvent([queued], statusEvt("run-b", "running"))

  for (let i = 0; i < 3; i++) {
    const { runs } = tracker.applySnapshot([queued])
    assert.equal(runs[0].status, "running",
      `snapshot ${i + 1}: badge must remain suppressed without an authoritative requeue signal`)
  }
})

// --- Terminal event path: run still showing as queued when it finishes ---

test("terminal event for a run still showing as queued removes it from the follow-up queue", () => {
  // A run goes queued → finished without an intervening status:running event.
  // settleQueuedTerminalRun is applied inside settleSessionSnapshot for status:null settlements.
  const settlements = new Map<string, FinishedRunSettlement>()
  recordInterruptedRun(settlements, {
    id: "evt-15", seq: 15, sessionId: "s1", runId: "run-b",
    kind: "assistant_message", payload: { text: "Done" }, createdAt: "2026-01-01T00:00:15Z",
  })

  const detail = {
    session: { id: "s1", status: "running" as const },
    runs: [run("run-b", "2026-01-01T00:00:02Z", "queued")],
    approvals: [] as [],
  }

  const settled = settleSessionSnapshot(detail, settlements)

  assert.ok(settled.runs[0].finishedAt,
    "terminal event must mark a queued run as finished, removing it from the queue immediately")
  assert.deepEqual(computeFollowUpRuns(settled.runs, "s1"), [],
    "finished run must leave the follow-up queue in the same snapshot pass")
})

// --- Legitimate requeue via authoritative status:queued stream event ---

test("status:queued event from the server lifts the suppression and restores the badge", () => {
  const tracker = createQueueBadgeTracker("s1")
  const queued = run("run-b", "2026-01-01T00:00:02Z")

  // Promote: badge must be gone immediately
  const afterRunning = tracker.onEvent([queued], statusEvt("run-b", "running"))
  assert.deepEqual(computeFollowUpRuns(afterRunning, "s1"), [],
    "badge must be gone after status:running before the requeue test is meaningful")

  // Server legitimately requeues (e.g., warm capacity exhaustion)
  tracker.onEvent([queued], statusEvt("run-b", "queued", "s1", 11))

  // Next snapshot shows run as queued → badge restored
  const { runs } = tracker.applySnapshot([queued])
  assert.equal(runs[0].status, "queued",
    "badge must be restorable after an authoritative status:queued event from the server")
  assert.equal(computeFollowUpRuns(runs, "s1").length, 1)
})

// --- Reconnect path ---

test("reconnect clears the suppression so the next snapshot can restore the badge", () => {
  const queued = run("run-b", "2026-01-01T00:00:02Z")

  // Without reconnect: badge stays suppressed through stale snapshots
  const tracker1 = createQueueBadgeTracker("s1")
  tracker1.onEvent([queued], statusEvt("run-b", "running"))
  const { runs: suppressed } = tracker1.applySnapshot([queued])
  assert.equal(suppressed[0].status, "running",
    "badge must stay suppressed before reconnect")

  // With reconnect: snapshot can restore the badge (stream may have missed a requeue event)
  const tracker2 = createQueueBadgeTracker("s1")
  tracker2.onEvent([queued], statusEvt("run-b", "running"))
  tracker2.onReconnect()
  const { runs: restored } = tracker2.applySnapshot([queued])
  assert.equal(restored[0].status, "queued",
    "reconnect must allow the snapshot to restore the badge")
  assert.equal(computeFollowUpRuns(restored, "s1").length, 1)
})

// --- Retirement when run advances ---

test("promotion is retired when the run advances past queued in a snapshot", () => {
  const tracker = createQueueBadgeTracker("s1")
  const queued = run("run-b", "2026-01-01T00:00:02Z")

  tracker.onEvent([queued], statusEvt("run-b", "running"))

  const running = { ...queued, status: "running" as Run["status"] }
  const { runs, retired } = tracker.applySnapshot([running])
  assert.deepEqual(retired, ["run-b"],
    "promotion must be retired once the snapshot confirms the run advanced")
  assert.equal(runs[0].status, "running")
})

// --- Session scoping ---

test("promotion in s1 suppresses badge in s1 but not for the same run ID in s2", () => {
  const tracker = createQueueBadgeTracker("s1")
  const s1run = run("run-b", "2026-01-01T00:00:02Z", "queued", "s1")
  const s2run = run("run-b", "2026-01-01T00:00:02Z", "queued", "s2")

  tracker.onEvent([s1run, s2run], statusEvt("run-b", "running", "s1"))

  const { runs } = tracker.applySnapshot([s1run, s2run])
  const s1settled = runs.find(r => r.sessionId === "s1")!
  const s2settled = runs.find(r => r.sessionId === "s2")!

  assert.equal(s1settled.status, "running",
    "s1 run must be suppressed by the s1 tracker")
  assert.equal(s2settled.status, "queued",
    "s2 run must not be affected by the s1 tracker")
})
