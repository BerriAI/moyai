import assert from "node:assert/strict"
import test from "node:test"
import { pacedFrames, type PacingClock } from "../src/streamPacing"
import type { Run, SessionEvent } from "@moyai/shared"
import {
  appendSessionEvent, choiceAfterAnswer, interruptedRunSettlement, listedSessionToShow, recordInterruptedRun, sessionAgrees, SessionDetailPrefetch, SessionTranscriptCache,
  sessionStatusSettled, settleFinishedRun, settleSessionSnapshot, settleSessionStatus, transcriptCursor,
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

test("an earlier interruption settlement never masks a later run's failure", () => {
  const settlements = new Map<string, FinishedRunSettlement>()
  // Turn one: run-1 is interrupted while refresh revision 1 may be in flight.
  recordInterruptedRun(settlements, interruption("run-1"), 1)
  // The refresh issued after the event (revision 2) acknowledges the finished
  // run: the metadata snapshot omits it and the session row already reads idle.
  const acknowledged = settleSessionSnapshot({
    session: { id: "session", status: "idle" as const },
    runs: [] as Run[],
    approvals: [],
  }, settlements, 2)
  assert.equal(acknowledged.session.status, "idle")
  // Turn two: run-2 fails, and its terminal error event reaches the client
  // before any refresh. Only the server knows the run finished as failed.
  recordInterruptedRun(settlements, {
    id: "event-9", seq: 9, sessionId: "session", runId: "run-2", kind: "error",
    payload: { message: "Adapter crashed." }, createdAt: "2026-12-16T10:05:00.000Z",
  }, 3)
  // The follow-up refresh races the failure: the session row still reads
  // running while the finished failed run is omitted from unfinished runs.
  const mixed = {
    session: { id: "session", status: "running" as const },
    runs: [] as Run[],
    approvals: [],
  }
  const settled = settleSessionSnapshot(mixed, settlements, 4)
  // The stale status belongs to run-2, whose authoritative status (failed)
  // only the next refresh can report; run-1's interruption must not force it
  // to idle and have the terminal retry accept the masked snapshot.
  assert.equal(settled.session.status, "running")
})

test("a later failed run defers the idle override while an interruption is still pending", () => {
  const settlements = new Map<string, FinishedRunSettlement>()
  recordInterruptedRun(settlements, interruption("run-1"), 1)
  recordInterruptedRun(settlements, {
    id: "event-9", seq: 9, sessionId: "session", runId: "run-2", kind: "error",
    payload: { message: "Adapter crashed." }, createdAt: "2026-12-16T10:05:00.000Z",
  }, 2)
  // A Stop refresh issued before both events lands last: run-1 still settles,
  // but the session row could be reporting run-2, so idle must wait for the
  // authoritative refresh instead of standing in for failed.
  const stale = {
    session: { id: "session", status: "running" as const },
    runs: [run("run-1", "running")],
    approvals: [],
  }
  const settled = settleSessionSnapshot(stale, settlements, 0)
  assert.equal(settled.runs[0].status, "interrupted")
  assert.equal(settled.session.status, "running")
  // When the newest terminal run is itself an interruption, idle is its
  // authoritative settled status and still applies immediately.
  const reversed = new Map<string, FinishedRunSettlement>()
  recordInterruptedRun(reversed, {
    id: "event-6", seq: 6, sessionId: "session", runId: "run-2", kind: "error",
    payload: { message: "Adapter crashed." }, createdAt: "2026-12-16T09:58:00.000Z",
  }, 1)
  recordInterruptedRun(reversed, interruption("run-3", 8), 2)
  const afterInterruption = settleSessionSnapshot({
    session: { id: "session", status: "running" as const },
    runs: [] as Run[],
    approvals: [],
  }, reversed, 0)
  assert.equal(afterInterruption.session.status, "idle")
})

test("an acknowledged settlement retires instead of outliving its run", () => {
  const settlements = new Map<string, FinishedRunSettlement>()
  recordInterruptedRun(settlements, interruption("run-1"), 5)
  const omitted = () => ({
    session: { id: "session", status: "running" as const },
    runs: [] as Run[],
    approvals: [],
  })
  // A response to a request issued before the event is not authoritative for
  // the run, so it settles and the guard stays for the next stale response.
  assert.equal(settleSessionSnapshot(omitted(), settlements, 5).session.status, "idle")
  assert.equal(settlements.size, 1)
  // A request issued after the event saw the persisted run, but its session row
  // is still stale-live: the snapshot settles and the guard stays.
  assert.equal(settleSessionSnapshot(omitted(), settlements, 6).session.status, "idle")
  assert.equal(settlements.size, 1)
  // Once a later-issued snapshot also reports a coherent raw session row, the
  // guard retires so it can never speak for a later run's terminal status.
  const confirmed = {
    session: { id: "session", status: "idle" as const },
    runs: [] as Run[],
    approvals: [],
  }
  assert.equal(settleSessionSnapshot(confirmed, settlements, 7), confirmed)
  assert.equal(settlements.size, 0)
  assert.equal(settleSessionSnapshot(omitted(), settlements, 8).session.status, "running")
})

test("a stale-live raw session row keeps the idle override for the next stale snapshot", () => {
  const settlements = new Map<string, FinishedRunSettlement>()
  recordInterruptedRun(settlements, interruption("run-1"), 1)
  const stale = () => ({
    session: { id: "session", status: "allocating" as const },
    runs: [] as Run[],
    approvals: [],
  })
  // A refresh issued after the event omits the finished run, but its session
  // row was read stale: allocating with no live run to drive it is not a
  // coherent raw status, so the response settles without retiring the guard.
  assert.equal(settleSessionSnapshot(stale(), settlements, 2).session.status, "idle")
  // A second equally stale response must settle the same way instead of
  // bringing allocating back with no pending settlement left to explain it.
  assert.equal(settleSessionSnapshot(stale(), settlements, 3).session.status, "idle")
  // A snapshot whose own live run explains the status is coherent: it retires
  // the guard and the live session keeps its controls.
  const liveNext = {
    session: { id: "session", status: "allocating" as const },
    runs: [run("run-2", "queued")],
    approvals: [],
  }
  assert.equal(settleSessionSnapshot(liveNext, settlements, 4), liveNext)
  assert.equal(settlements.size, 0)
  assert.equal(settleSessionSnapshot(stale(), settlements, 5).session.status, "allocating")
})

test("a stale snapshot never retires a later failure's marker past its interruption", () => {
  const settlements = new Map<string, FinishedRunSettlement>()
  recordInterruptedRun(settlements, interruption("run-1"), 1)
  recordInterruptedRun(settlements, {
    id: "event-9", seq: 9, sessionId: "session", runId: "run-2", kind: "error",
    payload: { message: "Adapter crashed." }, createdAt: "2026-12-16T10:05:00.000Z",
  }, 2)
  // A later-issued snapshot still shows run-1 unfinished while omitting the
  // failed run-2. run-1's settlement stays for being unfinished; run-2's
  // marker must stay with it — the raw running row is not coherent once the
  // client-settled interruption stops counting as live.
  const raced = {
    session: { id: "session", status: "running" as const },
    runs: [run("run-1", "running")],
    approvals: [],
  }
  assert.equal(settleSessionSnapshot(raced, settlements, 3).session.status, "running")
  // The next stale row still belongs to run-2, whose authoritative status only
  // a refresh can report; it must not borrow run-1's idle override.
  const stale = {
    session: { id: "session", status: "running" as const },
    runs: [] as Run[],
    approvals: [],
  }
  assert.equal(settleSessionSnapshot(stale, settlements, 4).session.status, "running")
})

test("a terminal retry only ends on a snapshot that explains the session status", () => {
  // An omitted run is finished, but a run-driven live status with no live run
  // to drive it is still a stale session row the retry must refresh past.
  assert.equal(sessionStatusSettled({ id: "session", status: "running" }, []), false)
  assert.equal(sessionStatusSettled({ id: "session", status: "running" }, [run("run-2", "queued")]), true)
  assert.equal(sessionStatusSettled({ id: "session", status: "failed" }, []), true)
  assert.equal(sessionStatusSettled({ id: "session", status: "idle" }, []), true)
  const foreign = run("run-2", "running", { sessionId: "other" })
  assert.equal(sessionStatusSettled({ id: "session", status: "waiting_approval" }, [foreign]), false)
})

test("inactive transcripts are bounded without keeping a partial history", () => {
  const cache = new SessionTranscriptCache()
  cache.remember("oldest", [event(1)])
  cache.remember("previous", [event(1)])
  cache.remember("recent", [event(1)])
  assert.equal(cache.take("oldest"), undefined)
  assert.deepEqual(cache.take("previous"), [event(1)])
  // A long agent session of a few megabytes is kept, so going back to it does not fetch it again.
  const long = [event(1), { ...event(2), payload: { text: "x".repeat(4_000_000) } }]
  cache.remember("recent", long)
  assert.equal(cache.take("recent"), long)
  cache.remember("recent", [event(1)])
  cache.remember("oversized", [event(1), { ...event(2), payload: { text: "x".repeat(8_000_000) } }])
  assert.equal(cache.take("oversized"), undefined)
  assert.deepEqual(cache.take("recent"), [event(1)])
})

test("a kept transcript about to open is not the one pushed out by closing the session on screen", () => {
  const cache = new SessionTranscriptCache()
  cache.remember("a", [event(1)])
  cache.remember("b", [event(1)])
  assert.equal(cache.keep("unknown"), false)
  // The person is on c and presses a, the oldest kept transcript. Closing c then pushes out b, not a.
  assert.equal(cache.keep("a"), true)
  cache.remember("c", [event(1)])
  assert.deepEqual(cache.take("a"), [event(1)])
  assert.equal(cache.take("b"), undefined)
  assert.equal(cache.keep("a"), false, "a taken transcript is no longer kept")
})

test("a transcript is measured by walking it, tool output included, without writing it out", () => {
  const cache = new SessionTranscriptCache()
  // Output nested inside a tool result counts toward the bound like a reply's text does.
  const output = (chars: number) => ({ ...event(2), payload: { callId: "c", details: { command: "rg" }, results: [{ output: "x".repeat(chars) }] } })
  cache.remember("fits", [event(1), output(4_000_000)])
  assert.equal(cache.take("fits")?.length, 2)
  cache.remember("oversized", [event(1), output(8_000_000)])
  assert.equal(cache.take("oversized"), undefined)
  // Measuring never serializes an event, which is what made leaving a long session slow.
  const watched = event(3)
  Object.defineProperty(watched, "toJSON", { enumerable: false, value: () => { throw new Error("serialized") } })
  cache.remember("walked", [watched])
  assert.equal(cache.take("walked")?.length, 1)
})

// Each request stays open until the test answers it, and records whether it was aborted.
function detailRequests() {
  const made: { id: string; signal: AbortSignal; answer: (detail: string) => void; fail: (error: Error) => void }[] = []
  const load = (id: string, signal: AbortSignal) => new Promise<string>((answer, fail) => {
    made.push({ id, signal, answer, fail })
    signal.addEventListener("abort", () => fail(new Error("aborted")))
  })
  return { made, load }
}
const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms))

