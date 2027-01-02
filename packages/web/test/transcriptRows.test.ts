import assert from "node:assert/strict"
import test from "node:test"
import type { SessionEvent } from "@moyai/shared"
import { createSessionTimeline } from "../src/components/sessionTimeline"
import { slackTimeline } from "../src/components/slackTimeline"
import { firstKeptRow, hasOtherSpeakers, stoppedReplies, transcriptRows } from "../src/components/transcriptRows"
import { nextStep } from "../src/components/historySteps"

let seq = 0
function event(kind: SessionEvent["kind"], payload: SessionEvent["payload"], at: number, runId: string | null = "run"): SessionEvent {
  return { id: `e${++seq}`, seq, sessionId: "session", runId, kind, payload, createdAt: new Date(at * 1000).toISOString() }
}
const prompt = (at: number, runId?: string | null) => event("user_message", { text: "fix it" }, at, runId)
const running = (at: number, runId?: string) => event("status", { status: "running" }, at, runId)
const say = (text: string, at: number, runId?: string | null) => event("assistant_segment", { text }, at, runId)
const tool = (at: number, runId?: string | null) => event("tool_call", { callId: `c${seq}`, name: "Read" }, at, runId)
const answer = (at: number, runId?: string | null) => event("assistant_message", { text: "Done." }, at, runId)

function rows(events: SessionEvent[], options: { shared?: boolean; activeRunId?: string; headings?: boolean } = {}) {
  return transcriptRows(createSessionTimeline(events).snapshot(), { shared: false, ...options })
}
const shape = (list: ReturnType<typeof rows>): unknown[] => list.map(row =>
  row.kind === "work" ? { work: row.items.map(item => item.kind) } : row.kind === "message" ? row.event.kind : row.kind)

test("an answered turn folds its steps and keeps the answer and shared images in view", () => {
  const list = rows([prompt(0), running(5), say("Looking.", 6), tool(7),
    event("generated_image", { name: `image-${"a".repeat(36)}.png` }, 8), tool(9), answer(139)])
  const work = list.find(row => row.kind === "work")
  assert.deepEqual(work && [work.startedAt, work.endedAt].map(at => Date.parse(at!) / 1000), [5, 139])
  assert.deepEqual(work?.items.map(item => item.kind), ["message", "activity", "activity"])
  assert.equal(shape(list).at(-1), "assistant_message")
})

test("a turn without steps, or one that failed or stopped, has nothing folded", () => {
  assert.deepEqual(shape(rows([prompt(0), running(1), answer(2)])), ["user_message", "assistant_message"])
  for (const end of [event("error", { message: "Failed" }, 9), event("status", { status: "interrupted" }, 9)]) {
    const list = rows([prompt(0), running(1), say("Partial.", 2), tool(3), end], { activeRunId: "run" })
    assert.deepEqual(shape(list), ["user_message", "assistant_segment", "activity", end.kind])
  }
})

test("a turn that ended without an answer offers its last reply instead", () => {
  const first = say("Looking.", 2), final = say("Found it.", 4)
  const working = [prompt(0), running(1), first, tool(3), final]
  const replies = (events: SessionEvent[]) => [...stoppedReplies(createSessionTimeline(events).snapshot())]
  for (const end of [event("status", { status: "interrupted" }, 5), event("error", { message: "Failed" }, 5)]) {
    assert.deepEqual(replies([...working, end]), [final.id])
    assert.deepEqual(replies([...working, end, prompt(6, "next"), running(7, "next"), say("Next.", 8, "next")]), [final.id], "the next turn changes nothing")
  }
  assert.deepEqual(replies([...working, tool(5)]), [], "a working turn has no final reply yet")
  assert.deepEqual(replies([...working, answer(6)]), [], "an answered turn has its answer")
  const copied = say("Copied.", 1, null), later = say("Later.", 5, null)
  assert.deepEqual(replies([prompt(0, null), copied, prompt(2, null), say("Step.", 3, null), answer(4, null), prompt(4, null), later]),
    [copied.id, later.id], "copied turns are split by their prompts")
  assert.deepEqual(replies([prompt(0, null), say("Step.", 1, null), event("user_message", { text: "also this", steered: true }, 2, null), answer(3, null)]),
    [], "a steer stays in its turn")
})

