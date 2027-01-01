import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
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

// Browsers keep one list of what to restyle when any :has() changes its answer. A rule that styles an unnamed
// element after :has(), such as `.home:has(.talk-stage) .home-content > :not(.home-prompt)`, puts "everything" on
// that list, so opening a panel beside a conversation restyles every element of the conversation.
it("no rule styles an unnamed element after :has()", () => {
  const folders = ["../src/", "../src/components/"].map(folder => new URL(folder, import.meta.url))
  const sheets = folders.flatMap(folder => readdirSync(folder).filter(name => name.endsWith(".css")).map(name => new URL(name, folder)))
  assert.ok(sheets.some(sheet => sheet.pathname.endsWith("/talk.css")))
  const unnamed: string[] = []
  for (const sheet of sheets) {
    const css = readFileSync(sheet, "utf8").replace(/\/\*[^]*?\*\//g, "")
    for (const [, prelude] of css.matchAll(/([^{};]+)\{/g)) {
      if (prelude.trim().startsWith("@")) continue
      for (const selector of splitSelectors(prelude)) {
        const subject = afterHas(selector)
        if (subject !== undefined && !/[.#[]|(?:^|\s)[a-z]/i.test(lastCompound(subject))) unnamed.push(`${sheet.pathname.split("/").at(-1)}: ${selector.trim()}`)
      }
    }
  }
  assert.deepEqual(unnamed, [])
  const named = (selector: string) => { const subject = afterHas(selector); return subject === undefined || /[.#[]|(?:^|\s)[a-z]/i.test(lastCompound(subject)) }
  for (const selector of [".home:has(.talk-stage) .home-content > :not(.talk-stage, .home-prompt)", ".a:has(.b) *", ".a:has(.b) ~ :first-child",
    ":where(.home:has(.talk-stage)) .home-content > :not(.home-prompt)", ".a:has(> .b):hover + :not(.c)::before"]) assert.equal(named(selector), false, selector)
  for (const selector of [".a:has(.b)", ".a:has(.b) :is(h1, h2)", ".a:has(.b) > :where(li):not(.c)", ".a:not(:has(.b))", ".a:has(.b):not(:has(.c)) .d",
    ".a:has(~ .b > .c) + :is(.d, .e)", ".a:has(.b) [data-x]", ".a:has(.b) span:not(.c)"]) assert.equal(named(selector), true, selector)
})

/** Splits a selector list at its top-level commas. */
function splitSelectors(prelude: string) {
  const selectors: string[] = []
  let depth = 0, start = 0
  for (let at = 0; at < prelude.length; at++) {
    if (prelude[at] === "(") depth++
    else if (prelude[at] === ")") depth--
    else if (prelude[at] === "," && !depth) { selectors.push(prelude.slice(start, at)); start = at + 1 }
  }
  return [...selectors, prelude.slice(start)]
}

/** What follows the compound that holds a :has(), at any depth, when a combinator follows it. */
function afterHas(selector: string) {
  let depth = 0, inside = false, end = -1
  for (let at = 0; at < selector.length; at++) {
    if (selector[at] === "(") { if (selector.slice(0, at).endsWith(":has")) inside = true; depth++ }
    else if (selector[at] === ")") { depth--; if (!depth && inside) { end = at + 1; inside = false } }
  }
  if (end < 0) return undefined
  // The rest of the compound that holds :has() is not a later element.
  let rest = end
  for (let open = 0; rest < selector.length; rest++) {
    if (selector[rest] === "(") open++
    else if (selector[rest] === ")") open--
    else if (!open && /[\s>+~]/.test(selector[rest])) break
  }
  return selector.slice(rest).trim() ? selector.slice(rest) : undefined
}

/** The last compound selector, keeping what :is() and :where() hold and dropping what :not() holds. */
function lastCompound(selector: string) {
  let compound = "", depth = 0, negated = 0
  for (const char of selector.trim()) {
    if (char === "(") { depth++; if (!negated && compound.endsWith(":not")) negated = depth; compound += " "; continue }
    if (char === ")") { if (negated === depth) negated = 0; depth--; compound += " "; continue }
    if (negated) continue
    // A combinator outside every function starts the next compound.
    if (!depth && /[\s>+~]/.test(char)) { if (compound.trim()) compound = ""; continue }
    compound += depth && /[\s>+~,]/.test(char) ? " " : char
  }
  // Pseudo-classes and pseudo-elements name nothing: a class, an id, an attribute or a tag does.
  return compound.replace(/::?[a-z-]+/gi, " ")
}
