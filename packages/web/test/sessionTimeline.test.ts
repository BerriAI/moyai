import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { TOOL_ACTIVITY_LIMITS, ToolActivityDetailsSchema, type SessionEvent } from "@moyai/shared"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { EditPreview } from "../src/components/SessionActivity"
import { TaskNotice, taskDuration } from "../src/components/TaskNotice"
import { createSessionTimeline, lastSentSeq, lastUserPrompt, MAX_TOOL_CARDS, recordedSends, sessionTimeline, toolLabel, unrecordedSends, withPendingSends } from "../src/components/sessionTimeline"
import { subscribeSessionEvents, subscribeSessions, type StreamState } from "../src/v2-api"
import { previewAddress, relativeDocumentPath, tabFromHash, tabHref } from "../src/components/artifactTabs"
import { hasOtherSpeakers, stoppedReplies, transcriptRows } from "../src/components/transcriptRows"

function event(kind: SessionEvent["kind"], payload: SessionEvent["payload"], runId: string | null = "run"): SessionEvent {
  return { id: crypto.randomUUID(), kind, payload, runId, sessionId: "sample", seq: 1, createdAt: new Date().toISOString() }
}

test("in-place switches preserve the author of each earlier reply", () => {
  const timeline = sessionTimeline([
    event("assistant_message", { text: "Inherited", harnessId: "pi" }, null),
    event("assistant_message", { text: "First" }, "first"),
    event("status", { botChatPreviousHarness: "claude-code", message: "Switched" }, null),
    event("assistant_message", { text: "Second" }, "second"),
    event("status", { botChatPreviousHarness: "codex", message: "Switched back" }, null),
    event("assistant_message", { text: "Third" }, "third"),
  ])
  assert.deepEqual(timeline.flatMap(item => item.kind === "message" && item.event.kind === "assistant_message"
    ? [item.event.payload.harnessId] : []), ["pi", "claude-code", "codex", undefined])
})

test("publications yield clickable tab data without raw tool results", () => {
  const artifact = { id: crypto.randomUUID(), name: "notes.md", path: "reports/notes.md", size: 12 }
  const preview = { id: `${"a".repeat(32)}-${"b".repeat(16)}`, name: "App", port: 3000 }
  const events = sessionTimeline([
    event("artifact_published", artifact),
    event("preview_published", { ...preview, port: 8788 }),
    event("preview_published", preview),
  ])
  assert.deepEqual(events.map(item => item.kind), ["artifact", "preview"])
  const tab = { kind: "artifact" as const, id: artifact.id, name: artifact.name }
  assert.equal(tabFromHash(new URL(tabHref("sess-test", tab), "https://moyai.test").hash)?.id, artifact.id)
  assert.equal(relativeDocumentPath("../images/diagram%201.png", artifact.path), "images/diagram 1.png")
  assert.equal(relativeDocumentPath("%", artifact.path), undefined)
  assert.equal(previewAddress("/details?tab=1", "https://preview.example.test"), "https://preview.example.test/details?tab=1")
  assert.equal(previewAddress("//outside.example.test", "https://preview.example.test"), undefined)
})

test("shows gateway pages from older replies and promotes republished pages without duplicates", () => {
  const first = crypto.randomUUID(), second = crypto.randomUUID()
  const old = event("assistant_message", { text: "Done.", segments: ["See /ui/artifact?id=" + first.toUpperCase(), "Done."] })
  const publish = event("gateway_artifact", { artifactId: second.toUpperCase() })
  const refresh = event("gateway_artifact", { artifactId: first })
  const timeline = createSessionTimeline([old, publish])
  assert.deepEqual(timeline.snapshot().artifacts, [[second, publish.id], [first, old.id]])
  const linked = crypto.randomUUID()
  const reply = event("assistant_message", { text: "See also /artifacts/" + linked })
  timeline.append(reply)
  assert.deepEqual(timeline.snapshot().artifacts[0], [second, publish.id])
  timeline.append(refresh)
  assert.deepEqual(timeline.snapshot().artifacts, [[first, refresh.id], [second, publish.id], [linked, reply.id]])
  assert.deepEqual(timeline.snapshot().items.map(item => item.kind === "page" ? item.artifactId : item.kind),
    ["message", "message", second, "message", linked, first])
})

test("a linked page follows the message that linked it, not later messages or prompts", () => {
  const id = crypto.randomUUID()
  const kinds = (events: SessionEvent[]) => sessionTimeline(events).map(item => item.kind === "message" ? item.text : item.kind)
  const link = "See /artifacts/" + id
  assert.deepEqual(kinds([event("assistant_message", { text: "Done", segments: [link, "Done"] })]), [link, "page", "Done"])
  assert.deepEqual(kinds([
    event("assistant_delta", { text: link }), event("user_message", { text: "Next" }, "queued"),
    event("assistant_message", { text: link }),
  ]), [link, "page", "Next"])
  const start = link.slice(0, -20), end = link.slice(-20)
  assert.deepEqual(kinds([
    event("assistant_delta", { text: start }), event("user_message", { text: "Next" }, "queued"),
    event("assistant_delta", { text: end }), event("assistant_message", { text: link }),
  ]), [start, "Next", end, "page"])
  assert.deepEqual(kinds([
    event("assistant_delta", { text: "Saved under /artifacts/" }), event("tool_call", { callId: "a", name: "read" }),
    event("assistant_message", { text: id + " is the run." }),
  ]), ["Saved under /artifacts/", "activity", id + " is the run."], "separate replies never form a link")
  for (const source of [{ sourceRunId: "first" }, {}]) assert.deepEqual(kinds([
    event("assistant_message", { ...source, text: start }, null), event("user_message", { text: "Next" }, null),
    event("assistant_message", { ...(source.sourceRunId && { sourceRunId: "second" }), text: end }, null),
    event("assistant_message", { text: link }, "third"),
  ]), [start, "Next", end, link, "page"], "copied turns stay separate")
})

test("keeps links from visible streamed text after interruption or failure", () => {
  for (const end of [event("status", { status: "interrupted" }), event("error", { message: "Stopped" })]) {
    const id = crypto.randomUUID()
    const timeline = createSessionTimeline([
      event("assistant_delta", { text: "/artifacts/" }), event("assistant_delta", { text: id }), end,
    ])
    assert.deepEqual(timeline.snapshot().artifacts, [[id, end.id]])
  }
})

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

test("a file shown with send_file appears inline once, and malformed payloads are dropped", () => {
  const file = { name: `${crypto.randomUUID()}.mp4`, kind: "video", mimeType: "video/mp4", size: 2048, filename: "demo.mp4", text: "5s demo" }
  const shared = event("shared_file", file)
  const result = sessionTimeline([
    event("tool_call", { callId: "a", name: "mcp__publications__send_file" }),
    shared, event("shared_file", { ...file, name: "../private.mp4" }), event("shared_file", { ...file, mimeType: "text/html" }),
    event("shared_file", file),
    event("tool_result", { callId: "a", output: "" }),
    event("assistant_message", { text: "Here it is" }),
  ])
  assert.deepEqual(result.map(entry => entry.kind), ["activity", "media", "message"])
  assert.deepEqual(result[1], { kind: "media", id: shared.id, sessionId: shared.sessionId, file })
})

test("shows the result and continuation without an automatic user bubble", () => {
  const prompt = event("user_message", { text: "Check the tests." }, "original")
  const result = event("task_result", { taskId: "child", text: "Tests passed." }, null)
  const automatic = event("user_message", { text: "Continue using the delegated result.", automatic: true }, "continuation")
  const response = event("assistant_message", { text: "The tests passed." }, "continuation")
  const timeline = createSessionTimeline([prompt, result])
  assert.equal(timeline.append(automatic), false)
  timeline.append(response)
  const snapshot = timeline.snapshot()
  assert.equal(snapshot.lastUserMessageId, prompt.id)
  assert.equal(snapshot.completedTurn, response.id)
  assert.deepEqual(snapshot.items.map(item => item.kind === "message" && item.event.id), [prompt.id, result.id, response.id])
})

