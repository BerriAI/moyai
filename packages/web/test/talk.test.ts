import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { it } from "node:test"
import { TALK_SEND, TALK_STOP, type SessionEvent } from "@moyai/shared"
import { sessionTimeline } from "../src/components/sessionTimeline"
import { finishedTurns, latestAnswer, talkActions, talkAnswer, talkNote, talkReplies, unheardTurns } from "../src/components/talkEvents"

const call = (name: string, args: string, call_id = "call-1") =>
  ({ type: "response.done", response: { output: [{ type: "function_call", name, arguments: args, call_id }] } })

/** A message as the model receives it. */
const sent = (message: object) => JSON.parse(JSON.stringify(message)) as { item: { role: string; output: string; content: Array<{ text: string }> } }

it("follows who is speaking and what is being said", () => {
  assert.deepEqual(talkActions({ type: "output_audio_buffer.started" }), [{ type: "phase", phase: "speaking" }])
  assert.deepEqual(talkActions({ type: "output_audio_buffer.stopped" }), [{ type: "phase", phase: "listening" }])
  assert.deepEqual(talkActions({ type: "response.created" }), [{ type: "caption", text: "", reset: true }])
  assert.deepEqual(talkActions({ type: "response.output_audio_transcript.delta", delta: "On it." }), [{ type: "caption", text: "On it." }])
  assert.deepEqual(talkActions({ type: "error", error: { message: "No audio" } }), [{ type: "error", message: "No audio" }])
  for (const ignored of [null, "text", [], { type: "session.updated" }, { type: "response.done" }]) assert.deepEqual(talkActions(ignored), [])
})

it("turns a spoken request into a message for the agent, and a stop into a stop", () => {
  assert.deepEqual(talkActions(call(TALK_SEND, JSON.stringify({ message: " run the auth tests " }))),
    [{ type: "send", callId: "call-1", message: "run the auth tests" }])
  assert.deepEqual(talkActions(call(TALK_STOP, "{}")), [{ type: "stop", callId: "call-1" }])
})

it("answers a call it cannot act on instead of leaving the voice waiting", () => {
  for (const args of ["not json", "{}", JSON.stringify({ message: "  " }), JSON.stringify({ message: 4 })]) {
    const [action] = talkActions(call(TALK_SEND, args))
    assert.equal(action.type, "reply")
  }
  assert.deepEqual(talkActions(call("delete_repo", "{}")), [{ type: "reply", callId: "call-1", output: "There is no such tool." }])
})

it("hands an answer back as news, and answers a call aloud or quietly", () => {
  const [note, speak] = talkAnswer("All 12 tests pass.")
  assert.equal(sent(note).item.role, "system")
  assert.ok(sent(note).item.content[0].text.endsWith("All 12 tests pass."))
  assert.deepEqual(speak, { type: "response.create" })
  const long = sent(talkAnswer("x".repeat(9000))[0]).item.content[0].text
  assert.ok(long.length < 6200 && long.endsWith("[The rest is on screen.]"))
  assert.equal(talkNote("context").length, 1)
  const output = { type: "conversation.item.create", item: { type: "function_call_output", call_id: "call-1", output: "Stopped." } }
  assert.deepEqual(talkReplies([{ callId: "call-1", output: "Stopped." }]), [output, { type: "response.create" }])
  assert.deepEqual(talkReplies([{ callId: "call-1", output: "Stopped." }], false), [output])
  assert.deepEqual(talkReplies([]), [])
})

it("reads out only finished answers and failures", () => {
  const event = (seq: number, kind: SessionEvent["kind"], text: string): SessionEvent => ({
    id: `event-${seq}`, sessionId: "session", runId: "run", seq, kind, payload: { text }, createdAt: new Date(seq * 1000).toISOString(),
  })
  const asked = [event(1, "user_message", "run the tests")]
  assert.equal(latestAnswer(sessionTimeline(asked)), undefined)
  const streaming = [...asked, event(2, "assistant_delta", "Running")]
  assert.equal(latestAnswer(sessionTimeline(streaming)), undefined)
  const done = [...streaming, event(3, "assistant_message", "All 12 tests pass.")]
  assert.equal(latestAnswer(sessionTimeline(done))?.text, "All 12 tests pass.")
  const failed = [...done, event(4, "user_message", "again"), event(5, "error", "The sandbox is gone.")]
  assert.equal(latestAnswer(sessionTimeline(failed))?.text, "The sandbox is gone.")
})

it("hands over every turn that ended since the last one heard, in order", () => {
  const turns = [{ id: "a", text: "one" }, { id: "b", text: "", stopped: true }, { id: "c", text: "three" }]
  assert.deepEqual(unheardTurns(turns), turns)
  assert.deepEqual(unheardTurns(turns, "a").map(turn => turn.id), ["b", "c"])
  assert.deepEqual(unheardTurns(turns, "c"), [])
  // A cursor that is no longer listed must not replay the whole session.
  assert.deepEqual(unheardTurns(turns, "gone").map(turn => turn.id), ["c"])
  assert.deepEqual(unheardTurns([], "gone"), [])
})

