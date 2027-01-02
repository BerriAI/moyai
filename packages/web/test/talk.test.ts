import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { it } from "node:test"
import { TALK_SEND, TALK_STOP, type SessionEvent } from "@moyai/shared"
import { createSessionTimeline, sessionTimeline } from "../src/components/sessionTimeline"
import { finishedTurns, latestAnswer, talkActions, talkBatches, talkAnswer, talkNote, talkReplies, talkSaid, talkSent, talkSettled, talkUnheard, turnsSince, unheardTurns, type Said } from "../src/components/talkEvents"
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

it("never reads out history that loads during a call", () => {
  const event = (seq: number, kind: SessionEvent["kind"], text: string): SessionEvent => ({
    id: `event-${seq}`, sessionId: "session", runId: `run-${Math.ceil(seq / 2)}`, seq, kind, payload: { text }, createdAt: new Date(seq * 1000).toISOString(),
  })
  const all = [1, 2, 3].flatMap(turn => [event(turn * 2 - 1, "user_message", "again"), event(turn * 2, "assistant_message", `Answer ${turn}.`)])
  // The call began on the latest events, which held no finished turn, so nothing had been heard yet.
  const since = 5
  assert.deepEqual(turnsSince(sessionTimeline(all.slice(4, 5)), since), [])
  // The earlier turns arrive, then the running one ends: only that one is news.
  assert.deepEqual(turnsSince(sessionTimeline(all.slice(0, 5)), since), [])
  assert.deepEqual(turnsSince(sessionTimeline(all), since).map(turn => [turn.text, turn.seq]), [["Answer 3.", 6]])
  assert.deepEqual(turnsSince(sessionTimeline(all), 0).map(({ seq: _seq, ...turn }) => turn), finishedTurns(sessionTimeline(all)))
  // Two turns that end before the call can say anything are both told, in order.
  const more = [...all, event(7, "user_message", "again"), event(8, "assistant_message", "Answer 4.")]
  assert.deepEqual(turnsSince(sessionTimeline(more), since).map(turn => turn.text), ["Answer 3.", "Answer 4."])
  // A reply told while only its end had loaded is the same turn once its start arrives, though its row is another.
  const streamed = [event(9, "user_message", "again"), event(10, "assistant_delta", "Answer "), event(11, "assistant_delta", "5."), event(12, "assistant_message", "Answer 5.")]
    .map(part => ({ ...part, runId: "run-streamed" }))
  const [cut] = turnsSince(sessionTimeline(streamed.slice(2)), 8)
  const [whole] = turnsSince(sessionTimeline([...more, ...streamed]), 8)
  assert.deepEqual([cut.text, cut.seq, whole.text, whole.seq, cut.id === whole.id], ["Answer 5.", 12, "Answer 5.", 12, false])
  assert.deepEqual(turnsSince(sessionTimeline([...more, ...streamed]), cut.seq), [])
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
const begun = (id = "r1") => ({ type: "response.created", response: { id } })
const voice = (item_id: string, delta: string, response_id = "r1") => ({ type: "response.output_audio_transcript.delta", item_id, delta, response_id })
const replied = (id = "r1", output: object[] = []) => ({ type: "response.done", response: { id, output } })
const send = { type: "function_call", name: TALK_SEND, arguments: JSON.stringify({ message: "Run the auth tests" }), call_id: "c1" }
const kept = (said: Said[], all = false) => talkSettled(said, all).turns.map(turn => turn.text)

it("keeps a call's turns in the order they were said, though the person's words are written down late", () => {
  // The voice has answered in full before the words it answers are ready.
  const said = hear([committed("u1"), begun(), voice("a1", "I pass "), voice("a1", "requests on."), replied(), heard("u1", " What can you do? ")])
  assert.deepEqual(talkSettled(said), { rest: [], turns: [
    { id: "u1", role: "user", text: "What can you do?" }, { id: "a1", role: "assistant", text: "I pass requests on." }] })
})

it("holds a turn back until the ones before it are ready, and takes what there is when the call ends", () => {
  const said = hear([begun("r0"), voice("a0", "Hello.", "r0"), replied("r0"), committed("u1"), begun(), voice("a1", "Sure")])
  // The greeting is done. The person's words are not written down yet, so the reply after them waits too.
  const first = talkSettled(said)
  assert.deepEqual(first.turns, [{ id: "a0", role: "assistant", text: "Hello." }])
  assert.deepEqual(first.rest.map(turn => turn.id), ["u1", "a1"])
  assert.deepEqual(kept(first.rest), [])
  // Hung up mid-reply: the half-said reply is kept, and the words that never arrived are not made up.
  assert.deepEqual(talkSettled(first.rest, true), { turns: [{ id: "a1", role: "assistant", text: "Sure" }], rest: [] })
  // Written down but not answered yet: it waits, since the reply may turn it into a request.
  const waiting = hear([heard("u1", "Run the tests")], first.rest)
  assert.deepEqual(kept(waiting), [])
  assert.deepEqual(kept(hear([replied()], waiting)), ["Run the tests", "Sure"])
})

it("does not keep a request twice: the message the agent was sent stands for the words that asked for it", () => {
  const said = hear([begun("r0"), voice("a0", "Hello.", "r0"), replied("r0"), committed("u1"), heard("u1", "Hi"), begun(), voice("a1", "Hi."), replied(),
    committed("u2"), begun("r2"), voice("a2", "On it.", "r2"), replied("r2", [send]), heard("u2", "Can you run the auth tests?")])
  // While the request is on its way nothing after it is kept, so the order holds whichever way it goes.
  assert.deepEqual(kept(said), ["Hello.", "Hi", "Hi."])
  assert.deepEqual(kept(talkSent(said, "c1", true)), ["Hello.", "Hi", "Hi.", "On it."])
  // A request that could not be sent is in the session as no message, so the words that asked for it stay.
  assert.deepEqual(kept(talkSent(said, "c1", false)), ["Hello.", "Hi", "Hi.", "Can you run the auth tests?", "On it."])
  // A call that ends while the request is on its way keeps what came before it. The request's words and the reply
  // to them wait for its answer, so the reply is never kept ahead of the words it answers.
  const over = talkSettled(said, true)
  assert.deepEqual(over.turns.map(turn => turn.text), ["Hello.", "Hi", "Hi."])
  assert.deepEqual(kept(talkSent(over.rest, "c1", false), true), ["Can you run the auth tests?", "On it."])
  assert.deepEqual(kept(talkSent(over.rest, "c1", true), true), ["On it."])
  // A call the model got wrong sends nothing, so the words stay.
  const refused = hear([committed("u1"), heard("u1", "Run it"), begun(), voice("a1", "Sorry?"), replied("r1", [{ ...send, arguments: "{}" }])])
  assert.deepEqual(kept(refused), ["Run it", "Sorry?"])
})

it("knows which reply answers words said over the voice, so an interruption that asks for work is kept once", () => {
  // The person cuts in while the first reply is still going. That reply ending says nothing about their new words.
  const cut = hear([committed("u1"), heard("u1", "How is it going?"), begun(), voice("a1", "It is still"), committed("u2"), replied(),
    heard("u2", "Stop, just fix the login bug")])
  assert.deepEqual(kept(cut), ["How is it going?", "It is still"])
  const sent = hear([begun("r2"), voice("a2", "On it.", "r2"), replied("r2", [send])], cut)
  assert.deepEqual(kept(talkSent(sent, "c1", true)), ["How is it going?", "It is still", "On it."])
})

it("drops silence, noise and a failed transcription instead of keeping an empty turn", () => {
  const said = hear([committed("u1"), committed("u1"), committed("u2"), committed("u3"), heard("u1", "  "),
    { type: "conversation.item.input_audio_transcription.failed", item_id: "u2" }, heard("u3", "Still there?"), heard("unknown", "Never committed"),
    begun(), voice("a1", ""), { type: "response.output_audio_transcript.done", item_id: "a2", transcript: "No deltas" }, replied()])
  assert.deepEqual(talkSettled(said).turns, [{ id: "u3", role: "user", text: "Still there?" }])
  // The final transcript replaces deltas that were cut off.
  const whole = hear([begun(), voice("a1", "All tes"), { type: "response.output_audio_transcript.done", item_id: "a1", transcript: "All tests pass." }, replied()])
  assert.deepEqual(kept(whole), ["All tests pass."])
})

it("knows when the person's last words are still being written down, so a call ended then can wait for them", () => {
  const said = hear([begun("r0"), voice("a0", "Hello.", "r0"), replied("r0"), committed("u1")])
  assert.equal(talkUnheard(said), true)
  // Ended now, the call would keep nothing of theirs. A moment later their words are there.
  assert.deepEqual(kept(said, true), ["Hello."])
  const written = hear([heard("u1", "Remind me to call Sam")], said)
  assert.equal(talkUnheard(written), false)
  assert.deepEqual(kept(written, true), ["Hello.", "Remind me to call Sam"])
})

it("counts the person as speaking from their first sound, so a call ended mid-sentence waits for the words", () => {
  const said = hear([{ type: "input_audio_buffer.speech_started", item_id: "u1" }])
  assert.equal(talkUnheard(said), true)
  // The same words are one turn, however many events announce them.
  const written = hear([committed("u1"), heard("u1", "One more thing")], said)
  assert.deepEqual(kept(written, true), ["One more thing"])
  // A reply that begins while they are still speaking, such as news of the agent's answer, is not their answer.
  // The reply after they finish is, so a request in it still stands for their words.
  const spoken = hear([begun("news"), voice("a1", "The tests pass.", "news"), replied("news"), committed("u1"), heard("u1", "Now fix the login bug"),
    begun("r2"), voice("a2", "On it.", "r2"), replied("r2", [send])], said)
  assert.deepEqual(kept(talkSent(spoken, "c1", true)), ["The tests pass.", "On it."])
  // A start that came to nothing does not hold the call back once the person speaks again.
  const again = hear([{ type: "input_audio_buffer.speech_started", item_id: "u2" }, committed("u2"), heard("u2", "Hello?"), begun(), voice("a1", "Hi."), replied()], said)
  assert.deepEqual(kept(again), ["Hello?", "Hi."])
})

it("ends only the reply that is over when a cut-off reply finishes after the next has begun", () => {
  // The person cuts in. The next reply starts, and only then does the first one report that it ended.
  const said = hear([committed("u1"), heard("u1", "How is it going?"), begun(), voice("a1", "It is still"), committed("u2"),
    begun("r2"), voice("a2", "Sure, ", "r2"), replied("r1")])
  // The new reply is still being spoken and the interruption is still being written down: neither is lost.
  assert.deepEqual(said.map(turn => [turn.id, turn.open]), [["u1", false], ["a1", false], ["u2", true], ["a2", true]])
  const done = hear([voice("a2", "stopping.", "r2"), heard("u2", "Stop, that is enough"), replied("r2")], said)
  assert.deepEqual(kept(done), ["How is it going?", "It is still", "Stop, that is enough", "Sure, stopping."])
})

it("splits what is saved into requests a closing page is allowed to send, keeping the order", () => {
  const turn = (id: number, text: string) => ({ id: `item-${id}`, role: "user" as const, text })
  assert.deepEqual(talkBatches([]), [])
  // Fifty of the longest turns are far more than one such request may carry.
  const long = Array.from({ length: 50 }, (_, index) => turn(index, "\u{1F600}".repeat(1000)))
  const batches = talkBatches(long)
  assert.ok(batches.length > 1)
  assert.deepEqual(batches.flat(), long)
  for (const batch of batches) assert.ok(new TextEncoder().encode(JSON.stringify({ turns: batch })).length < 64 * 1024)
  // Short turns are still counted, so a request never carries more than the server takes.
  assert.deepEqual(talkBatches(Array.from({ length: 120 }, (_, index) => turn(index, "Hi"))).map(batch => batch.length), [50, 50, 20])
})

it("gives up on words that are never written down, so they do not hold back the rest of the call", () => {
  const stuck = hear([committed("u1"), begun(), voice("a1", "Sorry?"), replied()])
  // One reply later they may still arrive.
  assert.deepEqual(kept(stuck), [])
  const later = hear([committed("u2"), heard("u2", "Run the tests"), begun("r2"), voice("a2", "Sure.", "r2"), replied("r2")], stuck)
  assert.deepEqual(kept(later), ["Sorry?", "Run the tests", "Sure."])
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

it("leaves the agent's answer whole when something is said while it is still being written", () => {
  const at = "2026-01-01T00:00:00.000Z"
  const run = (seq: number, kind: SessionEvent["kind"], payload: Record<string, unknown>): SessionEvent =>
    ({ id: `evt-${seq}`, sessionId: "s", runId: "run-1", seq, kind, payload, createdAt: at })
  const timeline = createSessionTimeline([
    run(1, "user_message", { text: "Fix the login bug" }), run(2, "assistant_delta", { text: "The fix is in place and " }),
    spokenEvent(3, "u1", "user", "How is it going?"), spokenEvent(4, "a1", "assistant", "Nearly there."),
    run(5, "assistant_delta", { text: "all tests pass." }), run(6, "assistant_message", { text: "The fix is in place and all tests pass." }),
  ]).snapshot()
  assert.deepEqual(transcriptRows(timeline, { shared: false }).map(row => row.kind === "message" ? row.text : row.kind),
    ["Fix the login bug", "The fix is in place and all tests pass.", "How is it going?", "Nearly there."])
  // And the voice reads out the whole answer, once.
  assert.deepEqual(finishedTurns(timeline.items).map(turn => turn.text), ["The fix is in place and all tests pass."])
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
  const rules = [...session.matchAll(/\n\s*([^{}\n]+) \{/g)].map(match => match[1])
  assert.ok(rules.length >= 4)
  for (const rule of rules) assert.match(rule, /:not\(:has\(\.approval-request, \.bot-approval-notice\)\)/, rule)
})