test("a finished child shows one line with its run time, not its report", () => {
  const started = { ...event("task_started", { taskId: "child", title: "Docs PR" }, null), createdAt: "2026-01-01T00:00:00.000Z" }
  const result = { ...event("task_result", { taskId: "child", title: "Docs PR", status: "completed", text: "CHILD REPORT" }, null), createdAt: "2026-01-01T00:05:42.000Z" }
  const [item] = sessionTimeline([started, result])
  assert.ok(item.kind === "message" && item.event.id === result.id)
  assert.equal(item.taskStartedAt, started.createdAt)
  const html = renderToStaticMarkup(createElement(TaskNotice, { event: result, startedAt: item.taskStartedAt, onOpen: () => {} }))
  assert.match(html, /^<button[^>]*>.*Agent.*“Docs PR”.*finished.*· 5m 42s/)
  assert.doesNotMatch(html, /CHILD REPORT/)
  assert.match(html, /<strong title="Docs PR">/)
  const failed = renderToStaticMarkup(createElement(TaskNotice, { event: { ...result, payload: { ...result.payload, status: "failed", automationId: "a" } } }))
  assert.match(failed, /^<div[^>]*>.*Automation.*“Docs PR”.*failed/)
  assert.doesNotMatch(failed, /·/)
  assert.match(renderToStaticMarkup(createElement(TaskNotice, { event: started })), /Agent.*“Docs PR”.*started/)
  assert.equal(taskDuration("2026-01-01T00:00:00Z", "2026-01-01T02:03:09Z"), "2h 3m")
  assert.equal(taskDuration("2026-01-01T00:00:00Z", "2026-01-01T00:00:09Z"), "9s")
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
  // The previews are drawn when the step is opened, so they are rendered here as the opened step draws them.
  const html = activity.tools[0].details!.edits!.map(edit => renderToStaticMarkup(createElement(EditPreview, edit))).join("")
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

function rows(events: SessionEvent[]) {
  return sessionTimeline(events).map(item => item.kind === "activity"
    ? item.tools.map(step => step.name) : item.kind === "message" ? item.text
      : item.kind === "artifact" ? item.artifact.name : item.kind === "preview" ? item.preview.name : item.kind === "page" ? item.artifactId : item.kind === "media" ? item.file.filename : item.name)
}

test("progress stays between the tools that prompted it and the answer appears once", () => {
  const events = [
    event("assistant_delta", { text: "Checking." }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("tool_result", { callId: "a" }),
    event("assistant_delta", { text: "Testing." }),
    event("tool_call", { name: "Run", callId: "b" }),
  ]
  const progress = ["Checking.", ["Read"], "Testing.", ["Run command"]]
  assert.deepEqual(rows(events), progress)
  events.push(event("tool_result", { callId: "b" }), event("assistant_delta", { text: "All " }), event("assistant_delta", { text: "clear." }))
  const live = sessionTimeline(events)
  assert.deepEqual(rows(events), [...progress, "All clear."])
  events.push(event("assistant_message", { text: "Checking.Testing.All clear.", usage: { thoughtTokens: 516, totalTokens: 15540 } }))
  const complete = sessionTimeline(events)
  assert.deepEqual(rows(events), [...progress, "All clear."])
  assert.ok(complete[1].kind === "activity" && complete[1].finished)
  assert.ok(complete[3].kind === "activity" && complete[3].finished && complete[3].reasoningTokens === 516)
  const final = complete[4]
  assert.ok(final.kind === "message" && final.event.kind === "assistant_message")
  assert.ok(live[4].kind === "message" && final.event.id === live[4].event.id)
})

test("paragraph-separated progress is not duplicated when a turn ends on a tool", () => {
  assert.deepEqual(rows([
    event("assistant_delta", { text: "Step 1." }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("assistant_delta", { text: "Step 2." }),
    event("tool_call", { name: "Run", callId: "b" }),
    event("assistant_message", { text: "Step 1.\n\nStep 2." }),
  ]), ["Step 1.", ["Read"], "Step 2.", ["Run command"]])
})

test("late results and duplicate calls update only their original group during streaming", () => {
  const events = [
    event("assistant_delta", { text: "Checking." }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("tool_call", { name: "Search", callId: "b" }),
    event("tool_result", { callId: "b" }),
    event("assistant_delta", { text: "The answer" }),
    event("tool_result", { callId: "a" }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("assistant_delta", { text: " is ready." }),
    event("assistant_message", { text: "Checking.The answer is ready." }),
  ]
  for (const end of [6, 7, 8, 9]) {
    assert.deepEqual(rows(events.slice(0, end)), ["Checking.", ["Read", "Search"], end < 8 ? "The answer" : "The answer is ready."])
  }
})

test("steers interrupt groups, with live updates and results paired across both boundaries", () => {
  const timeline = createSessionTimeline()
  const events = [event("user_message", { text: "Check the layout." })]
  for (let i = 0; i < 39; i++) {
    if (i === 15) events.push(event("user_message", { text: "Three screenshots" }))
    if (i === 23) events.push(event("user_message", { text: "What are you doing?" }))
    if (i % 5 === 0 || i === 23) {
      const text = `Update ${i}`
      events.push(event("assistant_delta", { text }), event("assistant_segment", { text }))
    }
    events.push(event("tool_call", { name: "Edit", callId: String(i) }))
  }
  events.push(event("tool_call", { name: "Edit", callId: "0", details: { path: "first.ts" } }))
  for (let i = 38; i >= 0; i--) events.push(event("tool_result", { callId: String(i), isError: i < 5 }))
  events.push(event("status", { status: "interrupted", message: "Stopped" }))
  for (const evt of events) timeline.append(evt)
  const { items } = timeline.snapshot()
  assert.deepEqual(items, sessionTimeline(events))
  const groups = items.filter(item => item.kind === "activity")
  assert.ok(groups.every(group => group.finished))
  const tools = groups.flatMap(group => group.tools)
  assert.equal(tools.length, 39)
  assert.equal(tools.filter(step => step.state === "failed").length, 5)
  assert.equal(tools[0].details?.path, "first.ts")
  assert.deepEqual(items.map(item => item.kind === "message" ? item.text : item.kind === "activity" ? item.tools.length : ""), [
    "Check the layout.", "Update 0", 5, "Update 5", 5, "Update 10", 5, "Three screenshots", "Update 15", 5,
    "Update 20", 3, "What are you doing?", "Update 23", 2, "Update 25", 5, "Update 30", 5, "Update 35", 4, "Stopped",
  ])
})

test("a correction during a delta is not moved or echoed by a late segment or completion", () => {
  const events = [
    event("assistant_delta", { text: "Started." }),
    event("user_message", { text: "Use the other file." }),
    event("assistant_delta", { text: " Switching now." }),
    event("assistant_segment", { text: "Started. Switching now." }),
    event("assistant_delta", { text: "Done." }),
    event("assistant_segment", { text: "Done." }),
    event("assistant_message", { text: "Done.", segments: ["Started. Switching now.", "Done."] }),
  ]
  assert.deepEqual(rows(events), ["Started.", "Use the other file.", " Switching now.", "Done."])
})

test("an independently composed final answer replaces incomplete deltas", () => {
  const result = rows([
    event("assistant_delta", { text: "Checking." }),
    event("tool_call", { name: "Test", callId: "a" }),
    event("assistant_delta", { text: "A partial " }),
    event("assistant_message", { text: "Checking. A complete answer." }),
  ])
  assert.deepEqual(result, ["Checking.", ["Test"], "A complete answer."])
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
  assert.equal(result.length, 1)
  const [message] = result
  assert.ok(message.kind === "message")
  assert.equal(message.reasoningTokens, 15)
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
  assert.ok(result[3].kind === "message" && result[3].text === "Queued prompt")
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

test("copied ACP phases restore standalone progress and the final answer without deltas", () => {
  const result = sessionTimeline([
    event("user_message", { text: "Rename the file" }, null),
    event("tool_call", { callId: "a", name: "Run" }, null),
    event("tool_result", { callId: "a", isError: false }, null),
    event("assistant_message", {
      text: "Running tests.\n\nRenamed the file.",
      segments: ["Running tests.", "Renamed the file."],
    }, null),
  ])
  assert.equal(result.length, 4)
  assert.ok(result[1].kind === "activity" && result[1].finished)
  assert.ok(result[2].kind === "message" && result[2].text === "Running tests.")
  assert.ok(result[3].kind === "message" && result[3].text === "Renamed the file.")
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
  assert.ok(result[0].kind === "message" && result[0].text === "Checking.")
  assert.ok(result[1].kind === "message" && result[1].text === "CLONE_PROBE_OK")
})

test("does not promote Codex progress to an answer when the final segment is empty", () => {
  const [message, answer] = sessionTimeline([
    event("assistant_message", { text: "", segments: ["Checking.", ""] }),
  ])
  assert.ok(message.kind === "message" && message.text === "Checking." && message.event.kind !== "assistant_message")
  assert.equal(answer, undefined)
})

test("ACP phases stay next to their tools even when a steer splits another phase", () => {
  assert.deepEqual(rows([
    event("assistant_delta", { text: "Opening.Progress." }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("assistant_delta", { text: "First" }),
    event("user_message", { text: "Question?" }),
    event("assistant_delta", { text: " second." }),
    event("assistant_message", { text: "First second.", segments: ["Opening.", "Progress.", "First second."] }),
  ]), ["Opening.", "Progress.", ["Read"], "First", "Question?", " second."])
})

test("use short tool names and keep arguments out of the title", () => {
  assert.equal(toolLabel("mcp__litellm__list_issues"), "List issues")
  assert.equal(toolLabel("mcp__slack_files__download_file"), "Slack download file")
  assert.equal(toolLabel("Read /tmp/example.txt"), "Read file")
  assert.equal(toolLabel("Run echo example"), "Run command")
  assert.equal(toolLabel("exec_command({\"cmd\":\"cat /tmp/missing.txt\"})"), "Run command")
  assert.equal(toolLabel("cat /tmp/missing.txt"), "Read file")
  assert.equal(toolLabel("Computer · browser"), "Computer · browser")
  assert.equal(toolLabel('{"title":"internal details"}'), "Tool")
  assert.equal(toolLabel("search-files"), "Search files")
  assert.equal(toolLabel("list projects"), "List projects")
  assert.equal(toolLabel("mcp__my-server__get_item"), "Mcp my server get item")
  assert.equal(toolLabel("mcp__slack___lookup"), "Slack  lookup")
  const commands = ["grep -rn TODO src", "rg -n foo", "ls -la", "git -C repo status"]
  assert.deepEqual(rows(commands.map(name => event("tool_call", { callId: name, name }))), [["Search", "Search", "List files", "Tool"]])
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
    addEventListener() {}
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
    assert.equal(es.url, "/api/sessions/sess-1/events?afterSeq=5&ping=1")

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

test("subscribeSessions reports which rows changed, ignores malformed frames, and cleans up on unsubscribe", () => {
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
    addEventListener() {}
    close() {
      this.closed = true
      this.readyState = FakeEventSource.CLOSED
    }
    static last: FakeEventSource | null = null
  }
  ;(globalThis as unknown as { EventSource: typeof FakeEventSource }).EventSource = FakeEventSource
  try {
    const states: StreamState[] = []
    const changes: Array<string[] | null> = []
    const placed: Array<{ added: string[]; removed: string[] } | undefined> = []
    const unsub = subscribeSessions((ids, also) => { changes.push(ids); placed.push(also) }, s => states.push(s))
    const es = FakeEventSource.last!
    // The first flag asks the server to name changed rows instead of sending the whole list in every frame,
    // and the last to name a new or removed session too, which this page can place itself.
    assert.equal(es.url, "/api/sessions/stream?signal=1&ping=1&rows=1")

    es.readyState = FakeEventSource.OPEN
    es.onopen?.()
    es.onmessage?.({ data: JSON.stringify({ changed: "all" }) })
    es.onmessage?.({ data: JSON.stringify({ changed: ["sess-1", "sess-2"] }) })
    // A server that predates signals still sends the whole list, which means load it again.
    es.onmessage?.({ data: JSON.stringify({ sessions: [{ id: "sess-1" }, { id: "sess-2" }] }) })
    es.onmessage?.({ data: "not-json" })
    es.onmessage?.({ data: JSON.stringify({ other: true }) })
    es.onmessage?.({ data: JSON.stringify({ changed: [1, "sess-1"] }) })
    es.readyState = FakeEventSource.CONNECTING
    es.onerror?.()
    es.readyState = FakeEventSource.CLOSED
    es.onerror?.()

    assert.deepEqual(states, ["connecting", "open", "reconnecting", "closed"])
    assert.deepEqual(changes, [null, ["sess-1", "sess-2"], null])
    assert.deepEqual(placed, [undefined, { added: [], removed: [] }, undefined])

    // A session that appeared and one that went away are named beside the rows that changed.
    es.onmessage?.({ data: JSON.stringify({ changed: [], added: ["sess-new"], removed: ["sess-gone"] }) })
    es.onmessage?.({ data: JSON.stringify({ changed: ["sess-1"], added: "sess-new", removed: [7] }) })
    assert.deepEqual(changes.slice(3), [[], ["sess-1"]])
    assert.deepEqual(placed.slice(3), [{ added: ["sess-new"], removed: ["sess-gone"] }, { added: [], removed: [] }])

    unsub()
    assert.equal(es.closed, true)
    es.onmessage?.({ data: JSON.stringify({ changed: ["sess-3"] }) })
    assert.equal(changes.length, 5)
  } finally {
    ;(globalThis as unknown as { EventSource: typeof originalEventSource }).EventSource = originalEventSource
  }
})

/** A browser page and its EventSource, enough to drop a stream and bring the page back. */
function fakeStreams(t: { mock: typeof import("node:test").mock; after(fn: () => void): void }) {
  class Source {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    static all: Source[] = []
    readyState = Source.CONNECTING
    onopen: (() => void) | null = null
    onerror: (() => void) | null = null
    onmessage: ((msg: { data: string }) => void) | null = null
    closed = false
    private readonly named = new Map<string, () => void>()
    constructor(readonly url: string) { Source.all.push(this) }
    addEventListener(name: string, listener: () => void) { this.named.set(name, listener) }
    close() { this.closed = true; this.readyState = Source.CLOSED }
    open() { this.readyState = Source.OPEN; this.onopen?.() }
    /** The connection dropped: the browser will retry by itself, three seconds later. */
    drop() { this.readyState = Source.CONNECTING; this.onerror?.() }
    /** The server refused the stream: the browser never retries. */
    refuse() { this.readyState = Source.CLOSED; this.onerror?.() }
    send(evt: Partial<SessionEvent>) { this.onmessage?.({ data: JSON.stringify(evt) }) }
    ping() { this.named.get("ping")?.() }
  }
  const listeners = new Map<string, Set<() => void>>()
  const target = {
    addEventListener: (name: string, listener: () => void) => { listeners.set(name, (listeners.get(name) ?? new Set()).add(listener)) },
    removeEventListener: (name: string, listener: () => void) => { listeners.get(name)?.delete(listener) },
  }
  const page = { ...target, document: { ...target, visibilityState: "visible" } }
  const globals = globalThis as unknown as { EventSource: unknown; window: unknown }
  const original = { EventSource: globals.EventSource, window: globals.window }
  globals.EventSource = Source
  globals.window = page
  t.after(() => { globals.EventSource = original.EventSource; globals.window = original.window })
  return {
    Source, page,
    latest: () => Source.all.at(-1)!,
    fire: (name: string) => { for (const listener of [...listeners.get(name) ?? []]) listener() },
    listening: () => [...listeners.values()].reduce((count, set) => count + set.size, 0),
  }
}

test("a dropped session stream reconnects the moment the page is back, after the last event it received", t => {
  const { Source, page, latest, fire, listening } = fakeStreams(t)
  const states: StreamState[] = []
  const seqs: number[] = []
  const unsub = subscribeSessionEvents("sess-1", 5, evt => seqs.push(evt.seq), s => states.push(s))
  const first = latest()
  first.open()
  first.send({ seq: 6 })
  first.send({ seq: 7 })

  // Nothing dropped: coming to the front must not churn a healthy connection.
  fire("visibilitychange")
  fire("online")
  assert.equal(Source.all.length, 1)

  // The phone goes to the background mid-turn and the connection dies.
  first.drop()
  page.document.visibilityState = "hidden"
  fire("visibilitychange")
  assert.equal(Source.all.length, 1, "a hidden page waits until it is shown")
  page.document.visibilityState = "visible"
  fire("visibilitychange")
  const second = latest()
  assert.notEqual(second, first)
  assert.equal(first.closed, true)
  assert.equal(second.url, "/api/sessions/sess-1/events?afterSeq=7&ping=1")

  // The old connection can no longer deliver, so nothing arrives twice or out of order.
  first.send({ seq: 8 })
  first.open()
  second.open()
  second.send({ seq: 8 })
  second.send({ seq: 9 })
  assert.deepEqual(seqs, [6, 7, 8, 9])
  assert.deepEqual(states, ["connecting", "open", "reconnecting", "reconnecting", "open"])

  // A drop between two events, then the network returns.
  second.drop()
  fire("online")
  assert.equal(latest().url, "/api/sessions/sess-1/events?afterSeq=9&ping=1")
  // A restored page is a return to the front too.
  latest().drop()
  fire("pageshow")
  assert.equal(Source.all.length, 4)
  assert.equal(latest().url, "/api/sessions/sess-1/events?afterSeq=9&ping=1")

  unsub()
  assert.equal(latest().closed, true)
  assert.equal(listening(), 0)
  fire("online")
  assert.equal(Source.all.length, 4)
})

test("a stream the server refused recovers when the page is back instead of staying disconnected", t => {
  const { Source, latest, fire } = fakeStreams(t)
  const states: StreamState[] = []
  const changes: Array<string[] | null> = []
  const unsub = subscribeSessions(ids => changes.push(ids), s => states.push(s))
  latest().open()
  // A deploy answers the browser's own retry with an error page. The browser gives up for good.
  latest().refuse()
  assert.deepEqual(states, ["connecting", "open", "closed"])
  fire("online")
  assert.equal(Source.all.length, 2)
  assert.equal(latest().url, "/api/sessions/stream?signal=1&ping=1&rows=1")
  latest().open()
  latest().send({ changed: "all" } as never)
  assert.deepEqual(states, ["connecting", "open", "closed", "reconnecting", "open"])
  assert.deepEqual(changes, [null])

  // A browser that put the page aside can close its stream without reporting an error.
  latest().readyState = Source.CLOSED
  fire("pageshow")
  assert.equal(Source.all.length, 3)
  latest().open()
  assert.deepEqual(states.slice(-2), ["reconnecting", "open"])
  unsub()
})

test("a connection that goes quiet without an error is replaced, but only when the server sends heartbeats", t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] })
  // In small steps, so a timer set by a timer that just ran gets its turn.
  const advance = (ms: number) => { for (let passed = 0; passed < ms; passed += 250) t.mock.timers.tick(250) }
  const { Source, latest } = fakeStreams(t)
  const states: StreamState[] = []
  const seqs: number[] = []
  const unsub = subscribeSessionEvents("sess-1", 0, evt => seqs.push(evt.seq), s => states.push(s))
  const first = latest()
  first.open()
  first.send({ seq: 1 })

  // A server that predates heartbeats can be quiet for as long as the session is idle.
  advance(10 * 60_000)
  assert.equal(Source.all.length, 1)

  // Heartbeats arrive, then an event, then the phone changes network and nothing more comes.
  first.ping()
  advance(15_000)
  first.ping()
  advance(10_000)
  first.send({ seq: 2 })
  advance(35_000)
  assert.equal(Source.all.length, 1, "35 seconds of silence are still allowed, and are judged a moment later")
  // The connection is replaced 35 seconds after the last thing heard plus the moment for late frames, not a beat later.
  advance(2_000)
  assert.equal(Source.all.length, 2)
  assert.equal(first.closed, true)
  assert.equal(latest().url, "/api/sessions/sess-1/events?afterSeq=2&ping=1")
  assert.deepEqual(states, ["connecting", "open", "reconnecting"])

  // The replacement dies before its first heartbeat. The server is known to send them, so it is replaced too.
  latest().open()
  advance(55_000)
  assert.equal(Source.all.length, 3)
  // That one never sends a heartbeat either, as after a rollback to a server that sends none: it is left alone.
  latest().open()
  advance(10 * 60_000)
  assert.equal(Source.all.length, 3)
  // Once it does send one it is watched again.
  latest().ping()
  advance(37_000)
  assert.equal(Source.all.length, 4)

  unsub()
  advance(5 * 60_000)
  assert.equal(Source.all.length, 4)
})

test("a page back from being put aside keeps a connection that delivers what it missed", t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] })
  const { Source, page, latest, fire } = fakeStreams(t)
  const states: StreamState[] = []
  const unsub = subscribeSessionEvents("sess-1", 0, () => {}, s => states.push(s))
  latest().open()
  latest().ping()
  // The page is frozen for ten minutes. Its timers do not run and nothing is delivered, but the connection survives.
  page.document.visibilityState = "hidden"
  t.mock.timers.setTime(Date.now() + 10 * 60_000)
  page.document.visibilityState = "visible"
  fire("visibilitychange")
  assert.equal(Source.all.length, 1, "the frames that queued up have not been delivered yet")
  latest().ping()
  t.mock.timers.tick(1_500)
  assert.equal(Source.all.length, 1)
  assert.deepEqual(states, ["connecting", "open"], "no reconnecting notice flashes on a healthy stream")

  // The same return to a connection that died meanwhile: nothing arrives, and it is replaced.
  page.document.visibilityState = "hidden"
  t.mock.timers.setTime(Date.now() + 10 * 60_000)
  page.document.visibilityState = "visible"
  fire("visibilitychange")
  t.mock.timers.tick(1_500)
  assert.equal(Source.all.length, 2)
  unsub()
})

test("a connection attempt that hangs is replaced when the network returns, and a caller can leave mid-reconnect", t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] })
  const { Source, latest, fire } = fakeStreams(t)
  let unsub = subscribeSessionEvents("sess-1", 3, () => {})
  // Still connecting after two seconds: that is a slow link, and restarting would only make it slower.
  t.mock.timers.tick(2_000)
  fire("online")
  assert.equal(Source.all.length, 1)
  // Still connecting after eleven: the network it started on is not answering.
  t.mock.timers.tick(9_000)
  fire("online")
  assert.equal(Source.all.length, 2)
  assert.equal(latest().url, "/api/sessions/sess-1/events?afterSeq=3&ping=1")
  unsub()

  // A caller that unsubscribes when told the stream is reconnecting gets no new connection behind its back.
  const states: StreamState[] = []
  unsub = subscribeSessionEvents("sess-2", 0, () => {}, state => {
    states.push(state)
    if (state === "reconnecting" && states.filter(seen => seen === "reconnecting").length === 2) unsub()
  })
  const opened = Source.all.length
  latest().open()
  latest().drop()
  fire("online")
  assert.equal(Source.all.length, opened)
  assert.equal(latest().closed, true)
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

