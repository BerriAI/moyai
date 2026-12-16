import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionActivity } from "../src/components/SessionActivity"
import { createSessionTimeline, selectLiveActivity } from "../src/components/sessionTimeline"
import type { SessionEvent } from "@moyai/shared"
import type { ToolStep } from "../src/components/sessionTimeline"

const command: ToolStep = { id: "a", name: "Run command", state: "pending", details: { command: "npm test", output: "Running specs" } }
const read: ToolStep = { id: "b", name: "Read", state: "done", details: { path: "src/app.ts" } }

test("one click reveals the command and its live output only once", () => {
  const html = renderToStaticMarkup(createElement(SessionActivity, {
    tools: [command], omitted: 0, running: true, active: true, thought: "Checking specs.",
  }))
  assert.equal(html.match(/<details/g)?.length, 1)
  assert.equal(html.match(/Running specs/g)?.length, 1)
  assert.equal(html.match(/role="status"/g)?.length, 1)
  assert.match(html, /Running <code>npm test/)
  assert.doesNotMatch(html, /Thinking|Working|live-tool-preview/)
})

test("live SessionActivity spinner and compaction banner cannot coexist", () => {
  // Build a timeline with a pending thought (live activity) during compaction.
  // The "Compact conversation" tool call sets the compaction; the thought_delta
  // creates an activity item with thinking=true.
  let seq = 0
  const evt = (kind: SessionEvent["kind"], payload: SessionEvent["payload"], runId = "run-1"): SessionEvent =>
    ({ id: `evt-${++seq}`, sessionId: "s1", runId, seq, kind, payload, createdAt: "2026-12-16T10:00:00.000Z" })

  const timeline = createSessionTimeline([
    evt("tool_call", { callId: "compact-1", name: "Compact conversation" }),
    evt("thought_delta", { text: "Condensing…" }),
  ]).snapshot()

  const compactionStartedAt = timeline.compactions.get("run-1")?.startedAt
  assert.ok(compactionStartedAt, "compaction must be active for this scenario")

  // Without compaction: the live activity should be active
  const withoutCompaction = selectLiveActivity(timeline.items, true, false, undefined)
  assert.ok(withoutCompaction, "live activity must be active when no compaction is in progress")

  // With compaction: the live activity spinner must be suppressed
  const withCompaction = selectLiveActivity(timeline.items, true, false, compactionStartedAt)
  assert.equal(withCompaction, undefined,
    "live activity must not be active while compaction banner renders — they cannot coexist")

  // Historical tool/activity content is still present in the timeline
  assert.ok(timeline.items.some(item => item.kind === "activity"),
    "activity entry must remain in the timeline even when its live state is suppressed")
})

test("live activity remains active when session is running without compaction", () => {
  let seq = 0
  const evt = (kind: SessionEvent["kind"], payload: SessionEvent["payload"], runId = "run-1"): SessionEvent =>
    ({ id: `evt-${++seq}`, sessionId: "s1", runId, seq, kind, payload, createdAt: "2026-12-16T10:00:00.000Z" })

  const timeline = createSessionTimeline([
    evt("tool_call", { callId: "tool-1", name: "Read" }),
  ]).snapshot()

  const active = selectLiveActivity(timeline.items, true, false, undefined)
  assert.ok(active, "live activity must be active during a normal run")
  assert.equal(active.kind, "activity")

  // SessionActivity renders the spinner only when active=true
  const html = renderToStaticMarkup(createElement(SessionActivity, {
    tools: active.tools, omitted: active.omitted, running: true, active: true,
  }))
  assert.equal(html.match(/role="status"/g)?.length, 1,
    "SessionActivity must show its live spinner when active=true")
})

test("compact groups expose named files, failed commands, reasoning and plans on demand", () => {
  const html = renderToStaticMarkup(createElement(SessionActivity, {
    tools: [read, { ...command, state: "failed", details: { command: "npm test", stderr: "Missing dependency", exitCode: 1 } }],
    omitted: 0, running: false, thought: "Check the package.", plan: [{ content: "Run tests", status: "in_progress" }],
    reasoningTokens: 355,
  }))
  assert.match(html, /1 read, 1 command/)
  assert.match(html, /1 failed/)
  assert.match(html, /Read <code>app.ts/)
  assert.match(html, /src\/app.ts/)
  assert.match(html, /Ran <code>npm test/)
  assert.match(html, /Missing dependency/)
  assert.match(html, /Run tests/)
  assert.match(html, /Check the package/)
  assert.match(html, /355 reasoning tokens/)
  assert.doesNotMatch(html, /spinning|Thinking|Working|Completed/)
})
