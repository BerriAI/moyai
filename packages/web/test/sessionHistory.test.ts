import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionSchema } from "@moyai/shared"
import { filterHistoryRows, goalSessions, historyRows, SessionHistory } from "../src/components/SessionHistory"

const original = "2026-11-22T12:00:00Z"
const later = "2026-11-24T12:00:00Z"
const first = SessionSchema.parse({
  id: "first", title: "Slack · can we fix this", userId: "person", modelId: "test", harnessId: "test", blueprintId: "test",
  createdAt: original, updatedAt: "2026-11-25T12:00:00Z", lastActiveAt: "2026-11-25T12:00:00Z",
  lastUserMessage: { at: original, text: "The recording will not open" },
})

test("background activity cannot reorder history or take the place of a preview", () => {
  const recent = { ...first, id: "recent", title: "Publish notes", lastUserMessage: { at: later, text: "Share the draft" } }
  const legacy = { ...first, id: "legacy", createdAt: "2026-11-23T12:00:00Z", lastUserMessage: undefined }
  const rows = historyRows([first, legacy, recent], new Set(["first"]))
  assert.deepEqual(rows.map(r => r.session.id), ["recent", "legacy", "first"])
  assert.equal(rows[0].preview, "Share the draft")
  assert.equal(rows[1].sent.toISOString(), new Date(legacy.createdAt).toISOString())
  assert.equal(rows[2].title, first.lastUserMessage?.text)
  assert.equal(rows[2].preview, "")
})

test("nests child sessions under their parent; orphans stay top-level", () => {
  const parent = { ...first, id: "parent", title: "Build the dashboard" }
  const child = { ...first, id: "child", title: "Write the API layer", parentSessionId: "parent",
    status: "running" as const, lastUserMessage: { at: later, text: "Write the API layer" } }
  const orphan = { ...first, id: "orphan", title: "Stray child", parentSessionId: "missing" }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, child, orphan], new Set()), selected: null, onOpen() {}, onDelete() {},
  }))
  // The child renders inside the parent's group, under the parent's day, labelled as a child.
  assert.match(markup, /aria-label="Child sessions of Build the dashboard"/)
  assert.match(markup, /session-children[^>]*>.*Write the API layer/s)
  assert.match(markup, /Child</)
  // Only the parent and the orphan appear as top-level rows (child is newer but must not lead).
  const topLevel = markup.split('class="session-children"')[0]
  assert.match(topLevel, /Build the dashboard/)
  assert.doesNotMatch(topLevel, /Write the API layer</)
  assert.match(markup, /Stray child/)
  // Search results stay flat so the first visible row is the one Enter opens (results[0]).
  const flatMarkup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, child, orphan], new Set()), flat: true, selected: null, onOpen() {}, onDelete() {},
  }))
  assert.doesNotMatch(flatMarkup, /class="session-children"/)
  assert.ok(flatMarkup.indexOf("Write the API layer") < flatMarkup.indexOf("Build the dashboard"))
})

test("keeps Slack formatting out of the title and avoids repeating an automatic title", () => {
  const session = { ...first, title: "Slack · *Example* [5:42 PM] Fix preview", status: "waiting_approval" as const,
    lastUserMessage: { at: later, text: "Fix preview on mobile" } }
  const rows = historyRows([session], new Set([session.id]))
  assert.equal(rows[0].title, "Fix preview")
  assert.equal(rows[0].preview, "")
  assert.deepEqual(filterHistoryRows(rows, "mobile"), rows)
  assert.deepEqual(filterHistoryRows(rows, "missing"), [])
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows, selected: session.id, onOpen() {}, onDelete() {},
  }))
  assert.match(markup, /aria-current="page"/)
  assert.match(markup, /data-status="waiting_approval">Needs approval/)
  assert.match(markup, /<time dateTime="2026-11-24T12:00:00Z"/i)
  assert.doesNotMatch(markup, /class="session-preview"/)
})

test("the goals list keeps only sessions still working toward a goal, latest progress first", () => {
  const goal = {
    objective: "Keep main green", criteria: ["CI green"], state: "active" as const, note: "",
    ticks: 3, maxTicks: 200, expiresAt: "2026-12-31T00:00:00Z", updatedAt: "2026-12-17T10:00:00Z",
  }
  const active = { ...first, id: "active", goal }
  const blocked = { ...first, id: "blocked", goal: { ...goal, state: "blocked" as const, updatedAt: "2026-12-17T11:00:00Z" } }
  const done = { ...first, id: "done", goal: { ...goal, state: "done" as const } }
  const none = { ...first, id: "none" }
  assert.deepEqual(goalSessions([active, done, none, blocked]).map(s => s.id), ["blocked", "active"])
})
