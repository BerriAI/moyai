import assert from "node:assert/strict"
import test from "node:test"
import type { SessionEvent } from "@moyai/shared"
import { sessionTimeline, toolLabel } from "../src/components/sessionTimeline"

function event(kind: SessionEvent["kind"], payload: SessionEvent["payload"], runId = "run"): SessionEvent {
  return { id: crypto.randomUUID(), kind, payload, runId, sessionId: "sample", seq: 1, createdAt: new Date().toISOString() }
}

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

test("progress folds on each tool boundary while streaming and the final answer appears once", () => {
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