test("a running turn keeps its steps open under a clock, and only the last part of a steered turn is timed", () => {
  const events = [prompt(0), running(1), say("Looking.", 2), tool(3), event("user_message", { text: "also this", steered: true }, 4), tool(5)]
  assert.deepEqual(shape(rows(events, { activeRunId: "run" })),
    ["user_message", "assistant_segment", "activity", "user_message", { work: [] }, "activity"])
  const done = rows([...events, answer(11)]).filter(row => row.kind === "work")
  assert.deepEqual(done.map(row => [row.items.length, row.endedAt && Date.parse(row.endedAt) / 1000]), [[2, undefined], [1, 11]])
})

test("back to back turns fold separately, and a finished one does not fold the one still running", () => {
  const events = [prompt(0, "a"), running(1, "a"), tool(2, "a"), answer(3, "a"), running(4, "b"), tool(5, "b")]
  assert.deepEqual(shape(rows(events, { activeRunId: "b" })),
    ["user_message", { work: ["activity"] }, "assistant_message", { work: [] }, "activity"])
})

test("copied turns without a run fold without a time", () => {
  const list = rows([prompt(0, null), tool(1, null), answer(2, null), prompt(3, null), tool(4, null)])
  assert.deepEqual(shape(list), ["user_message", { work: ["activity"] }, "assistant_message", "user_message", "activity"])
  assert.equal(list.find(row => row.kind === "work")?.endedAt, undefined)
  const copied = [prompt(0, null), say("Looking.", 1, null), tool(2, null), answer(3, null)]
  for (const { payload } of copied) payload.sourceRunId = "original"
  assert.deepEqual(shape(rows(copied)), ["user_message", { work: ["message", "activity"] }, "assistant_message"])
})

test("shared threads name Moyai once each time it starts speaking", () => {
  const list = rows([prompt(0, "a"), running(1, "a"), tool(2, "a"), answer(3, "a"), prompt(4, "b"), answer(5, "b")], { shared: true })
  assert.deepEqual(shape(list), ["user_message", { work: ["activity"] }, "assistant_message", "user_message", "byline", "assistant_message"])
  assert.equal(list.find(row => row.kind === "work")?.byline, true)
})

test("a Slack thread that has not loaded is shared only when two people wrote in it", () => {
  const from = (senderId: string, ts: string) => event("user_message", { text: "hi", source: { kind: "slack", channel: "C1", ts, senderId } }, Number(ts))
  const shared = (events: SessionEvent[]) => hasOtherSpeakers(createSessionTimeline(slackTimeline(events)).snapshot().items)
  assert.equal(shared([from("U2", "1"), from("U2", "2")]), false)
  assert.equal(shared([from("U2", "1"), from("U3", "2")]), true)
})

test("a timeline's rows are read for other speakers once, and only as far as the first one", () => {
  const slack = (mine: boolean, at: number) => event("user_message", { text: "hi", slack: { mine, senderId: mine ? "U1" : "U2" } }, at)
  const { items } = createSessionTimeline([slack(true, 1), slack(false, 2), ...Array.from({ length: 50 }, (_, i) => slack(true, 3 + i))]).snapshot()
  let reads = 0
  // The transcript asks again on every draw, with the same rows until the timeline changes.
  const rows = new Proxy(items, { get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key)) reads++
    return Reflect.get(target, key, receiver) as unknown
  } })
  assert.equal(hasOtherSpeakers(rows), true)
  assert.equal(hasOtherSpeakers(rows), true)
  assert.equal(reads, 2)
  assert.equal(hasOtherSpeakers(items.slice(0, 1)), false)
})

