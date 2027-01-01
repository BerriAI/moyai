import assert from "node:assert/strict"
import { it } from "node:test"
import { TALK_SEND, TALK_STOP, type SessionEvent } from "@moyai/shared"
import { sessionTimeline } from "../src/components/sessionTimeline"
import { latestAnswer, talkActions, talkAnswer, talkNote, talkReplies } from "../src/components/talkEvents"

const call = (name: string, args: string, call_id = "call-1") =>
  ({ type: "response.done", response: { output: [{ type: "function_call", name, arguments: args, call_id }] } })

/** A message as the model receives it. */
const sent = (message: object) => JSON.parse(JSON.stringify(message)) as { item: { role: string; output: string } }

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

it("hands an answer back as the result of the request, or as news when it was typed", () => {
  assert.deepEqual(talkAnswer("All 12 tests pass.", "call-1"), [
    { type: "conversation.item.create", item: { type: "function_call_output", call_id: "call-1", output: "All 12 tests pass." } },
    { type: "response.create" },
  ])
  const [note, speak] = talkAnswer("All 12 tests pass.")
  assert.equal(sent(note).item.role, "system")
  assert.deepEqual(speak, { type: "response.create" })
  const { output } = sent(talkAnswer("x".repeat(9000), "call-1")[0]).item
  assert.ok(output.length < 6100 && output.endsWith("[The rest is on screen.]"))
  assert.equal(talkNote("context").length, 1)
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