test("only the tail can report active thinking across tool, user and answer boundaries", () => {
  const timeline = createSessionTimeline()
  const live = () => timeline.snapshot().items.filter(item => item.kind === "activity" && item.thinking).length
  for (const boundary of [
    event("tool_call", { callId: "run", name: "Run" }),
    event("user_message", { text: "What are you checking?" }),
    event("assistant_delta", { text: "The transcript." }),
    event("assistant_message", { text: "The transcript." }),
  ]) {
    timeline.append(event("thought_delta", { text: "Inspect order." }))
    assert.equal(live(), 1)
    timeline.append(boundary)
    assert.equal(live(), 0)
  }
})

test("empty phases do not move the final answer above a tool", () => {
  const events = [
    event("assistant_delta", { text: "Checking." }),
    event("tool_call", { callId: "a", name: "Read" }),
    event("assistant_delta", { text: "\n" }),
    event("tool_call", { callId: "b", name: "Run" }),
    event("assistant_delta", { text: "Done." }),
    event("assistant_message", { text: "Done.", segments: ["Checking.", "Done."] }),
  ]
  assert.deepEqual(rows(events), ["Checking.", ["Read"], ["Run command"], "Done."])
})

test("a corrected terminal answer never replaces text above a direction", () => {
  const events = [
    event("assistant_delta", { text: "Preparing." }),
    event("user_message", { text: "Use the other view." }),
  ]
  for (const partial of [[], [event("assistant_delta", { text: "The other vi" })]]) {
    for (const segments of [undefined, ["The other view works."], ["Preparing.", "The other view works."]]) {
      assert.deepEqual(rows([...events, ...partial, event("assistant_message", { text: "The other view works.", segments })]),
        ["Preparing.", "Use the other view.", "The other view works."])
    }
  }
})

