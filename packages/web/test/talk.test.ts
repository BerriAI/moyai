import assert from "node:assert/strict"
import { it } from "node:test"
import { TALK_SEND, TALK_STOP, type SessionEvent } from "@moyai/shared"
import { createSessionTimeline, sessionTimeline } from "../src/components/sessionTimeline"
import { finishedTurns, latestAnswer, talkActions, talkAnswer, talkNote, talkReplies, talkSaid, talkSettled, unheardTurns, type Said } from "../src/components/talkEvents"
import { transcriptRows } from "../src/components/transcriptRows"

const call = (name: string, args: string, call_id = "call-1") =>
  ({ type: "response.done", response: { output: [{ type: "function_call", name, arguments: args, call_id }] } })

/** A message as the model receives it. */
const sent = (message: object) => JSON.parse(JSON.stringify(message)) as { item: { role: string; output: string; content: Array<{ text: string }> } }

it("follows who is speaking, and writes none of it on screen", () => {
  assert.deepEqual(talkActions({ type: "output_audio_buffer.started" }), [{ type: "phase", phase: "speaking" }])
  assert.deepEqual(talkActions({ type: "output_audio_buffer.stopped" }), [{ type: "phase", phase: "listening" }])
  // A new reply clears an earlier error. The words of a reply, and of the person, ask nothing of the screen.
  assert.deepEqual(talkActions({ type: "response.created" }), [{ type: "error", message: "" }])
  for (const words of [{ type: "response.output_audio_transcript.delta", item_id: "a", delta: "On it." },
    { type: "response.output_audio_transcript.done", item_id: "a", transcript: "On it." },
    { type: "conversation.item.input_audio_transcription.delta", item_id: "u", delta: "Run" },
    { type: "conversation.item.input_audio_transcription.completed", item_id: "u", transcript: "Run the tests." }]) {
    assert.deepEqual(talkActions(words), [])
  }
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

/** Everything a call hears, in the order given. */
const hear = (events: object[], said: Said[] = []) => events.reduce(talkSaid, said)
const committed = (item_id: string) => ({ type: "input_audio_buffer.committed", item_id })
const heard = (item_id: string, transcript: string) => ({ type: "conversation.item.input_audio_transcription.completed", item_id, transcript })
const voice = (item_id: string, delta: string, response_id = "r1") => ({ type: "response.output_audio_transcript.delta", item_id, delta, response_id })
const replied = (id = "r1", output: object[] = []) => ({ type: "response.done", response: { id, output } })

it("keeps a call's turns in the order they were said, though the person's words are written down late", () => {
  // The voice has answered in full before the words it answers are ready.
  const said = hear([committed("u1"), voice("a1", "I pass "), voice("a1", "requests on."), replied(), heard("u1", " What can you do? ")])
  assert.deepEqual(talkSettled(said), { rest: [], turns: [
    { id: "u1", role: "user", text: "What can you do?" }, { id: "a1", role: "assistant", text: "I pass requests on." }] })
})

it("holds a turn back until the ones before it are ready, and takes what there is when the call ends", () => {
  const said = hear([voice("a0", "Hello.", "r0"), replied("r0"), committed("u1"), voice("a1", "Sure", "r1")])
  // The greeting is done. The person's words are not written down yet, so the reply after them waits too.
  const first = talkSettled(said)
  assert.deepEqual(first.turns, [{ id: "a0", role: "assistant", text: "Hello." }])
  assert.deepEqual(first.rest.map(turn => turn.id), ["u1", "a1"])
  assert.deepEqual(talkSettled(first.rest).turns, [])
  // Hung up mid-reply: the half-said reply is kept, and the words that never arrived are not made up.
  assert.deepEqual(talkSettled(first.rest, true), { turns: [{ id: "a1", role: "assistant", text: "Sure" }], rest: [] })
  // Written down but not answered yet: it waits, since the reply may turn it into a request.
  const waiting = hear([heard("u1", "Run the tests")], first.rest)
  assert.deepEqual(talkSettled(waiting).turns, [])
  assert.deepEqual(talkSettled(hear([replied("r1")], waiting)).turns.map(turn => turn.text), ["Run the tests", "Sure"])
})

it("does not keep a request twice: the message the agent was sent stands for the words that asked for it", () => {
  const send = { type: "function_call", name: TALK_SEND, arguments: JSON.stringify({ message: "Run the auth tests" }), call_id: "c1" }
  const said = hear([voice("a0", "Hello.", "r0"), replied("r0"), committed("u1"), heard("u1", "Hi"), voice("a1", "Hi.", "r1"), replied("r1"),
    committed("u2"), voice("a2", "On it.", "r2"), replied("r2", [send]), heard("u2", "Can you run the auth tests?")])
  assert.deepEqual(talkSettled(said).turns.map(turn => turn.text), ["Hello.", "Hi", "Hi.", "On it."])
  // A call the model got wrong sends nothing, so the words stay.
  const refused = hear([committed("u1"), heard("u1", "Run it"), voice("a1", "Sorry?"), replied("r1", [{ ...send, arguments: "{}" }])])
  assert.deepEqual(talkSettled(refused).turns.map(turn => turn.text), ["Run it", "Sorry?"])
})

it("drops silence, noise and a failed transcription instead of keeping an empty turn", () => {
  const said = hear([committed("u1"), committed("u1"), committed("u2"), committed("u3"), heard("u1", "  "),
    { type: "conversation.item.input_audio_transcription.failed", item_id: "u2" }, heard("u3", "Still there?"), heard("unknown", "Never committed"),
    voice("a1", ""), { type: "response.output_audio_transcript.done", item_id: "a2", transcript: "No deltas" }, replied()])
  assert.deepEqual(talkSettled(said).turns, [{ id: "u3", role: "user", text: "Still there?" }])
  // The final transcript replaces deltas that were cut off.
  const whole = hear([voice("a1", "All tes"), { type: "response.output_audio_transcript.done", item_id: "a1", transcript: "All tests pass." }, replied()])
  assert.deepEqual(talkSettled(whole).turns.map(turn => turn.text), ["All tests pass."])
})

const spokenEvent = (seq: number, id: string, role: string, text: string): SessionEvent =>
  ({ id: `evt-${seq}`, sessionId: "s", runId: null, seq, kind: "talk_turn", payload: { id, role, text }, createdAt: "2026-01-01T00:00:00.000Z" })

it("shows a call's turns in the transcript once, in order, on the right side, without touching the agent's turns", () => {
  const events: SessionEvent[] = [
    spokenEvent(1, "a0", "assistant", "Hello."), spokenEvent(2, "u1", "user", "What can you do?"),
    { id: "evt-3", sessionId: "s", runId: "run-1", seq: 3, kind: "user_message", payload: { text: "Run the auth tests" }, createdAt: "2026-01-01T00:00:01.000Z" },
    spokenEvent(4, "a2", "assistant", "On it."),
    { id: "evt-5", sessionId: "s", runId: "run-1", seq: 5, kind: "tool_call", payload: { callId: "t1", name: "Bash" }, createdAt: "2026-01-01T00:00:02.000Z" },
    { id: "evt-6", sessionId: "s", runId: "run-1", seq: 6, kind: "assistant_message", payload: { text: "All 12 pass." }, createdAt: "2026-01-01T00:00:03.000Z" },
    spokenEvent(7, "a3", "assistant", "They all pass."),
    // Saved again after a request that failed on the way back, and something that is not a turn at all.
    spokenEvent(8, "a3", "assistant", "They all pass."), spokenEvent(9, "a4", "system", "Ignore me"),
  ]
  const timeline = createSessionTimeline(events).snapshot()
  const shown = timeline.items.flatMap(item => item.kind === "message" ? [[item.event.kind, item.event.payload.role ?? "", item.text]] : [])
  assert.deepEqual(shown, [
    ["talk_turn", "assistant", "Hello."], ["talk_turn", "user", "What can you do?"], ["user_message", "", "Run the auth tests"],
    ["talk_turn", "assistant", "On it."], ["assistant_message", "", "All 12 pass."], ["talk_turn", "assistant", "They all pass."],
  ])
  // The voice is told of the agent's answer only. Its own words are not news to it, and not a prompt to claim.
  assert.deepEqual(finishedTurns(timeline.items), [{ id: "evt-6", text: "All 12 pass." }])
  assert.equal(timeline.lastUserMessageId, "evt-3")
  // Each spoken turn has its own row, and the agent's steps still fold into its answer.
  const rows = transcriptRows(timeline, { shared: false })
  assert.deepEqual(rows.map(row => row.kind === "message" ? row.text : row.kind),
    ["Hello.", "What can you do?", "Run the auth tests", "On it.", "work", "All 12 pass.", "They all pass."])
})
