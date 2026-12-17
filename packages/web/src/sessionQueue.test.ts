import assert from "node:assert/strict"
import { test } from "node:test"
import type { Run } from "@commit/shared"
import { computeFollowUpRuns } from "./sessionQueue.js"
import { interruptibleRunId } from "./sessionTranscript.js"
import { api } from "./v2-api.js"

function run(id: string, sessionId: string, status: Run["status"], startedAt = new Date().toISOString()): Run {
  return {
    id, sessionId, operationKey: `op-${id}`, status,
    prompt: "test", harnessId: "codex", modelId: "test-model",
    sandboxId: null, writerEpoch: 0, traceId: null, error: null,
    startedAt, finishedAt: null,
  }
}

test("queued runs are returned in FIFO order", () => {
  const early = run("r1", "s1", "queued", "2024-01-01T00:00:00.000Z")
  const later = run("r2", "s1", "queued", "2024-01-02T00:00:00.000Z")
  const active = run("r3", "s1", "running")
  assert.deepEqual(computeFollowUpRuns([later, active, early], "s1"), [{ id: "r1" }, { id: "r2" }])
})

test("a steered message does not appear as a queued run", () => {
  // After injection, no new run is created; the transcript shows the
  // user_message via the existing active run's events.
  const active = run("r1", "s1", "running")
  assert.deepEqual(computeFollowUpRuns([active], "s1"), [])
})

test("only runs for the requested session are included", () => {
  const queued = run("r1", "s1", "queued")
  const other = run("r2", "s2", "queued")
  assert.deepEqual(computeFollowUpRuns([queued, other], "s1"), [{ id: "r1" }])
})

test("finished queued runs are excluded", () => {
  const done: Run = { ...run("r1", "s1", "queued"), finishedAt: new Date().toISOString() }
  const pending = run("r2", "s1", "queued")
  assert.deepEqual(computeFollowUpRuns([done, pending], "s1"), [{ id: "r2" }])
})

test("Send now targets an unfinished run waiting for approval, not the queued run", () => {
  const queued = run("queued", "s1", "queued")
  const other = run("other", "s2", "running")
  const finished = { ...run("finished", "s1", "running"), finishedAt: new Date().toISOString() }
  const waiting = run("waiting", "s1", "waiting_approval")
  assert.equal(interruptibleRunId([queued, other, finished, waiting], "s1"), waiting.id)
  assert.equal(interruptibleRunId([queued, other, finished], "s1"), undefined)
})

test("Send now rejects a stale target instead of treating it as success", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: false }))
  await assert.rejects(api.sendNow("session", "active", "queued"), /Couldn’t send the queued message now/)
  fetch.mock.mockImplementation(async () => Response.json({ ok: true }))
  await api.sendNow("session", "active", "queued")
})