test("an empty final phase marks prior text as complete", () => {
  const [row] = sessionTimeline([
    event("assistant_delta", { text: "Reviewing." }),
    event("assistant_message", { text: "", segments: ["Reviewing.", ""] }),
  ])
  assert.ok(row.kind === "message" && row.event.kind === "assistant_segment")
})

test("split replies retain spaces across two directions without displaying blank rows", () => {
  assert.deepEqual(rows([
    event("assistant_delta", { text: "Looking." }),
    event("tool_call", { name: "Read", callId: "a" }),
    event("assistant_delta", { text: "Hello" }),
    event("user_message", { text: "First" }),
    event("assistant_delta", { text: " " }),
    event("user_message", { text: "Second" }),
    event("assistant_delta", { text: "world" }),
    event("assistant_message", { text: "Hello world", segments: ["Looking.", "Hello world"] }),
  ]), ["Looking.", ["Read"], "Hello", "First", "Second", "world"])
})

test("a blank tail cannot hide a corrected final answer or cross a boundary", () => {
  for (const direction of [false, true]) {
    const events = [
      event("assistant_delta", { text: "Partial" }),
      event("assistant_segment", { text: "Partial" }),
      ...(direction ? [event("user_message", { text: "Correction" })] : []),
      event("assistant_delta", { text: " " }),
      event("assistant_message", { text: "Complete" }),
    ]
    assert.deepEqual(rows(events), direction ? ["Partial", "Correction", "Complete"] : ["Complete"])
  }
})

