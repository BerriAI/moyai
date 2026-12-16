import assert from "node:assert/strict"
import test from "node:test"
import type { SessionEvent } from "@moyai/shared"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionActivity } from "../src/components/SessionActivity"
import { createSessionTimeline, MAX_TOOL_CARDS, sessionTimeline, toolLabel } from "../src/components/sessionTimeline"
import { subscribeSessionEvents, subscribeSessions, type StreamState } from "../src/v2-api"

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

test("exposes turn completion even without a running status event", () => {
  const first = event("assistant_message", { text: "Done." }, "first")
  const timeline = createSessionTimeline([first])
  assert.equal(timeline.snapshot().completedTurn, first.id)
  timeline.append(event("assistant_delta", { text: "Working" }, "second"))
  assert.equal(timeline.snapshot().completedTurn, first.id)
  const second = event("assistant_message", { text: "Done." }, "second")
  timeline.append(second)
  assert.equal(timeline.snapshot().completedTurn, second.id)
})

test("incrementally pairs normalized details without leaking legacy payloads", () => {
  const call = event("tool_call", { callId: "shell", name: "Bash", details: { kind: "execute", command: "cat greeting.js" } })
  const timeline = createSessionTimeline([call, event("tool_call", { callId: "edit", name: "Edit" })])
  const pending = timeline.snapshot()
  const edit = { path: "greeting.js", oldText: "Hello, world!", newText: "Hello, Moyai!" }
  timeline.append(event("tool_result", { callId: "edit", details: { kind: "edit", edits: [edit] }, isError: false }))
  timeline.append(event("tool_result", { callId: "shell", details: { output: "Hello, Moyai!" }, output: "legacy payload", isError: false }))
  const final = timeline.snapshot()
  const [activity] = final.items
  assert.ok(activity.kind === "activity")
  assert.deepEqual(activity.tools[0].details, { kind: "execute", command: "cat greeting.js", output: "Hello, Moyai!" })
  assert.deepEqual(activity.tools[1].details?.edits, [edit])
  assert.deepEqual(final.files, ["greeting.js"])
  assert.doesNotMatch(JSON.stringify(final), /legacy payload/)
  assert.ok(pending.items[0].kind === "activity")
  assert.equal(pending.items[0].tools[0].state, "pending")
})

test("renders an edit window for a change after 4 KB and does not claim clipped previews are unchanged", () => {
  const prefix = "unchanged line\n".repeat(300) + "context before\n"
  const window = (change: string) => (prefix + change + "\ncontext after").split("\n").slice(-3).join("\n")
  const [activity] = sessionTimeline([
    event("tool_call", { callId: "edit", name: "Edit" }),
    event("tool_result", { callId: "edit", isError: false, details: { kind: "edit", edits: [
      { path: "changed.txt", oldText: window("old value"), newText: window("new value"), truncated: true },
      { path: "clipped.txt", oldText: "same fragment", newText: "same fragment", truncated: true },
    ] } }),
  ])
  assert.ok(activity.kind === "activity")
  const html = renderToStaticMarkup(createElement(SessionActivity, { ...activity, running: false }))
  assert.match(html, /context before/)
  assert.match(html, /data-change="-">- old value/)
  assert.match(html, /data-change="\+">\+ new value/)
  assert.match(html, /context after/)
  assert.equal(html.match(/Edit preview truncated\./g)?.length, 2)
  assert.doesNotMatch(html, /No text changes/)
})