test("a press requests the session once and the click that follows takes that request", async () => {
  const { made, load } = detailRequests()
  const prefetch = new SessionDetailPrefetch(load)
  prefetch.start("a")
  prefetch.start("a")
  assert.deepEqual(made.map(request => request.id), ["a"])
  assert.equal(prefetch.take("other"), undefined)
  const taken = prefetch.take("a")
  assert.ok(taken)
  assert.equal(prefetch.take("a"), undefined, "a request opens one view")
  // Once taken it belongs to the view: neither a cancel nor a press elsewhere aborts it.
  prefetch.cancel("a")
  prefetch.start("b")
  assert.equal(made[0].signal.aborted, false)
  made[0].answer("detail-a")
  assert.equal(await taken, "detail-a")
  prefetch.cancel("b")
})

test("a press that becomes a scroll, or moves to another row, aborts its request", async () => {
  const { made, load } = detailRequests()
  const prefetch = new SessionDetailPrefetch(load)
  prefetch.start("a")
  prefetch.cancel("b")
  assert.equal(made[0].signal.aborted, false, "only the pressed row's own cancel counts")
  prefetch.cancel("a")
  assert.equal(made[0].signal.aborted, true)
  assert.equal(prefetch.take("a"), undefined)

  prefetch.start("a")
  prefetch.start("b")
  assert.deepEqual(made.map(request => request.signal.aborted), [true, true, false])
  assert.equal(prefetch.take("a"), undefined)
  assert.ok(prefetch.take("b"))

  // A press on a row that needs no request of its own names no session, and still ends the one left running.
  prefetch.start("c")
  prefetch.cancel()
  assert.equal(made.at(-1)!.signal.aborted, true)
  assert.equal(prefetch.take("c"), undefined)
  await tick()
})