it("counts a stopped turn as ended without reading it out", () => {
  const event = (seq: number, kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent => ({
    id: `event-${seq}`, sessionId: "session", runId: "run", seq, kind, payload, createdAt: new Date(seq * 1000).toISOString(),
  })
  const items = sessionTimeline([
    event(1, "user_message", { text: "run the tests" }), event(2, "assistant_message", { text: "All pass." }),
    event(3, "user_message", { text: "write an essay" }), event(4, "status", { status: "interrupted", text: "Run interrupted by user" }),
  ])
  assert.deepEqual(finishedTurns(items).map(turn => [turn.id, Boolean(turn.stopped)]), [["event-2", false], ["event-4", true]])
  assert.equal(latestAnswer(items)?.text, "All pass.")
})

it("reads out the whole of an answer that is shown in several rows", () => {
  const event = (seq: number, kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent => ({
    id: `event-${seq}`, sessionId: "session", runId: "run", seq, kind, payload, createdAt: new Date(seq * 1000).toISOString(),
  })
  const items = sessionTimeline([
    event(1, "user_message", { text: "fix the test and run it" }),
    event(2, "assistant_message", { text: "I fixed the test.\n\nIt passes now.", segments: ["I fixed the test.", "It passes now."] }),
  ])
  assert.equal(latestAnswer(items)?.text, "I fixed the test.\n\nIt passes now.")
})

it("reads out an answer as the session shows it, not as the finished event stored it", () => {
  const event = (seq: number, kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent => ({
    id: `event-${seq}`, sessionId: "session", runId: "run", seq, kind, payload, createdAt: new Date(seq * 1000).toISOString(),
  })
  const items = sessionTimeline([
    event(1, "user_message", { text: "run the tests" }),
    event(2, "assistant_delta", { text: "Running them now." }),
    event(3, "tool_call", { name: "Run", callId: "a" }),
    event(4, "tool_result", { callId: "a" }),
    event(5, "assistant_delta", { text: "All pass." }),
    event(6, "assistant_message", { text: "Running them now.All pass." }),
    event(7, "user_message", { text: "and the linter" }),
    event(8, "assistant_message", { text: "Clean." }),
  ])
  assert.deepEqual(finishedTurns(items).map(turn => turn.text), ["Running them now.\n\nAll pass.", "Clean."])
})

it("keeps the start of an answer when a direction arrives partway, and never carries rows into another run", () => {
  const event = (seq: number, runId: string, kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent => ({
    id: `event-${seq}`, sessionId: "session", runId, seq, kind, payload, createdAt: new Date(seq * 1000).toISOString(),
  })
  const items = sessionTimeline([
    event(1, "one", "user_message", { text: "run the tests" }),
    event(2, "one", "assistant_segment", { text: "The unit tests pass." }),
    event(3, "one", "user_message", { text: "and the linter?" }),
    event(4, "one", "assistant_message", { text: "The linter is clean too." }),
    // This run ends on an empty answer, so its progress is never read out.
    event(5, "two", "assistant_segment", { text: "Looking." }),
    event(6, "two", "assistant_message", { text: "" }),
    event(7, "three", "assistant_message", { text: "Done." }),
  ])
  assert.deepEqual(finishedTurns(items).map(turn => turn.text), ["The unit tests pass.\n\nThe linter is clean too.", "Done."])
})

it("keeps the turns of a copied session apart", () => {
  const event = (seq: number, sourceRunId: string, kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent => ({
    id: `event-${seq}`, sessionId: "session", runId: null, seq, kind, payload: { ...payload, sourceRunId }, createdAt: new Date(seq * 1000).toISOString(),
  })
  const items = sessionTimeline([
    event(1, "one", "assistant_segment", { text: "Looking." }),
    event(2, "one", "assistant_message", { text: "" }),
    event(3, "two", "assistant_message", { text: "Done." }),
  ])
  assert.deepEqual(finishedTurns(items).map(turn => turn.text), ["Done."])
})

it("shows the orb blue from the first frame, whatever the call is doing", () => {
  const css = readFileSync(new URL("../src/components/talk.css", import.meta.url), "utf8").replace(/\/\*[^]*?\*\//g, "")
  // Nothing may hide or grey the orb while the call connects: no fade in, no dimming, no look tied to a phase that ends.
  assert.doesNotMatch(css, /data-phase=connecting/)
  for (const [, selector, body] of css.matchAll(/([^{}]*\.talk-(?:stage|orb)[^{}]*)\{([^{}]*)\}/g)) {
    if (/::(?:before|after)/.test(selector)) continue
    assert.doesNotMatch(body, /opacity|saturate|grayscale/, selector.trim())
  }
  for (const [, name, frames] of css.matchAll(/@keyframes ([\w-]+) \{((?:[^{}]*\{[^{}]*\})*)/g)) {
    assert.doesNotMatch(frames, /opacity|filter/, name)
  }
})

it("puts the orb at the middle of a phone screen on Home and in a session", () => {
  const css = readFileSync(new URL("../src/components/talk.css", import.meta.url), "utf8")
  const block = (query: string) => css.split(`@media ${query} {`)[1]?.split("\n}")[0] ?? ""
  const phone = block("(max-width: 720px)"), session = block("(max-width: 720px) and (min-height: 480px)")
  // The space above the orb is half the screen less half the orb, and it is the part that shrinks on a short screen.
  const spacer = /\.talk-stage(?:\[data-size=small\])?::before \{[^}]*flex: 0 \d+ calc\(50dvh - [^;]*var\(--orb\) \/ 2/
  assert.match(phone, spacer)
  assert.match(session, spacer)
  // Home is a column on a phone, where `align-self: end` would push the orb to the right edge.
  assert.match(phone, /\.home-content > \.talk-stage \{[^}]*align-self: stretch/)
  // In a session the call takes the transcript's place, except while an approval is on screen, waiting or just handled.
  // SessionView leaves its mark off the chat then, and every rule keys on the mark.
  const rules = [...session.matchAll(/\n\s*([^{}\n]+) \{/g)].map(match => match[1])
  assert.ok(rules.length >= 4)
  for (const rule of rules) assert.match(rule, /^(?:\.workspace > )?\.chat\[data-talking\][ >]/, rule)
})
