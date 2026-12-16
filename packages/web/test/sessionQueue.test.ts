import assert from "node:assert/strict"
import test from "node:test"
import type { Run } from "@moyai/shared"
import { computeFollowUpRuns } from "../src/sessionQueue"
import { settleRunningPromotion } from "../src/sessionTranscript"

function run(id: string, startedAt: string, status: Run["status"] = "queued", sessionId = "s1"): Run {
  return {
    id, sessionId, operationKey: `op-${id}`, status, prompt: id,
    harnessId: "claude-code", modelId: "model", sandboxId: null, writerEpoch: 1,
    traceId: null, error: null, startedAt, finishedAt: null,
  }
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

test("a stale snapshot after a status:running stream event must not restore the queue badge", () => {
  // Simulate: run promoted at revision 5 (stream event seen after revision 5 was issued)
  const promotions = new Map<string, number>([["run-b", 5]])
  const staleRuns = [run("run-b", "2026-01-01T00:00:02Z", "queued")]

  // Stale snapshot (revision 4 ≤ 5): run still looks queued, but promotion wins
  const { runs: settled, retired: retiredStale } = settleRunningPromotion(staleRuns, promotions, "s1", 4)
  assert.equal(settled[0].status, "running",
    "stale snapshot must not restore the queue badge — promotion takes priority")
  assert.deepEqual(computeFollowUpRuns(settled, "s1"), [],
    "settled run must leave the follow-up queue immediately")
  assert.deepEqual(retiredStale, [], "promotion is kept until a fresh snapshot confirms")

  // Same revision as promo (not strictly greater): still stale
  const { runs: sameRevRuns } = settleRunningPromotion(staleRuns, promotions, "s1", 5)
  assert.equal(sameRevRuns[0].status, "running")
})

test("a fresh snapshot after promotion respects a legitimate requeue", () => {
  const promotions = new Map<string, number>([["run-b", 5]])
  const freshRequeued = [run("run-b", "2026-01-01T00:00:02Z", "queued")]

  // Fresh snapshot (revision 6 > 5): server legitimately shows run as queued again
  const { runs: settled, retired } = settleRunningPromotion(freshRequeued, promotions, "s1", 6)
  assert.equal(settled[0].status, "queued", "fresh snapshot's queued status must be respected")
  assert.deepEqual(retired, ["run-b"], "promotion must be retired after a fresh requeue snapshot")
  assert.deepEqual(computeFollowUpRuns(settled, "s1").map(r => r.id), ["run-b"],
    "requeued run must reappear in the follow-up queue")
})

test("promotion is retired once the run advances past queued in a fresh snapshot", () => {
  const promotions = new Map<string, number>([["run-b", 5]])
  const advancedRuns = [{ ...run("run-b", "2026-01-01T00:00:02Z", "running") }]
  const { runs, retired } = settleRunningPromotion(advancedRuns, promotions, "s1", 6)
  assert.equal(runs[0].status, "running")
  assert.deepEqual(retired, ["run-b"], "promotion retires once snapshot shows run past queued")
})

test("promotions for other sessions do not bleed into the settled snapshot", () => {
  const promotions = new Map<string, number>([["run-b", 5]])
  const otherSession = [run("run-b", "2026-01-01T00:00:02Z", "queued", "s2")]
  const { runs, retired } = settleRunningPromotion(otherSession, promotions, "s1", 4)
  assert.equal(runs[0].status, "queued", "promotions are scoped to the session")
  assert.deepEqual(retired, [])
})