test("a press no click follows stops its request, and a taken one outlives the wait", async () => {
  const { made, load } = detailRequests()
  const prefetch = new SessionDetailPrefetch(load, 10)
  prefetch.start("a")
  await tick(30)
  assert.equal(made[0].signal.aborted, true)
  assert.equal(prefetch.take("a"), undefined)

  prefetch.start("a")
  const taken = prefetch.take("a")
  // A second press on the same row must not be cancelled by the first press's wait.
  prefetch.start("a")
  const second = prefetch.take("a")
  await tick(30)
  assert.deepEqual(made.map(request => request.signal.aborted), [true, false, false])
  made[1].answer("first")
  made[2].answer("second")
  assert.deepEqual([await taken, await second], ["first", "second"])
})

test("a press whose request failed leaves opening to ask again", async () => {
  const { made, load } = detailRequests()
  const prefetch = new SessionDetailPrefetch(load)
  prefetch.start("a")
  made[0].fail(new Error("offline"))
  await tick()
  assert.equal(prefetch.take("a"), undefined)
  prefetch.start("a")
  assert.equal(made.length, 2)
  prefetch.cancel("a")
  await tick()
})

test("only a person's own plain session is shown from its list row", () => {
  const sessions = [
    { id: "own" },
    { id: "bot", botId: "bot-1" },
    { id: "bot-chat", isBotChat: true },
    { id: "shared", sharedBy: "Ada" },
  ]
  assert.equal(listedSessionToShow(sessions, "own"), sessions[0])
  for (const id of ["bot", "bot-chat", "shared", "unlisted"]) assert.equal(listedSessionToShow(sessions, id), undefined)
})