test("an incomplete continuation cannot repeat the start of its phase after a direction", () => {
  for (const segments of [["Checking.", "Hello world!"], ["Hello world!"], undefined]) {
    const events = [
      event("assistant_delta", { text: "Checking." }),
      event("tool_call", { name: "Read", callId: "a" }),
      event("assistant_delta", { text: "Hello" }),
      event("user_message", { text: "Finish" }),
      event("assistant_delta", { text: " wo" }),
      event("assistant_message", { text: "Hello world!", segments }),
    ]
    assert.deepEqual(rows(events), ["Checking.", ["Read"], "Hello", "Finish", " world!"])
  }
})

test("a final answer can start with the same sentence as an earlier update", () => {
  for (const segments of [undefined, ["Checking. All clear."], ["Checking.", "Checking. All clear."]]) {
    assert.deepEqual(rows([
      event("assistant_delta", { text: "Checking." }),
      event("tool_call", { name: "Read", callId: "a" }),
      event("assistant_delta", { text: "Checking. All" }),
      event("assistant_message", { text: "Checking. All clear.", segments }),
    ]), ["Checking.", ["Read"], "Checking. All clear."])
  }
})

test("a shared opening alone cannot prove the last phase contains a prior update", () => {
  assert.deepEqual(rows([
    event("assistant_delta", { text: "Saved." }),
    event("user_message", { text: "What changed?" }),
    event("assistant_delta", { text: "Old draft" }),
    event("assistant_message", { text: "Saved. Three files changed.", segments: ["Saved. Three files changed."] }),
  ]), ["Saved.", "What changed?", "Saved. Three files changed."])
})

test("thinking is live only until the next assistant text, tool start, or terminal event", () => {
  const timeline = createSessionTimeline()
  const thinking = () => timeline.snapshot().items.filter(item => item.kind === "activity").at(-1)?.thinking
  timeline.append(event("thought_delta", { text: "First thought" }))
  assert.equal(thinking(), true)
  timeline.append(event("tool_call", { callId: "run", name: "Run tests" }))
  assert.equal(thinking(), false)
  timeline.append(event("tool_result", { callId: "run", isError: false }))
  assert.equal(thinking(), false)
  timeline.append(event("thought_delta", { text: "Second thought" }))
  assert.equal(thinking(), true)
  timeline.append(event("assistant_delta", { text: "Answer" }))
  assert.equal(thinking(), false)
  timeline.append(event("thought_delta", { text: "Last thought" }))
  assert.equal(thinking(), true)
  timeline.append(event("assistant_message", { text: "Answer" }))
  assert.equal(thinking(), false)
})

test("invisible assistant whitespace never replaces the live indicator", () => {
  const timeline = createSessionTimeline()
  timeline.append(event("assistant_delta", { text: "\n" }))
  assert.deepEqual(timeline.snapshot().items, [])
  timeline.append(event("tool_call", { callId: "run", name: "Run" }))
  timeline.append(event("assistant_delta", { text: " " }))
  const last = timeline.snapshot().items.at(-1)
  assert.ok(last?.kind === "activity" && last.tools[0]?.state === "pending")
  timeline.append(event("assistant_delta", { text: "Done." }))
  const answer = timeline.snapshot().items.at(-1)
  assert.ok(answer?.kind === "message" && answer.text === " Done.")
})

test("Compact conversation tool_call sets compactionStartedAt and is hidden from activity items", () => {
  const timeline = createSessionTimeline()
  timeline.append(event("tool_call", { callId: "read-1", name: "Read" }))
  timeline.append(event("tool_call", { callId: "compact-1", name: "Compact conversation" }))
  const snap = timeline.snapshot()
  assert.ok(snap.compactions.get("run")?.startedAt !== undefined, "compaction start should be set")
  const activities = snap.items.filter(i => i.kind === "activity")
  assert.ok(activities.length === 1 && activities[0].kind === "activity")
  const toolNames = activities[0].tools.map(t => t.name)
  assert.ok(!toolNames.includes("Compact conversation"), "compaction must not appear as a tool step")
  assert.ok(toolNames.includes("Read"), "other tools must still appear")
})

