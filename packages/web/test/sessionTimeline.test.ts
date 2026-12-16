import assert from "node:assert/strict"
import test from "node:test"
import type { SessionEvent } from "@moyai/shared"
import { sessionTimeline, toolLabel } from "../src/components/sessionTimeline"

function event(kind: SessionEvent["kind"], payload: SessionEvent["payload"], runId: string | null = "run"): SessionEvent {
  return { id: crypto.randomUUID(), kind, payload, runId, sessionId: "sample", seq: 1, createdAt: new Date().toISOString() }
}

test("a generated image appears once between activity and the final response", () => {
  const name = `image-${crypto.randomUUID()}.png`
  const image = event("generated_image", { name })
  const result = sessionTimeline([
    event("tool_call", { callId: "a", name: "mcp__images__generate_image" }),
    image, event("generated_image", { name: "../private" }),
    event("tool_result", { callId: "a", output: "Saved image" }),
    event("assistant_message", { text: "Done" }),
  ])
  assert.deepEqual(result.map(entry => entry.kind), ["activity", "image", "message"])
  assert.deepEqual(result[1], { kind: "image", id: image.id, name, sessionId: image.sessionId })
  assert.equal(toolLabel("mcp__images__generate_image"), "Generate image")
  const linked = sessionTimeline([event("generated_image", { name, sourceSession: "original" }, null)])
  assert.ok(linked[0].kind === "image" && linked[0].sessionId === "original")
})

test("a long run stays in one row, including concurrent, repeated and failed tool calls", () => {
  const events: SessionEvent[] = []
  for (let i = 0; i < 100; i++) {
    events.push(event("tool_call", { name: "github_list_checks", callId: String(i), input: { scope: "private input" } }))
  }
  events.push(events[0])
  for (let i = 99; i >= 0; i--) {
    events.push(event("tool_result", { callId: String(i), isError: i === 34, output: "large result".repeat(2000) }))
  }
  const timeline = sessionTimeline(events)
  assert.equal(timeline.length, 1)
  const [activity] = timeline
  assert.ok(activity.kind === "activity")
  assert.equal(activity.tools.length, 100)
  assert.equal(activity.tools[34].state, "failed")
  assert.equal(activity.tools.filter(call => call.state === "done").length, 99)
  assert.doesNotMatch(JSON.stringify(activity), /private input|large result/)
})