test("a list row agrees with an answer that says nothing new, and not with one that does", () => {
  const row = { id: "a", status: "idle", title: "Fix it", goal: undefined, lastUserMessage: { at: "now", text: "Go" }, pullRequests: [] }
  // The answer leaves out the list's own fields and spells a missing goal as null.
  assert.equal(sessionAgrees(row, { id: "a", status: "idle", title: "Fix it", goal: null, sandboxEndpoint: null }), true)
  assert.equal(sessionAgrees(row, { id: "a", status: "running", title: "Fix it" }), false)
  assert.equal(sessionAgrees(row, { id: "a", status: "idle", title: "Fix it", goal: { state: "active" } }), false)
  assert.equal(sessionAgrees(row, { id: "a", status: "idle", title: "Fix it", botPersonalTools: true }), false)
  assert.equal(sessionAgrees({ ...row, goal: { state: "active" } }, { id: "a", goal: null }), false)
  // Only what the answer states is compared, so a cleared field has to arrive as null, as the server sends it.
  assert.equal(sessionAgrees({ ...row, needsYou: "Pick one" }, { id: "a" }), true)
  assert.equal(sessionAgrees({ ...row, needsYou: "Pick one" }, { id: "a", needsYou: null }), false)
})

test("the answer's model replaces a list row's stale one, but never a model the person picked since", () => {
  const row = { id: "a", harnessId: "h", modelId: "old" }
  const fromRow = { harnessId: "h", modelId: "old" }
  const answer = { id: "a", harnessId: "h", modelId: "new" }
  assert.deepEqual(choiceAfterAnswer(fromRow, fromRow, row, answer), { harnessId: "h", modelId: "new" })
  // Any pick is a new choice, even one that names the row's model again, so it is kept.
  const picked = { harnessId: "h", modelId: "picked" }
  assert.equal(choiceAfterAnswer(picked, fromRow, row, answer), picked)
  const same = { ...fromRow }
  assert.equal(choiceAfterAnswer(same, fromRow, row, answer), same)
  // A harness the row had behind it is corrected the same way, and a pick made meanwhile is kept there too.
  const moved = { ...answer, harnessId: "other" }
  assert.deepEqual(choiceAfterAnswer(fromRow, fromRow, row, moved), { harnessId: "other", modelId: "new" })
  assert.equal(choiceAfterAnswer(picked, fromRow, row, moved), picked)
  // Nothing changes when the row was not behind or the answer is another session's.
  assert.equal(choiceAfterAnswer(fromRow, fromRow, row, { ...answer, modelId: "old" }), fromRow)
  assert.equal(choiceAfterAnswer(fromRow, fromRow, row, { ...answer, id: "b" }), fromRow)
  assert.equal(choiceAfterAnswer(fromRow, null, row, answer), fromRow)
})

