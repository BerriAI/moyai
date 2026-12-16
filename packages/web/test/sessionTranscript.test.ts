import assert from "node:assert/strict"
import test from "node:test"
import type { Run, SessionEvent } from "@moyai/shared"
import {
  appendSessionEvent, interruptedRunSettlement, recordInterruptedRun, SessionTranscriptCache,
  settleFinishedRun, settleSessionSnapshot, settleSessionStatus, transcriptCursor,
  type FinishedRunSettlement,
} from "../src/sessionTranscript"

function event(seq: number): SessionEvent {
  return {
    id: `event-${seq}`, seq, sessionId: "session", runId: "run", kind: "assistant_delta",
    payload: { text: `chunk-${seq}` }, createdAt: new Date(0).toISOString(),
  }
}

function interruption(runId: string | null, seq = 5): SessionEvent {
  return {
    id: `event-${seq}`, seq, sessionId: "session", runId, kind: "status",
    payload: { status: "interrupted", message: "Run interrupted by user" },
    createdAt: "2026-12-16T10:00:00.000Z",
  }
}

function run(id: string, status: Run["status"], overrides?: Partial<Run>): Run {
  return {
    id, sessionId: "session", operationKey: `op-${id}`, status,
    prompt: "prompt", harnessId: "claude-code", modelId: "anthropic/claude-fable-5",
    sandboxId: null, writerEpoch: 0, traceId: null, error: null,
    startedAt: "2026-12-16T09:59:00.000Z", finishedAt: null, ...overrides,
  }
}

test("reopening a session resumes its transcript at the last received sequence", () => {
  const cache = new SessionTranscriptCache()
  cache.remember("first", [event(1), event(2)])
  cache.remember("second", [event(1)])
  const remembered = cache.take("first")!
  assert.equal(transcriptCursor(remembered), 2)
  const replayed = [event(2), event(3), event(3), event(4)]
  assert.deepEqual(replayed.map(e => appendSessionEvent(remembered, e)), [false, true, false, true])
  assert.deepEqual(remembered.map(e => e.seq), [1, 2, 3, 4])
  assert.equal(transcriptCursor(cache.take("second")!), 1)
  assert.equal(transcriptCursor(cache.take("unknown") ?? []), 0)
})

test("an interruption event settles its run and session before the refresh lands", () => {
  const evt = interruption("run-1")
  const settlement = interruptedRunSettlement(evt)
  assert.ok(settlement)
  assert.equal(settlement.runId, "run-1")
  const runs = [run("run-1", "running")]
  const settled = settleFinishedRun(runs, settlement)
  assert.notEqual(settled, runs)
  assert.equal(settled[0].status, "interrupted")
  assert.equal(settled[0].finishedAt, evt.createdAt)
  const session = { id: "session", status: "running" as const }
  assert.deepEqual(settleSessionStatus(session, settled, settlement), { id: "session", status: "idle" })
})

test("only an interruption's own terminal event produces a settlement", () => {
  const terminal = interruption("run-1")
  assert.equal(interruptedRunSettlement({ ...terminal, kind: "assistant_message", payload: { text: "Done" } }), null)
  assert.equal(interruptedRunSettlement({ ...terminal, payload: { message: "Adapter unavailable." } }), null)
  assert.equal(interruptedRunSettlement(interruption(null)), null)
  const already = [run("run-1", "interrupted", { finishedAt: "2026-12-16T09:59:30.000Z" })]
  assert.equal(settleFinishedRun(already, interruptedRunSettlement(terminal)!), already)
})

test("an interruption never hides a newer queued or active run", () => {
  const settlement = interruptedRunSettlement(interruption("run-1"))!
  const runs = settleFinishedRun([run("run-1", "running"), run("run-2", "queued")], settlement)
  assert.equal(runs[0].status, "interrupted")
  assert.equal(runs[1].status, "queued")
  assert.equal(runs[1].finishedAt, null)
  const session = { id: "session", status: "running" as const }
  assert.equal(settleSessionStatus(session, runs, settlement), session)
  assert.equal(settleSessionStatus(session, [runs[0]], settlement).status, "idle")
  const foreign = run("run-3", "running", { sessionId: "other" })
  assert.equal(settleSessionStatus(session, [runs[0], foreign], settlement).status, "idle")
})

test("an interruption only settles session states a run drives", () => {
  const settlement = interruptedRunSettlement(interruption("run-1"))!
  const runs = settleFinishedRun([run("run-1", "running")], settlement)
  for (const status of ["checkpointing", "paused", "failed", "idle", "archived"] as const) {
    const session = { id: "session", status }
    assert.equal(settleSessionStatus(session, runs, settlement), session)
  }
  for (const status of ["running", "waiting_approval", "allocating"] as const) {
    assert.equal(settleSessionStatus({ id: "session", status }, runs, settlement).status, "idle")
  }
})

