import assert from "node:assert/strict"
import test from "node:test"
import type { Run } from "@commit/shared"
import { computeFollowUpRuns } from "../src/sessionQueue"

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