test("a bot chat heads each reply with its time, so scheduled runs in a row stay apart", () => {
  const day = 86_400
  const wake = (at: number, runId: string, scheduled = true) => event("user_message", { text: "Audit", automatic: true, ...(scheduled && { scheduled }) }, at, runId)
  const list = rows([prompt(day, "a"), running(day + 1, "a"), tool(day + 2, "a"), answer(day + 9, "a"),
    wake(day + 60, "b"), running(day + 60, "b"), answer(day + 70, "b"),
    wake(3 * day, "c"), running(3 * day, "c"), answer(3 * day + 5, "c"),
    wake(3 * day + 60, "d", false), running(3 * day + 60, "d"), answer(3 * day + 65, "d")], { headings: true })
  assert.deepEqual(shape(list), ["heading", "user_message", "heading", { work: ["activity"] }, "assistant_message",
    "heading", "assistant_message", "heading", "assistant_message", "heading", "assistant_message"])
  assert.deepEqual(list.flatMap(row => row.kind === "heading" ? [[Date.parse(row.at) / 1000, row.newDay, row.prompt, row.scheduled]] : []), [
    [day, true, true, false], [day + 1, false, false, false], [day + 60, false, false, true], [3 * day, true, false, true], [3 * day + 60, false, false, false]])
})

test("the rest of a steered turn is headed after the steer, and a second prompt that day needs no label", () => {
  const list = rows([prompt(0), running(1), say("Looking.", 2), event("user_message", { text: "also this", steered: true }, 4), answer(9)], { headings: true })
  assert.deepEqual(list.flatMap(row => row.kind === "heading" ? [Date.parse(row.at) / 1000] : []), [0, 1, 4])
})

test("history steps double while the page keeps up, stop at a ceiling, and shrink after a slow one", () => {
  // The first draw holds the latest three rows. Laid out quickly or not, the step after it adds six.
  assert.equal(nextStep(3, 1), 6)
  assert.equal(nextStep(3, 400), 6)
  assert.deepEqual([6, 12, 24, 24].map(rows => nextStep(rows, 5)), [12, 24, 24, 24])
  // A step that took twice the time allowed is followed by one half its size, and never by fewer than six rows.
  assert.equal(nextStep(24, 120), 12)
  assert.equal(nextStep(24, 90), 16)
  assert.equal(nextStep(6, 500), 6)
  // A clock too coarse to time the step counts as keeping up.
  assert.equal(nextStep(12, 0), 24)
})

test("history that lands above keeps every row already drawn, also one that reads differently with its start loaded", () => {
  // Four answered turns with steps. The conversation opened on the last two, cut inside the third turn's steps.
  const turn = (n: number) => [prompt(n * 10, `r${n}`), running(n * 10 + 1, `r${n}`), tool(n * 10 + 2, `r${n}`), tool(n * 10 + 3, `r${n}`), answer(n * 10 + 4, `r${n}`)]
  const all = [1, 2, 3, 4].flatMap(turn)
  const whole = rows(all)
  const latest = rows(all.slice(13))
  const key = (row: (typeof whole)[number]) => row.kind === "message" ? row.event.id : `${row.kind} ${row.id}`
  assert.deepEqual(shape(latest), [{ work: ["activity"] }, "assistant_message", "user_message", { work: ["activity"] }, "assistant_message"])
  // The cut turn's steps are another row once its first tool call has loaded. That row is drawn in their place.
  assert.notEqual(key(latest[0]), key(whole[7]))
  assert.equal(firstKeptRow(latest, whole, key), 7)
  assert.deepEqual(whole.slice(8).map(key), latest.slice(1).map(key))
  // Rows that all stayed the same start at the first of them, and rows that are all gone say so.
  assert.equal(firstKeptRow(latest.slice(1), whole, key), 8)
  assert.equal(firstKeptRow(whole, whole, key), 0)
  assert.equal(firstKeptRow([latest[0]], whole, key), -1)
})