test("compactionStartedAt is cleared when the matching tool_result arrives", () => {
  const timeline = createSessionTimeline()
  timeline.append(event("tool_call", { callId: "compact-1", name: "Compact conversation" }))
  assert.ok(timeline.snapshot().compactions.has("run"))
  timeline.append(event("tool_result", { callId: "compact-1", isError: false }))
  assert.equal(timeline.snapshot().compactions.has("run"), false)
})

test("run terminal events clear an in-flight compaction regardless of matching tool_result", () => {
  for (const terminal of [
    event("assistant_message", { text: "Done" }),
    event("error", { message: "Failed" }),
    event("status", { status: "interrupted", message: "Stopped" }),
  ]) {
    const timeline = createSessionTimeline()
    timeline.append(event("tool_call", { callId: "compact-1", name: "Compact conversation" }))
    assert.ok(timeline.snapshot().compactions.has("run"))
    timeline.append(terminal)
    assert.equal(timeline.snapshot().compactions.has("run"), false,
      `compactionStartedAt should clear on ${terminal.kind} ${JSON.stringify(terminal.payload)}`)
  }
})

test("reloading with in-flight compaction events restores compactionStartedAt", () => {
  const startAt = "2026-01-01T00:00:00.000Z"
  const callEvent = { ...event("tool_call", { callId: "compact-1", name: "Compact conversation" }), createdAt: startAt }
  // No tool_result — compaction is still in flight
  const snap = createSessionTimeline([callEvent]).snapshot()
  assert.equal(snap.compactions.get("run")?.startedAt, startAt, "in-flight compaction must survive a full replay")
  // Followed by a result — compaction is finished
  const snap2 = createSessionTimeline([
    callEvent,
    event("tool_result", { callId: "compact-1", isError: false }),
  ]).snapshot()
  assert.equal(snap2.compactions.has("run"), false)
})

test("compaction only clears for the originating run, and repeated progress preserves its start", () => {
  const started = event("tool_call", { callId: "same", name: "Compact conversation" })
  const timeline = createSessionTimeline([started])
  timeline.append({ ...started, createdAt: "2026-01-01T00:00:01Z" })
  timeline.append(event("tool_result", { callId: "same" }, "other"))
  timeline.append(event("error", { message: "Other run failed" }, "other"))
  assert.equal(timeline.snapshot().compactions.get("run")?.startedAt, started.createdAt)
  timeline.append(event("status", { status: "idle" }))
  assert.equal(timeline.snapshot().compactions.has("run"), false)
})

test("recalls the newest prompt the user sent from this UI", () => {
  const timeline = createSessionTimeline()
  assert.equal(lastUserPrompt(timeline.snapshot()), undefined)
  timeline.append(event("user_message", { text: "First prompt" }, "first"))
  timeline.append(event("assistant_message", { text: "Done." }, "first"))
  assert.equal(lastUserPrompt(timeline.snapshot()), "First prompt")
  timeline.append(event("user_message", { text: "Second prompt" }, "second"))
  assert.equal(lastUserPrompt(timeline.snapshot()), "Second prompt")
  // Relayed and automatic messages are not what the user typed here.
  timeline.append(event("user_message", { text: "From Slack", slack: { channel: "C1" } }, "third"))
  timeline.append(event("user_message", { text: "Continue.", automatic: true }, "fourth"))
  assert.equal(lastUserPrompt(timeline.snapshot()), "Second prompt")
})

test("narration from a turn without deltas stays between its tool calls", () => {
  const tool = (callId: string) => event("tool_call", { callId, name: "Run command" })
  const done = (segments: string[]) => event("assistant_message", { text: segments.at(-1), segments })
  const shape = (events: SessionEvent[]) => sessionTimeline(events)
    .map(item => item.kind === "message" ? item.text : item.kind)
  const segments = ["Checking.", "Found it.", "Done."]
  // Before: a personal-secret turn stored no text until completion.
  assert.deepEqual(shape([tool("a"), tool("b"), done(segments)]), ["activity", ...segments])
  // Each complete message now arrives in order with the tool calls.
  assert.deepEqual(shape([
    event("assistant_segment", { text: "Checking." }), tool("a"),
    event("assistant_segment", { text: "Found it." }), tool("b"),
    event("assistant_segment", { text: "Done." }), done(segments),
  ]), ["Checking.", "activity", "Found it.", "activity", "Done."])
  // Identical narration separated by a tool call is a new message, not a duplicate.
  assert.deepEqual(shape([
    event("assistant_segment", { text: "Checking." }), tool("a"),
    event("assistant_segment", { text: "Checking." }), tool("b"),
    event("assistant_segment", { text: "Done." }), done(["Checking.", "Checking.", "Done."]),
  ]), ["Checking.", "activity", "Checking.", "activity", "Done."])
})

test("tool details as the server sends them skip the schema and read exactly as it reads them", () => {
  const schema = ToolActivityDetailsSchema as { safeParse: typeof ToolActivityDetailsSchema.safeParse }
  const parse = schema.safeParse
  let parsed = 0
  schema.safeParse = value => {
    parsed++
    return parse(value)
  }
  const read = (details: unknown) => {
    const [row] = sessionTimeline([event("tool_call", { callId: "a", name: "Tool", details })])
    return row.kind === "activity" ? row.tools[0].details : assert.fail("no tool row")
  }
  try {
    const edit = { path: "src/a.ts", oldText: null, newText: "b" }
    for (const details of [{ kind: "execute", command: "npm test", output: "ok", stderr: "", exitCode: 0 }, { kind: "edit", path: "src/a.ts" },
      { kind: "edit", path: "src/a.ts", edits: [edit, { ...edit, oldText: "a", truncated: true }], editsTruncated: false }, {}]) {
      assert.deepEqual(read(details), details)
    }
    assert.equal(parsed, 0)

    // Everything else has to come out as the schema alone would give it, one field at a time and then together.
    const text = (length: number) => "x".repeat(length)
    const values: unknown[] = [undefined, null, "", "x", "execute", "edit", 0, -1, 1.5, NaN, Infinity, 2 ** 53, true, false, {}, [], [edit],
      ...Object.values(TOOL_ACTIVITY_LIMITS).flatMap(limit => [text(limit), text(limit + 1)])]
    const cases: unknown[] = [null, "text", 5, [], [{ command: "ls" }], new Date(0), new Map(), Object.assign(Object.create(null), { command: "ls" }),
      new (class { command = "ls" })(), { command: "ls", then() {}, catch() {} }, { command: "ls", then: 1 }, { command: "ls", extra: true, edits: undefined },
      { edits: Array.from({ length: TOOL_ACTIVITY_LIMITS.edits }, () => edit) }, { edits: Array.from({ length: TOOL_ACTIVITY_LIMITS.edits + 1 }, () => edit) },
      { edits: [edit, null] }, { edits: [edit, "text"] }, { edits: [[]] }, { edits: [Object.assign(Object.create(null), edit)] }, { edits: new Array(2) }]
    for (const value of values) {
      for (const key of Object.keys(ToolActivityDetailsSchema.shape)) cases.push({ [key]: value }, { kind: "execute", command: "ls", [key]: value })
      for (const key of ["path", "oldText", "newText", "truncated", "extra"]) cases.push({ edits: [{ ...edit, [key]: value }] })
    }
    for (const details of cases) {
      const expected = parse(details)
      const actual = read(details)
      assert.deepEqual(actual, expected.success ? expected.data : undefined)
      // Key order is part of what the schema gives.
      assert.equal(JSON.stringify(actual), JSON.stringify(expected.success ? expected.data : undefined))
    }
  } finally {
    schema.safeParse = parse
  }
})