test("progress folds when a new tool starts and the final answer appears once", () => {
  const events = [
    event("assistant_delta", { text: "Checking." }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("tool_result", { callId: "a" }),
    event("assistant_delta", { text: "Testing." }),
    event("tool_call", { name: "Run", callId: "b" }),
  ]
  const [progress, ...rest] = sessionTimeline(events)
  assert.ok(progress.kind === "activity")
  assert.deepEqual(progress.notes, ["Checking.", "Testing."])
  assert.deepEqual(rest, [])
  events.push(event("tool_result", { callId: "b" }), event("assistant_delta", { text: "All " }), event("assistant_delta", { text: "clear." }))
  const live = sessionTimeline(events)
  assert.equal(live.length, 2)
  assert.ok(live[1].kind === "message" && live[1].text === "All clear.")
  events.push(event("assistant_message", { text: "Checking.Testing.All clear.", usage: { thoughtTokens: 516, totalTokens: 15540 } }))
  const complete = sessionTimeline(events)
  assert.equal(complete.length, 2)
  assert.ok(complete[0].kind === "activity" && complete[0].finished)
  assert.equal(complete[0].reasoningTokens, 516)
  assert.ok(complete[1].kind === "message" && complete[1].text === "All clear.")
})

test("late results and duplicate calls leave the streamed answer visible", () => {
  const events = [
    event("assistant_delta", { text: "Checking." }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("tool_call", { name: "Search", callId: "b" }),
    event("tool_result", { callId: "b" }),
    event("assistant_delta", { text: "The answer" }),
    event("tool_result", { callId: "a" }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("assistant_delta", { text: " is ready." }),
  ]
  for (const end of [6, 7, 8]) {
    const live = sessionTimeline(events.slice(0, end))
    assert.equal(live.length, 2)
    assert.ok(live[0].kind === "activity" && live[0].tools.length === 2)
    assert.deepEqual(live[0].notes, ["Checking."])
    assert.ok(live[1].kind === "message")
    assert.equal(live[1].text, end < 8 ? "The answer" : "The answer is ready.")
  }
  const complete = sessionTimeline([...events, event("assistant_message", { text: "Checking.The answer is ready." })])
  assert.equal(complete.length, 2)
  assert.ok(complete[0].kind === "activity" && complete[0].finished)
  assert.deepEqual(complete[0].notes, ["Checking."])
  assert.ok(complete[1].kind === "message" && complete[1].text === "The answer is ready.")
})

test("an independently composed final answer wins, even with incomplete deltas", () => {
  const result = sessionTimeline([
    event("assistant_delta", { text: "Checking." }),
    event("tool_call", { name: "Test", callId: "a" }),
    event("assistant_delta", { text: "A partial " }),
    event("assistant_message", { text: "Checking. A complete answer." }),
  ])
  assert.ok(result[1].kind === "message" && result[1].text === "Checking. A complete answer.")
  assert.equal(result.length, 2)
})

test("runner notices stay visible without ending a turn or exposing result data", () => {
  const warning = "Adapter unavailable. Routing via LiteLLM gateway."
  const events = [
    event("status", { message: warning }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("status", { message: "Could not finish the screen recording." }),
    event("status", { message: " " }),
  ]
  const live = sessionTimeline(events)
  assert.equal(live.length, 3)
  assert.ok(live[0].kind === "message" && live[0].text === warning)
  assert.ok(live[1].kind === "activity" && !live[1].finished)
  assert.ok(live[2].kind === "message" && live[2].text === events[2].payload.message)

  events.push(event("tool_result", { callId: "a", output: "raw" }), event("assistant_message", { text: "Done" }))
  const complete = sessionTimeline(events)
  assert.equal(complete.length, 4)
  assert.ok(complete[0].kind === "message" && complete[0].text === warning)
  assert.ok(complete[1].kind === "activity" && complete[1].finished)
  assert.ok(complete[3].kind === "message" && complete[3].text === "Done")
})

test("reused tool IDs and interruptions stay scoped to the original turn", () => {
  const result = sessionTimeline([
    event("tool_call", { name: "Test", callId: "a" }),
    event("status", { status: "interrupted", message: "Stopped" }),
    event("tool_call", { name: "Read", callId: "a" }, "next"),
    event("tool_result", { callId: "a" }, "next"),
  ])
  assert.ok(result[0].kind === "activity" && result[0].finished && result[0].tools[0].state === "pending")
  assert.ok(result[1].kind === "message" && result[1].text === "Stopped")
  assert.ok(result[2].kind === "activity" && result[2].tools[0].state === "done")
})

test("switched agent history separates copied turns with null run IDs and reused call IDs", () => {
  const result = sessionTimeline([
    event("user_message", { text: "First" }, null),
    event("tool_call", { callId: "a", name: "Read" }, null),
    event("tool_result", { callId: "a" }, null),
    event("assistant_message", { text: "One", usage: { thoughtTokens: 15 } }, null),
    event("user_message", { text: "Second" }, null),
    event("tool_call", { callId: "a", name: "Search" }, null),
    event("tool_result", { callId: "a", isError: true }, null),
    event("assistant_message", { text: "Two", usage: { thoughtTokens: 32 } }, null),
    event("status", { message: "Switched agent" }, null),
    event("tool_call", { callId: "a", name: "Test" }),
  ])
  const activities = result.filter(item => item.kind === "activity")
  assert.deepEqual(activities.map(a => [a.tools, a.reasoningTokens, a.finished]), [
    [[{ name: "Read", state: "done" }], 15, true],
    [[{ name: "Search", state: "failed" }], 32, true],
    [[{ name: "Test", state: "pending" }], undefined, false],
  ])
})

test("missing or invalid reasoning counts create no disclosure", () => {
  for (const usage of [null, { totalTokens: 19 }, ...[0, -1, 1.5, "99", Infinity].map(thoughtTokens => ({ thoughtTokens }))]) {
    const result = sessionTimeline([event("assistant_message", { text: "Hello", usage })])
    assert.equal(result.length, 1)
    assert.equal(result[0].kind, "message")
  }
})

test("use short tool names and keep arguments out of the title", () => {
  assert.equal(toolLabel("mcp__litellm__list_issues"), "List issues")
  assert.equal(toolLabel("Read /tmp/example.txt"), "Read file")
  assert.equal(toolLabel("Run echo example"), "Run command")
  assert.equal(toolLabel("Computer · browser"), "Computer · browser")
  assert.equal(toolLabel('{"title":"internal details"}'), "Tool")
})