/** A main thread whose time only moves when the test says so. */
function pacingClock() {
  let now = 0
  let ids = 0
  const frames = new Map<number, () => void>()
  const timers = new Map<number, { at: number; run: () => void }>()
  let work: (() => void)[] = []
  const clock: PacingClock = {
    now: () => now,
    requestFrame: callback => { frames.set(++ids, callback); return ids },
    cancelFrame: handle => { frames.delete(handle) },
    setTimeout: (run, delay) => { timers.set(++ids, { at: now + delay, run }); return ids },
    clearTimeout: handle => { timers.delete(handle) },
    afterWork: callback => { work.push(callback) },
  }
  return {
    clock,
    /** Runs the frame that is due, then the work it left behind, which takes `busy` milliseconds. */
    frame(busy = 0) {
      const due = [...frames.values()]
      frames.clear()
      for (const run of due) run()
      now += busy
      const after = work
      work = []
      for (const run of after) run()
    },
    /** Lets time pass with nothing to do, firing the timers that come due. */
    idle(ms: number) {
      now += ms
      for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.run() }
    },
    waitingFrames: () => frames.size,
  }
}

test("a draw that cost little is followed by the next frame, and a costly one by as long a pause as its work took", () => {
  const main = pacingClock()
  const frames = pacedFrames(main.clock)
  let draws = 0
  const draw = () => { draws++ }

  // Half a millisecond of work each: a draw in every frame, as without pacing.
  for (let frame = 1; frame <= 4; frame++) {
    frames.request(draw)
    main.idle(16)
    main.frame(0.5)
    assert.equal(draws, frame)
  }
  main.idle(16)
  main.frame()

  // Sixty milliseconds to render, ten idle, thirty to paint: ninety of work, so ninety of rest before the next draw.
  frames.request(draw)
  main.frame(60)
  assert.equal(draws, 5)
  frames.request(draw)
  main.idle(10)
  main.frame(30)
  assert.equal(draws, 5, "the next draw waits while the last one is painted")
  main.idle(89)
  assert.equal(main.waitingFrames(), 0, "the pause is not over")
  main.idle(1)
  assert.equal(main.waitingFrames(), 1)
  main.frame()
  assert.equal(draws, 6)
})

test("a draw asked for before the last one's cost is known still waits out the pause", () => {
  const main = pacingClock()
  const frames = pacedFrames(main.clock)
  let draws = 0
  // More text is already waiting when the draw runs, so the next draw is asked for before this one is timed.
  frames.request(() => { draws++; frames.request(() => { draws++ }) })
  main.frame(60)
  assert.equal(draws, 1)
  main.frame(30)
  assert.equal(draws, 1, "its frame came, and the pause sent it back to wait")
  main.idle(89)
  assert.equal(main.waitingFrames(), 0)
  main.idle(1)
  main.frame()
  assert.equal(draws, 2)
})

test("one slow draw holds the next back a quarter of a second at most, and a cancelled draw never runs", () => {
  const main = pacingClock()
  const frames = pacedFrames(main.clock)
  let draws = 0
  const draw = () => { draws++ }
  frames.request(draw)
  main.frame(4000)
  main.frame(1000)
  frames.request(draw)
  main.idle(249)
  assert.equal(main.waitingFrames(), 0)
  main.idle(1)
  main.frame()
  assert.equal(draws, 2)
  main.frame()
  main.idle(1000)

  // Cancelled while it waits out the pause, and while it waits for its frame.
  frames.request(draw)
  main.frame(100)
  assert.equal(draws, 3)
  const paused = frames.request(draw)
  frames.cancel(paused)
  main.frame(100)
  main.idle(1000)
  const due = frames.request(draw)
  frames.cancel(due)
  main.frame()
  main.idle(1000)
  main.frame()
  assert.equal(draws, 3)
  // The pacing carries on afterwards.
  frames.request(draw)
  main.frame()
  assert.equal(draws, 4)
})