test("a reply is searched for page links once, not again for every later snapshot", () => {
  const page = crypto.randomUUID()
  const replies = Array.from({ length: 30 }, (_, i) => event("assistant_message", { text: `Reply ${i}.` }, `run-${i}`))
  const linking = event("assistant_message", { text: `See /artifacts/${page}` }, "linking")
  // An older reply can link a page that none of its rows show, so the search for its place never ends.
  const unplaced = event("assistant_message", { text: `Done. /artifacts/${crypto.randomUUID()}`, segments: ["Done."] }, "unplaced")
  const timeline = createSessionTimeline([...replies, linking, unplaced])
  const matchAll = String.prototype.matchAll
  let searches = 0
  String.prototype.matchAll = function (this: string, pattern: RegExp) {
    searches++
    return matchAll.call(this, pattern)
  }
  try {
    const shape = () => timeline.snapshot().items.map(item => item.kind === "page" ? item.artifactId : item.kind)
    const first = shape()
    assert.deepEqual(first.slice(-3), ["message", page, "message"])
    assert.equal(searches, replies.length + 2)
    // Each frame of a later reply reads that reply alone, as it has changed. Before, it read the whole conversation again.
    searches = 0
    for (const word of ["Still ", "working ", "on it."]) {
      timeline.append(event("assistant_delta", { text: word }, "later"))
      assert.deepEqual(shape(), [...first, "message"])
    }
    assert.equal(searches, 3)
    // A link split by a steer is still found across its two rows.
    const split = crypto.randomUUID()
    timeline.append(event("tool_call", { callId: "a", name: "Read" }, "later"))
    timeline.append(event("assistant_delta", { text: `Done. /artifacts/${split.slice(0, 18)}` }, "later"))
    timeline.append(event("user_message", { text: "And then?", steered: true }, "later"))
    timeline.append(event("assistant_delta", { text: split.slice(18) }, "later"))
    timeline.append(event("assistant_message", { text: `Done. /artifacts/${split}` }, "later"))
    assert.deepEqual(shape().slice(first.length), ["message", "activity", "message", "message", "message", split])
  } finally {
    String.prototype.matchAll = matchAll
  }
})

// Events with few distinct runs and tool calls, so they collide, plus the payloads the timeline has to turn away.
function generatedSession(seed: number, count: number): SessionEvent[] {
  let state = seed >>> 0
  const random = () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)]
  const chance = (odds: number) => random() < odds
  const hex = (length: number) => Array.from({ length }, () => Math.floor(random() * 16).toString(16)).join("")
  const pages = Array.from({ length: 4 }, () => `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`)
  const runs = [null, "r1", "r2", "r3", "r4"]
  // Every third session gives each tool call its own ID, so it runs past the cap on tool cards.
  const distinct = seed % 3 === 0
  const texts = ["", " ", "\n", "Hello", "Hello world. ", "Done.", "One\n\nTwo", `See /artifacts/${pages[0]} now`, `/ui/artifact?id=${pages[1].toUpperCase()}`,
    "tail /artif", `acts/${pages[2]}`, "x".repeat(70)]
  const edits = (path: string) => [{ path, oldText: "a", newText: "b" }]
  const details = [undefined, undefined, null, "text", [], {}, { kind: "execute", command: "ls -la" }, { kind: "execute" }, { kind: "edit", path: "src/a.ts" },
    { kind: "execute", output: "out", stderr: "err", exitCode: 1 }, { output: "x".repeat(TOOL_ACTIVITY_LIMITS.output + 1) }, { kind: "other" }, { path: "" },
    { exitCode: 1.5 }, { command: 5 }, { extra: true, command: "keep" }, { kind: undefined, command: "c" }, { editsTruncated: true },
    { kind: "edit", edits: edits("src/a.ts") }, { kind: "edit", edits: [{ path: "src/b.ts", oldText: null, newText: "b", truncated: true }], editsTruncated: true },
    { edits: Array.from({ length: 9 }, (_, i) => edits(`f${i}`)[0]) }, { edits: edits("") }, { edits: "text" },
    { kind: "edit", edits: Array.from({ length: 8 }, (_, i) => edits(`many/${Math.floor(random() * 300)}-${i}.ts`)[0]) }]
  const names = ["bash", "Read", "Edit", "mcp__slack__post_message", "Compact conversation", "Computer · browser", "run_tests", 7, undefined, "a title with (arguments) and /a/path"]
  const events: SessionEvent[] = []
  let at = Date.UTC(2026, 0, 1)
  let current: string | null = "r1"
  const callId = () => distinct ? `c${Math.floor(random() * 2000)}` : pick(["c1", "c2", "c3", "c4", "c5", "", 3])
  while (events.length < count) {
    if (chance(0.1)) current = pick(runs)
    const runId = chance(0.75) ? current : pick(runs)
    const roll = random()
    const [kind, payload]: [string, Record<string, unknown>] =
      roll < 0.26 ? ["tool_call", { callId: callId(), name: pick(names), details: pick(details) }]
      : roll < 0.44 ? ["tool_result", { callId: callId(), isError: pick([false, false, true, undefined]), details: pick(details) }]
      : roll < 0.54 ? ["assistant_delta", { text: pick(texts) }]
      : roll < 0.60 ? ["assistant_segment", { text: pick(texts) }]
      : roll < 0.66 ? ["thought_delta", { text: pick([...texts, 5, "y".repeat(3000)]) }]
      : roll < 0.70 ? ["assistant_message", { text: pick([...texts, undefined]),
        ...(chance(0.4) && { segments: pick([[], ["Hello", "Hello world. "], ["Hello world. ", "Done."], [" ", "Done."], ["One", 5, ""], "text"]) }),
        ...(chance(0.4) && { usage: pick([{ thoughtTokens: 12 }, { thoughtTokens: 0 }, { thoughtTokens: "x" }, null]) }),
        ...(chance(0.2) && { harnessId: "pi" }), ...(chance(0.1) && { sourceRunId: "copied" }) }]
      : roll < 0.75 ? ["user_message", { text: pick(texts), ...(chance(0.15) && { automatic: true, scheduled: chance(0.5) }), ...(chance(0.15) && { steered: true }),
        ...(chance(0.15) && { source: "slack" }), ...(chance(0.2) && { slack: pick([{ mine: false, senderId: "U1" }, { mine: true, senderId: "U2" }, { senderId: "U3" }, "raw"]) }),
        ...(chance(0.1) && { sourceRunId: "copied" }) }]
      : roll < 0.82 ? ["status", { status: pick(["queued", "running", "idle", "error", "interrupted", "waiting", undefined]), ...(chance(0.3) && { message: pick(texts) }),
        ...(chance(0.1) && { botChatPreviousHarness: pick(["codex", "claude-code", 4]) }) }]
      : roll < 0.85 ? ["plan", { entries: pick([[], [{ content: "Step", status: "pending" }], [{ content: "", status: "pending" }],
        [{ content: "A", status: "completed", priority: "high" }, { other: 1 }], "text", Array.from({ length: 33 }, () => ({ content: "x", status: "pending" }))]) }]
      : roll < 0.87 ? ["error", { message: pick(texts) }]
      : roll < 0.90 ? ["task_started", { taskId: pick(["t1", "t2", "t3", undefined]), text: "Task started" }]
      : roll < 0.93 ? ["task_result", { taskId: pick(["t1", "t2", "t3", undefined]), text: "Task finished" }]
      : roll < 0.95 ? ["gateway_artifact", { artifactId: pick([...pages, pages[0].toUpperCase(), 5]) }]
      : roll < 0.96 ? ["generated_image", { name: pick([`image-${pages[0]}.png`, "../private"]), ...(chance(0.3) && { sourceSession: "original" }) }]
      : roll < 0.97 ? ["shared_file", { name: pick([`${pages[1]}.mp4`, `${pages[2]}.mp4`, "../x.mp4"]), kind: "video", mimeType: "video/mp4", size: 100, filename: "demo.mp4" }]
      : roll < 0.98 ? ["artifact_published", pick([{ id: pages[3], name: "notes.md", path: "reports/notes.md", size: 12 }, { id: 4 }])]
      : roll < 0.985 ? ["preview_published", pick([{ id: `${"a".repeat(32)}-${"b".repeat(16)}`, name: "App", port: 3000 }, {}])]
      : [pick(["harness_switched", "approval_request", "sandbox_resumed", "conversation_changed"]), { text: pick(texts), message: "Switched" }]
    at += 1 + Math.floor(random() * 5000)
    const seq = events.length + 1
    // A few events repeat an earlier ID or have none.
    const id = chance(0.02) ? "" : chance(0.03) ? `e${1 + Math.floor(random() * seq)}` : `e${seq}`
    events.push({ id, seq, sessionId: pick(["session", "session", "session", "other"]), runId, kind, payload, createdAt: new Date(at).toISOString() } as SessionEvent)
  }
  return events
}