test("a deferred detail response from before the interruption stays settled", () => {
  const settlements = new Map<string, FinishedRunSettlement>()
  const settlement = recordInterruptedRun(settlements, interruption("run-1"))!
  const stale = {
    session: { id: "session", status: "running" as const },
    runs: [run("run-1", "running")],
    approvals: [],
  }
  const settled = settleSessionSnapshot(stale, settlements)
  assert.notEqual(settled, stale)
  assert.equal(settled.session.status, "idle")
  assert.equal(settled.runs[0].status, "interrupted")
  assert.equal(settled.runs[0].finishedAt, settlement.finishedAt)
  assert.equal(settled.approvals, stale.approvals)
  const confirmed = {
    session: { id: "session", status: "idle" as const },
    runs: [run("run-1", "interrupted", { finishedAt: "2026-12-16T10:00:01.000Z" })],
    approvals: [],
  }
  assert.equal(settleSessionSnapshot(confirmed, settlements), confirmed)
})

test("a mixed snapshot reading the session before the finished run still settles", () => {
  const settlements = new Map<string, FinishedRunSettlement>()
  recordInterruptedRun(settlements, interruption("run-1"))
  // A metadata refresh omits finished runs, so the interrupted run can be absent
  // while the session row, read first, still says running.
  const omitted = {
    session: { id: "session", status: "running" as const },
    runs: [] as Run[],
    approvals: [],
  }
  const settled = settleSessionSnapshot(omitted, settlements)
  assert.equal(settled.session.status, "idle")
  assert.equal(settled.runs, omitted.runs)
  // A full load can report the run already finished next to the stale session row.
  const finishedRun = {
    session: { id: "session", status: "running" as const },
    runs: [run("run-1", "interrupted", { finishedAt: "2026-12-16T10:00:01.000Z" })],
    approvals: [],
  }
  assert.equal(settleSessionSnapshot(finishedRun, settlements).session.status, "idle")
  // Another live run keeps the session active, and other sessions are untouched.
  const newerLive = {
    session: { id: "session", status: "running" as const },
    runs: [run("run-2", "running")],
    approvals: [],
  }
  assert.equal(settleSessionSnapshot(newerLive, settlements), newerLive)
  const foreign = {
    session: { id: "other", status: "running" as const },
    runs: [] as Run[],
    approvals: [],
  }
  assert.equal(settleSessionSnapshot(foreign, settlements), foreign)
})

test("every later snapshot settles from the pending map, whichever request fetched it", () => {
  const settlements = new Map<string, FinishedRunSettlement>()
  recordInterruptedRun(settlements, interruption("run-1"))
  const snapshot = () => ({
    session: { id: "session", status: "running" as const },
    runs: [run("run-1", "running")],
    approvals: [],
  })
  // The coalesced refresh, a Stop-button refresh and a follow-up recovery each
  // fetch independently; a stale response landing late must settle the same way.
  for (let fetched = 0; fetched < 3; fetched++) {
    const settled = settleSessionSnapshot(snapshot(), settlements)
    assert.equal(settled.session.status, "idle")
    assert.equal(settled.runs[0].status, "interrupted")
  }
  assert.equal(settlements.size, 1)
})

test("later interruptions and terminal events leave earlier settlements pending", () => {
  const settlements = new Map<string, FinishedRunSettlement>()
  const first = recordInterruptedRun(settlements, interruption("run-1"))!
  // A later completed or failed turn is not an interruption and displaces nothing.
  assert.equal(recordInterruptedRun(settlements, {
    ...interruption("run-2", 6), kind: "assistant_message", payload: { text: "Done" },
  }), null)
  assert.equal(recordInterruptedRun(settlements, {
    ...interruption("run-2", 7), payload: { message: "Adapter unavailable." },
  }), null)
  assert.equal(settlements.get("run-1"), first)
  const second = recordInterruptedRun(settlements, interruption("run-2", 8))!
  assert.equal(settlements.size, 2)
  assert.equal(settlements.get("run-1"), first)
  assert.equal(settlements.get("run-2"), second)
  const stale = {
    session: { id: "session", status: "running" as const },
    runs: [run("run-1", "running"), run("run-2", "running"), run("run-3", "queued")],
    approvals: [],
  }
  const settled = settleSessionSnapshot(stale, settlements)
  assert.deepEqual(settled.runs.map(r => r.status), ["interrupted", "interrupted", "queued"])
  // The remaining queued run keeps the session's controls.
  assert.equal(settled.session.status, "running")
})

test("inactive transcripts are bounded without keeping a partial history", () => {
  const cache = new SessionTranscriptCache()
  cache.remember("oldest", [event(1)])
  cache.remember("previous", [event(1)])
  cache.remember("recent", [event(1)])
  assert.equal(cache.take("oldest"), undefined)
  assert.deepEqual(cache.take("previous"), [event(1)])
  cache.remember("oversized", [event(1), { ...event(2), payload: { text: "x".repeat(1_000_000) } }])
  assert.equal(cache.take("oversized"), undefined)
  assert.deepEqual(cache.take("recent"), [event(1)])
})
