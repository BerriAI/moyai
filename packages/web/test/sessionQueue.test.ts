import assert from "node:assert/strict"
import test from "node:test"
import type { Run, SessionEvent } from "@moyai/shared"
import { createSessionTimeline } from "../src/components/sessionTimeline"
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

test("ordered stream transitions win over queue snapshots, including on replay", () => {
  const queued = run("run-a", "2026-01-01T00:00:01Z")
  const next = run("run-b", "2026-01-01T00:00:02Z")
  const other = run("run-c", "2026-01-01T00:00:03Z", "queued", "s2")
  const events: SessionEvent[] = []
  const timeline = createSessionTimeline()
  const queue = (runs = [next, queued, other], sessionId = "s1", source = timeline) =>
    computeFollowUpRuns(runs, sessionId, source.snapshot().runQueueStates).map(run => run.id)
  const append = (kind: SessionEvent["kind"], payload: SessionEvent["payload"]) => {
    const seq = events.length + 1
    const event = { id: `e-${seq}`, sessionId: queued.sessionId, runId: queued.id,
      kind, payload, seq, createdAt: queued.startedAt }
    events.push(event)
    assert.equal(timeline.append(event), true)
  }
  assert.deepEqual(queue(), [queued.id, next.id])
  append("status", { status: "running" })
  assert.deepEqual(queue(), [next.id], "running event must clear the badge before metadata arrives")
  assert.deepEqual(queue([{ ...queued }, next]), [next.id], "stale metadata must not restore the badge")
  assert.deepEqual(queue(undefined, "s1", createSessionTimeline(events)), [next.id])
  assert.deepEqual(queue(undefined, "s2"), [other.id])
  append("status", { status: "queued" })
  assert.deepEqual(queue([{ ...queued, status: "running" }, next]), [queued.id, next.id],
    "the later durable requeue must restore the badge and preserve order")
  append("assistant_message", { text: "Done" })
  assert.deepEqual(queue(), [next.id], "terminal event must clear the badge despite stale metadata")
  assert.deepEqual(queue(undefined, "s1", createSessionTimeline(events)), [next.id])
})