test("caps recent cards and changed-file paths across turns, skipping failed and malformed edits", () => {
  const timeline = createSessionTimeline()
  for (let i = 0; i < MAX_TOOL_CARDS + 2; i++) {
    const run = String(i)
    timeline.append(event("tool_call", { callId: "edit", name: "Edit" }, run))
    const path = i === 1 ? "duplicate.js" : i === 2 ? "duplicate.js" : `file-${i}.js`
    timeline.append(event("tool_result", { callId: "edit", isError: i === 0,
      details: { kind: "edit", edits: [{ path, oldText: null, newText: i === 3 ? 123 : "new" }] } }, run))
    timeline.append(event("assistant_message", { text: "Done." }, run))
  }
  const final = timeline.snapshot()
  const activities = final.items.filter(item => item.kind === "activity")
  assert.equal(activities[0].omitted, 1)
  assert.equal(activities[1].tools.length, 0)
  assert.equal(activities.at(-1)?.tools[0].state, "done")
  assert.equal(activities.reduce((sum, item) => sum + item.tools.length, 0), MAX_TOOL_CARDS)
  assert.equal(final.files.length, 100)
  assert.equal(final.filesTruncated, true)
  assert.deepEqual(final.files.slice(0, 2), ["duplicate.js", "file-4.js"])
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

test("a failed shell result upgrades an opaque title and keeps only structured diagnostics", () => {
  const details = { kind: "execute", command: "cat missing.txt", exitCode: 1, stderr: "No such file or directory" }
  const [activity] = sessionTimeline([
    event("tool_call", { callId: "shell", name: '{"title":"internal details"}' }),
    event("tool_result", { callId: "shell", isError: true, details, output: '{"private":"raw payload"}' }),
  ])
  assert.ok(activity.kind === "activity")
  assert.equal(activity.tools[0].name, "Run command")
  assert.equal(activity.tools[0].state, "failed")
  assert.deepEqual(activity.tools[0].details, details)
  assert.doesNotMatch(JSON.stringify(activity), /internal details|raw payload/)
})

test("preserves a failed read path without marking the file as changed", () => {
  const timeline = createSessionTimeline([
    event("tool_call", { callId: "read", name: "Read", details: { path: "missing.txt" } }),
    event("tool_result", { callId: "read", isError: true, details: { exitCode: 1, output: "No such file" } }),
  ]).snapshot()
  const [activity] = timeline.items
  assert.ok(activity.kind === "activity")
  assert.deepEqual(activity.tools[0].details, { path: "missing.txt", exitCode: 1, output: "No such file" })
  assert.deepEqual(timeline.files, [])
})

test("keeps a commandless read label when the result adds execution diagnostics", () => {
  const details = { kind: "execute", path: "missing.txt", exitCode: 1, output: "No such file" }
  const [activity] = sessionTimeline([
    event("tool_call", { callId: "read", name: "Read missing.txt", details: { path: details.path } }),
    event("tool_result", { callId: "read", isError: true, details }),
  ])
  assert.ok(activity.kind === "activity")
  assert.equal(activity.tools[0].name, "Read file")
  assert.equal(activity.tools[0].state, "failed")
  assert.deepEqual(activity.tools[0].details, details)
  assert.equal(toolLabel("Read missing.txt", activity.tools[0].details), "Read file")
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

test("paragraph-separated progress is not duplicated when a turn ends on a tool", () => {
  const text = "Step 1.\n\nStep 2."
  const [activity, message] = sessionTimeline([
    event("assistant_delta", { text: "Step 1." }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("assistant_delta", { text: "Step 2." }),
    event("tool_call", { name: "Run", callId: "b" }),
    event("assistant_message", { text }),
  ])
  assert.ok(activity.kind === "activity")
  assert.deepEqual(activity.notes, [])
  assert.ok(message.kind === "message")
  assert.equal(message.text, text)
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
  assert.deepEqual(activities.map(a => [a.tools.map(({ name, state }) => ({ name, state })), a.reasoningTokens, a.finished]), [
    [[{ name: "Read", state: "done" }], 15, true],
    [[{ name: "Search", state: "failed" }], 32, true],
    [[{ name: "Test", state: "pending" }], undefined, false],
  ])
})

test("keeps reasoning counts alongside the answer when there are no tool calls", () => {
  const answer = event("assistant_message", { text: "Hello", usage: { thoughtTokens: 15 } })
  const result = sessionTimeline([event("assistant_delta", { text: "Hello" }), answer])
  assert.deepEqual(result.map(item => item.kind), ["activity", "message"])
  const [activity, message] = result
  assert.ok(activity.kind === "activity" && message.kind === "message")
  assert.equal(activity.reasoningTokens, 15)
  assert.equal(activity.finished, true)
  assert.deepEqual(activity.tools, [])
  assert.equal(message.event.id, answer.id)
  assert.equal(message.text, "Hello")
})

test("switched history keeps a streamed reply and its tool activity together across a queued prompt", () => {
  const result = sessionTimeline([
    event("user_message", { sourceRunId: "first", text: "First prompt" }, null),
    event("tool_call", { sourceRunId: "first", callId: "read", name: "Read" }, null),
    event("assistant_delta", { sourceRunId: "first", text: "First reply" }, null),
    event("user_message", { sourceRunId: "second", text: "Queued prompt" }, null),
    event("tool_result", { sourceRunId: "first", callId: "read" }, null),
    event("assistant_message", { sourceRunId: "first", text: "First reply" }, null),
  ])
  const replies = result.flatMap(item =>
    item.kind === "message" && item.event.kind.startsWith("assistant_") ? [[item.event.kind, item.text]] : [])
  assert.deepEqual(replies, [["assistant_message", "First reply"]])
  const activities = result.filter(item => item.kind === "activity")
  assert.deepEqual(activities.map(item => [item.finished, item.tools[0].state]), [[true, "done"]])
})

test("missing or invalid reasoning counts create no disclosure", () => {
  for (const usage of [null, { totalTokens: 19 }, ...[0, -1, 1.5, "99", Infinity].map(thoughtTokens => ({ thoughtTokens }))]) {
    const result = sessionTimeline([event("assistant_message", { text: "Hello", usage })])
    assert.equal(result.length, 1)
    assert.equal(result[0].kind, "message")
  }
})

test("copied ACP phases restore the activity notes and the final answer without deltas", () => {
  const result = sessionTimeline([
    event("user_message", { text: "Rename the file" }, null),
    event("tool_call", { callId: "a", name: "Run" }, null),
    event("tool_result", { callId: "a", isError: false }, null),
    event("assistant_message", {
      text: "Running tests.\n\nRenamed the file.",
      segments: ["Running tests.", "Renamed the file."],
    }, null),
  ])
  assert.equal(result.length, 3)
  assert.ok(result[1].kind === "activity" && result[1].finished)
  assert.deepEqual(result[1].notes, ["Running tests."])
  assert.ok(result[2].kind === "message" && result[2].text === "Renamed the file.")
})

test("empty or malformed segment metadata leaves a legacy answer intact", () => {
  for (const segments of [[], ["", null], "Not an array"]) {
    const [answer] = sessionTimeline([event("assistant_message", { text: "Done.", segments })])
    assert.ok(answer.kind === "message" && answer.text === "Done.")
  }
})

test("keeps Codex commentary visible when no tool call created an activity card", () => {
  const result = sessionTimeline([
    event("assistant_delta", { text: "Checking.CLONE_PROBE_OK" }),
    event("assistant_message", { text: "CLONE_PROBE_OK", segments: ["Checking.", "CLONE_PROBE_OK"] }),
  ])
  assert.equal(result.length, 2)
  assert.ok(result[0].kind === "activity")
  assert.deepEqual(result[0].notes, ["Checking."])
  assert.ok(result[1].kind === "message" && result[1].text === "CLONE_PROBE_OK")
})

test("does not promote Codex progress to an answer when the final segment is empty", () => {
  const [activity, answer] = sessionTimeline([
    event("assistant_message", { text: "", segments: ["Checking.", ""] }),
  ])
  assert.ok(activity.kind === "activity")
  assert.deepEqual(activity.notes, ["Checking."])
  assert.ok(answer.kind === "message" && answer.text === "")
})

test("use short tool names and keep arguments out of the title", () => {
  assert.equal(toolLabel("mcp__litellm__list_issues"), "List issues")
  assert.equal(toolLabel("Read /tmp/example.txt"), "Read file")
  assert.equal(toolLabel("Run echo example"), "Run command")
  assert.equal(toolLabel("exec_command({\"cmd\":\"cat /tmp/missing.txt\"})"), "Run command")
  assert.equal(toolLabel("cat /tmp/missing.txt"), "Read file")
  assert.equal(toolLabel("Computer · browser"), "Computer · browser")
  assert.equal(toolLabel('{"title":"internal details"}'), "Tool")
})

test("subscribeSessionEvents reports connecting, open, reconnecting, and closed states", () => {
  const originalEventSource = globalThis.EventSource
  class FakeEventSource {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    readyState = FakeEventSource.CONNECTING
    onopen: (() => void) | null = null
    onerror: (() => void) | null = null
    onmessage: ((msg: { data: string }) => void) | null = null
    closed = false
    constructor(readonly url: string) {
      FakeEventSource.last = this
    }
    close() {
      this.closed = true
      this.readyState = FakeEventSource.CLOSED
    }
    static last: FakeEventSource | null = null
  }
  ;(globalThis as unknown as { EventSource: typeof FakeEventSource }).EventSource = FakeEventSource
  try {
    const states: StreamState[] = []
    const received: SessionEvent[] = []
    const unsub = subscribeSessionEvents("sess-1", 5, evt => received.push(evt), s => states.push(s))
    const es = FakeEventSource.last!
    assert.equal(es.url, "/api/sessions/sess-1/events?afterSeq=5")

    es.readyState = FakeEventSource.OPEN
    es.onopen?.()
    es.onmessage?.({ data: JSON.stringify({ ...event("assistant_delta", { text: "hi" }), seq: 6 }) })
    es.readyState = FakeEventSource.CONNECTING
    es.onerror?.()
    es.readyState = FakeEventSource.OPEN
    es.onopen?.()
    es.readyState = FakeEventSource.CLOSED
    es.onerror?.()

    assert.deepEqual(states, ["connecting", "open", "reconnecting", "open", "closed"])
    assert.equal(received.length, 1)
    assert.equal(received[0].seq, 6)

    unsub()
    assert.equal(es.closed, true)
    es.onopen?.()
    assert.equal(states.length, 5)
  } finally {
    ;(globalThis as unknown as { EventSource: typeof originalEventSource }).EventSource = originalEventSource
  }
})

test("subscribeSessions streams session snapshots, ignores malformed frames, and cleans up on unsubscribe", () => {
  const originalEventSource = globalThis.EventSource
  class FakeEventSource {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    readyState = FakeEventSource.CONNECTING
    onopen: (() => void) | null = null
    onerror: (() => void) | null = null
    onmessage: ((msg: { data: string }) => void) | null = null
    closed = false
    constructor(readonly url: string) {
      FakeEventSource.last = this
    }
    close() {
      this.closed = true
      this.readyState = FakeEventSource.CLOSED
    }
    static last: FakeEventSource | null = null
  }
  ;(globalThis as unknown as { EventSource: typeof FakeEventSource }).EventSource = FakeEventSource
  try {
    const states: StreamState[] = []
    const snapshots: Array<Array<{ id: string }>> = []
    const unsub = subscribeSessions(sessions => snapshots.push(sessions), s => states.push(s))
    const es = FakeEventSource.last!
    assert.equal(es.url, "/api/sessions/stream")

    es.readyState = FakeEventSource.OPEN
    es.onopen?.()
    es.onmessage?.({ data: JSON.stringify({ sessions: [{ id: "sess-1" }, { id: "sess-2" }] }) })
    es.onmessage?.({ data: "not-json" })
    es.onmessage?.({ data: JSON.stringify({ other: true }) })
    es.readyState = FakeEventSource.CONNECTING
    es.onerror?.()
    es.readyState = FakeEventSource.CLOSED
    es.onerror?.()

    assert.deepEqual(states, ["connecting", "open", "reconnecting", "closed"])
    assert.deepEqual(snapshots, [[{ id: "sess-1" }, { id: "sess-2" }]])

    unsub()
    assert.equal(es.closed, true)
    es.onmessage?.({ data: JSON.stringify({ sessions: [{ id: "sess-3" }] }) })
    assert.equal(snapshots.length, 1)
  } finally {
    ;(globalThis as unknown as { EventSource: typeof originalEventSource }).EventSource = originalEventSource
  }
})

test("incremental tool_call updates merge live details into the pending card without duplicating it", () => {
  const timeline = createSessionTimeline()
  assert.equal(timeline.append(event("tool_call", { callId: "cmd-1", name: "Bash", details: { kind: "execute", command: "npm test" } })), true)
  assert.equal(timeline.append(event("tool_call", { callId: "cmd-1", name: "Bash", details: { kind: "execute", command: "npm test", output: "step 1\n" } })), true)
  let snap = timeline.snapshot()
  const act1 = snap.items.find(i => i.kind === "activity")
  assert.ok(act1 && act1.kind === "activity")
  assert.equal(act1.tools.length, 1)
  assert.equal(act1.tools[0].state, "pending")
  assert.equal(act1.tools[0].details?.output, "step 1\n")

  assert.equal(timeline.append(event("tool_result", { callId: "cmd-1", isError: false, details: { kind: "execute", command: "npm test", output: "step 1\ndone\n" } })), true)
  snap = timeline.snapshot()
  const act2 = snap.items.find(i => i.kind === "activity")
  assert.ok(act2 && act2.kind === "activity")
  assert.equal(act2.tools.length, 1)
  assert.equal(act2.tools[0].state, "done")
  assert.equal(act2.tools[0].details?.output, "step 1\ndone\n")
})

test("thought_delta accumulates bounded thought text and plan replaces latest steps", () => {
  const timeline = createSessionTimeline()
  assert.equal(timeline.append(event("thought_delta", { text: "Inspecting files.\n" })), true)
  assert.equal(timeline.append(event("thought_delta", { text: "Running tests.\n" })), true)
  assert.equal(timeline.append(event("plan", {
    entries: [
      { content: "Read code", status: "completed" },
      { content: "Write fix", status: "in_progress" },
    ],
  })), true)

  let snap = timeline.snapshot()
  const act1 = snap.items.find(i => i.kind === "activity")
  assert.ok(act1 && act1.kind === "activity")
  assert.equal(act1.thought, "Inspecting files.\nRunning tests.\n")
  assert.deepEqual(act1.plan, [
    { content: "Read code", status: "completed" },
    { content: "Write fix", status: "in_progress" },
  ])

  assert.equal(timeline.append(event("plan", {
    entries: [
      { content: "Read code", status: "completed" },
      { content: "Write fix", status: "completed" },
    ],
  })), true)
  snap = timeline.snapshot()
  const act2 = snap.items.find(i => i.kind === "activity")
  assert.ok(act2 && act2.kind === "activity")
  assert.equal(act2.plan?.[1].status, "completed")
})