test("generated sessions read as they did before activities were built in place, and rows handed out never change", () => {
  type Snapshot = ReturnType<ReturnType<typeof createSessionTimeline>["snapshot"]>
  // Maps, sets and keys that hold undefined all count, and key order does not.
  const canonical = (value: unknown) => JSON.stringify(value, (_key, part: unknown) => {
    if (part === undefined) return "#undefined"
    if (part instanceof Map) return { "#map": [...part] }
    if (part instanceof Set) return { "#set": [...part] }
    if (!part || typeof part !== "object" || Array.isArray(part)) return part
    return Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : 1))
  })
  // Which rows, tool lists and tools of a snapshot are the very objects the one before it held. React redraws by this.
  const reused = (before: Snapshot, after: Snapshot) => {
    const rows = new Map(before.items.map((item, index) => [item, index]))
    const lists = new Set(before.items.flatMap(item => item.kind === "activity" ? [item.tools] : []))
    const tools = new Set(before.items.flatMap(item => item.kind === "activity" ? item.tools : []))
    return after.items.map(item => [rows.get(item) ?? -1, ...(item.kind === "activity" ? [lists.has(item.tools), ...item.tools.map(tool => tools.has(tool))] : [])])
  }
  let omitted = 0
  const digests = Array.from({ length: 12 }, (_, index) => {
    const seed = index + 1
    const events = generatedSession(seed, 60 + (seed * 97) % 300 + (seed % 3 === 0 ? 1200 : 0))
    const loaded = seed % 4 === 0 ? 0 : Math.floor(events.length * ((seed * 7) % 10) / 10)
    const timeline = createSessionTimeline(events.slice(0, loaded))
    const hash = createHash("sha256")
    const kept: [Snapshot["items"], Snapshot["items"]][] = []
    let previous = timeline.snapshot()
    const check = () => {
      const snapshot = timeline.snapshot()
      // The digests were recorded before a snapshot said which event it had read up to. That is checked on its own below.
      const { latestSeq: _latestSeq, ...recorded } = snapshot
      hash.update(canonical([recorded, reused(previous, snapshot), transcriptRows(snapshot, { shared: false }),
        transcriptRows(snapshot, { shared: true, activeRunId: "r1" }), stoppedReplies(snapshot), hasOtherSpeakers(snapshot.items), lastUserPrompt(snapshot)]))
      if (kept.length < 40) kept.push([snapshot.items, structuredClone(snapshot.items)])
      previous = snapshot
    }
    check()
    for (let i = loaded; i < events.length; i++) {
      hash.update(String(timeline.append(events[i])))
      // Several events can land between two frames, so snapshots come at uneven steps.
      if ((i * 2654435761 + seed) % (seed % 3 === 0 ? 29 : 2 + seed % 9) === 0) check()
    }
    check()
    for (const [items, copy] of kept) assert.deepEqual(items, copy)
    assert.equal(previous.latestSeq, events.length)
    omitted += previous.items.reduce((sum, item) => sum + (item.kind === "activity" ? item.omitted : 0), 0)
    return hash.digest("hex").slice(0, 12)
  })
  assert.ok(omitted > 0)
  // Recorded on main at 2c50780b, before this file's timeline changed. A different digest means a session reads differently.
  assert.deepEqual(digests, ["31d844614feb", "a43463d9bda2", "b5e8eb93919c", "d4fd2985ef8a", "87c822e86656", "1cf5e7a19aeb",
    "7bb1eb35d31a", "2e370a8380bc", "433c3c40ab8f", "35231a981916", "d30b39e6aad0", "907e0c204a8a"])
})

test("a sent message is known in the conversation by its run and its place, never by its words", () => {
  const said = (seq: number, runId: string, payload: SessionEvent["payload"] = {}): SessionEvent =>
    ({ ...event("user_message", { text: "same words", userAuthored: true, ...payload }, runId), id: `event-${seq}`, seq })
  const timeline = (...events: SessionEvent[]) => createSessionTimeline(events).snapshot()
  const send = (key: string, after: number, runId?: string) => ({ key, after, runId, text: "same words", mentions: [], at: new Date(0).toISOString() })
  // Before the server answers, the first message written in this UI after the tap is the one. Slack's and the server's own are not.
  const early = timeline(said(1, "run-0"), said(2, "run-s", { source: { kind: "slack" } }), said(3, "run-w", { automatic: true }), said(4, "run-1"))
  assert.deepEqual([...recordedSends(early, [send("a", 1)])], [["a", 4]])
  assert.deepEqual([...recordedSends(timeline(said(1, "run-0")), [send("a", 1)])], [])
  // Once it has, only a message of that run will do, and a steered one shares its run with an earlier message.
  assert.deepEqual([...recordedSends(early, [send("a", 1, "run-2")])], [])
  const steered = timeline(said(1, "run-0"), said(2, "run-0", { steered: true }))
  assert.deepEqual([...recordedSends(steered, [send("a", 1, "run-0")])], [["a", 2]])
  assert.deepEqual([...recordedSends(steered, [send("a", 2, "run-0")])], [])
  // Two sends from before the same message: the first takes it, and once it is done with, the second cannot.
  const two = [send("a", 1, "run-1"), send("b", 1)]
  assert.deepEqual([...recordedSends(early, two)], [["a", 4]])
  assert.deepEqual(unrecordedSends(early, two), [{ ...send("b", 1), after: 4 }])
  assert.equal(unrecordedSends(early, [send("b", 4)]).length, 1)
  // A send from before the recorded one keeps its place: its own message may only not have arrived yet.
  assert.deepEqual(unrecordedSends(early, [send("z", 1, "run-late"), send("a", 1, "run-1"), send("b", 1)]),
    [send("z", 1, "run-late"), { ...send("b", 1), after: 4 }])
  // A message read from a Slack thread has no place of its own and can be drawn last.
  const thread = timeline(said(5, "run-0"))
  const fromSlack = { ...thread, items: [...thread.items, { kind: "message" as const, text: "from Slack", event: { ...said(0, "run-s"), id: "slack" } }] }
  assert.equal(lastSentSeq(fromSlack), 5)
  // What is still on its way is drawn last, as the person's newest message.
  const shown = withPendingSends(early, "sample", [send("a", 1, "run-1"), send("b", 4)])
  assert.deepEqual(shown.items.slice(-1).map(item => item.kind === "message" && item.event.id), ["pending-b"])
  assert.equal(shown.lastUserMessageId, "pending-b")
  assert.equal(withPendingSends(early, "sample", [send("a", 1, "run-1")]), early)
})
