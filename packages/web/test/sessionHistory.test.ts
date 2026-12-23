import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionSchema } from "@moyai/shared"
import { filterHistoryRows, goalSessions, historyRows, rowState, SessionHistory, timeAgo } from "../src/components/SessionHistory"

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

test("existing automatic titles drop Slack markup and raw links; renamed titles stay as typed", () => {
  const slack = { ...first, id: "slack", title: "Slack · <https://moyai.internal.litellm.ai/sessions/sess", lastUserMessage: undefined }
  const linear = { ...first, id: "linear", title: "https://linear.app/litellm-ai/issue/LIT-12169/unify-auth", lastUserMessage: undefined }
  const renamed = { ...first, id: "renamed", title: ":thread: kept &amp; as typed", titleEdited: true, lastUserMessage: undefined }
  const titles = Object.fromEntries(historyRows([slack, linear, renamed], new Set(["slack"])).map(r => [r.session.id, r.title]))
  assert.deepEqual(titles, { slack: "moyai.internal.litellm.ai", linear: "LIT-12169 unify auth", renamed: ":thread: kept &amp; as typed" })
  const greeting = { ...first, id: "greeting", title: "Slack · <@U1> hi", lastUserMessage: { at: original, text: "<@U1> look at &lt;https://github.com/BerriAI/moyai/pull/9&gt;" } }
  const [row] = historyRows([greeting], new Set(["greeting"]))
  assert.equal(row.title, "look at BerriAI/moyai#9")
  assert.equal(row.preview, "")
})

test("nests child sessions under their parent; orphans stay top-level", () => {
  const parent = { ...first, id: "parent", title: "Build the dashboard" }
  const child = { ...first, id: "child", title: "Write the API layer", parentSessionId: "parent",
    status: "running" as const, lastUserMessage: { at: later, text: "Write the API layer" } }
  const orphan = { ...first, id: "orphan", title: "Stray child", parentSessionId: "missing" }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, child, orphan], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  }))
  // Nesting communicates the relationship without a source label on either row.
  assert.match(markup, /aria-label="Child sessions of Build the dashboard"/)
  assert.match(markup, /session-children[^>]*>.*Write the API layer/s)
  assert.doesNotMatch(markup, /lucide-(message-square|git-branch)|(?:Commit|Child)</)
  assert.match(markup, /class="session-title">Build the dashboard<\/span>.*?<time[^>]*dateTime="2026-11-22T12:00:00Z"/is)
  assert.match(markup, /session-spinner.*class="session-title">Write the API layer<\/span>.*?<time[^>]*data-tone="working"[^>]*>Working/is)
  // Only the parent and the orphan appear as top-level rows (child is newer but must not lead).
  const topLevel = markup.split('class="session-children"')[0]
  assert.match(topLevel, /Build the dashboard/)
  assert.doesNotMatch(topLevel, /Write the API layer</)
  assert.match(markup, /Stray child/)
  // Search results stay flat so the first visible row is the one Enter opens (results[0]).
  const flatMarkup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, child, orphan], new Set()), flat: true, selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  }))
  assert.doesNotMatch(flatMarkup, /class="session-children"/)
  assert.doesNotMatch(flatMarkup, /lucide-(message-square|git-branch)|(?:Commit|Child)</)
  assert.ok(flatMarkup.indexOf("Write the API layer") < flatMarkup.indexOf("Build the dashboard"))
})

test("groups pinned sessions first; search results stay flat", () => {
  const pinned = { ...first, id: "pinned", title: "Keep this handy", pinned: true }
  const recent = { ...first, id: "recent", title: "Publish notes", lastUserMessage: { at: later, text: "Share the draft" } }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([pinned, recent], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  }))
  // The pinned session leads in its own group even though the other session is newer.
  assert.match(markup, /<summary>Pinned/)
  assert.ok(markup.indexOf("Keep this handy") < markup.indexOf("Publish notes"))
  assert.match(markup, /aria-label="Unpin session: Keep this handy"[^>]*aria-pressed="true"/)
  assert.match(markup, /aria-label="Pin session: Publish notes"/)
  const flatMarkup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([pinned, recent], new Set()), flat: true, selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  }))
  assert.doesNotMatch(flatMarkup, /<summary>Pinned/)
  assert.ok(flatMarkup.indexOf("Publish notes") < flatMarkup.indexOf("Keep this handy"))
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
    rows, selected: session.id, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  }))
  assert.match(markup, /aria-current="page"/)
  assert.match(markup, /aria-label="From Slack"/)
  assert.match(markup, /data-tone="attention"[^>]*>Needs approval/)
  assert.match(markup, /<time[^>]*dateTime="2026-11-24T12:00:00Z"/i)
  assert.doesNotMatch(markup, /class="session-preview"/)
})

test("manual titles take precedence over Slack cleanup and greetings", () => {
  for (const title of ["Hello", "Slack · release"]) {
    const [row] = historyRows([{ ...first, title, titleEdited: true }], new Set([first.id]))
    assert.equal(row.title, title)
    assert.equal(row.preview, first.lastUserMessage?.text)
  }
})

test("folders reveal the active session, keep unrecognized IDs visible and do not hide search matches", () => {
  const props = {
    rows: historyRows([{ ...first, folderId: "work", title: "Release" },
      { ...first, id: "other", folderId: "legacy", title: "Unfiled" }], new Set()),
    folders: [{ id: "work", name: "Work" }, { id: "empty", name: "Personal" }],
    selected: first.id, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  }
  const markup = renderToStaticMarkup(createElement(SessionHistory, props))
  assert.match(markup, /aria-expanded="true"/)
  assert.match(markup, /folder-history.*Actions for Release/s)
  assert.match(markup, /Actions for Personal/)
  assert.match(markup, /Actions for Unfiled/)
  const search = renderToStaticMarkup(createElement(SessionHistory, { ...props, selected: null, flat: true }))
  assert.doesNotMatch(search, /folder-link/)
  assert.match(search, /Actions for Release/)
})

test("pinned sessions inside folders surface above folders instead of being hidden", () => {
  const pinnedInFolder = { ...first, id: "pinned-work", folderId: "work", title: "Urgent pin", pinned: true }
  const unpinnedInFolder = { ...first, id: "other-work", folderId: "work", title: "Backlog item" }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([pinnedInFolder, unpinnedInFolder], new Set()),
    folders: [{ id: "work", name: "Work" }],
    selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  }))
  assert.match(markup, /<summary>Pinned/)
  assert.ok(markup.indexOf("Urgent pin") < markup.indexOf("folder-link"))
  assert.doesNotMatch(markup, /Backlog item/)
  // It keeps its place in the folder too, and a pinned session that is running stays out of Working.
  const open = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([{ ...pinnedInFolder, status: "running" as const }, unpinnedInFolder], new Set()),
    folders: [{ id: "work", name: "Work" }],
    selected: "other-work", onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  }))
  assert.match(open.split("folder-link")[1], /<small>2<\/small>.*folder-history.*Urgent pin/s)
  assert.doesNotMatch(open, /<summary>Working/)
})

test("an empty project in session history tells users to move sessions to a project", () => {
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (html: string) => { window: Window & typeof globalThis }
  }
  const dom = new JSDOM("<div id='root'></div>")
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  const reactGlobals = globalThis as Record<string, unknown>
  const previousActEnvironment = reactGlobals.IS_REACT_ACT_ENVIRONMENT
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  reactGlobals.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.getElementById("root")!
  const root = createRoot(container)
  try {
    act(() => root.render(createElement(SessionHistory, {
      rows: [], folders: [{ id: "work", name: "Work" }],
      selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
    })))
    const project = container.querySelector<HTMLButtonElement>("button[aria-expanded=false]")
    assert.ok(project)
    act(() => project.click())
    assert.match(container.textContent ?? "", /Choose “Move to project” on a session/)
  } finally {
    act(() => root.unmount())
    globalThis.window = previousWindow
    globalThis.document = previousDocument
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    dom.window.close()
  }
})

test("the goals list keeps only sessions still working toward a goal, latest progress first", () => {
  const goal = {
    objective: "Keep main green", criteria: [{ text: "CI green", status: "pending" as const }], state: "active" as const, note: "",
    ticks: 3, maxTicks: null, expiresAt: null, updatedAt: "2026-12-17T10:00:00Z",
  }
  const active = { ...first, id: "active", goal }
  const blocked = { ...first, id: "blocked", goal: { ...goal, state: "blocked" as const, updatedAt: "2026-12-17T11:00:00Z" } }
  const verifying = { ...first, id: "verifying", goal: { ...goal, state: "verifying" as const, updatedAt: "2026-12-17T12:00:00Z" } }
  const done = { ...first, id: "done", goal: { ...goal, state: "done" as const } }
  const none = { ...first, id: "none" }
  assert.deepEqual(goalSessions([active, done, none, blocked, verifying]).map(s => s.id), ["verifying", "blocked", "active"])
})

test("large child families collapse behind a toggle and page when expanded", () => {
  const parent = { ...first, id: "parent", title: "Fan out" }
  const kids = Array.from({ length: 200 }, (_, i) => ({ ...first, id: `kid-${i}`, title: `Kid ${i}`, parentSessionId: "parent" }))
  const props = { rows: historyRows([parent, ...kids], new Set()), onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {} }
  const collapsed = renderToStaticMarkup(createElement(SessionHistory, { ...props, selected: null }))
  assert.match(collapsed, /aria-expanded="false"[^>]*>.*200 child sessions/s)
  assert.doesNotMatch(collapsed, /Kid \d/)
  // Opening a child auto-expands its family and keeps it visible even past the first page.
  const active = renderToStaticMarkup(createElement(SessionHistory, { ...props, selected: "kid-150" }))
  assert.match(active, /aria-expanded="true"/)
  assert.match(active, /Show/)
  assert.ok((active.match(/class="sidebar-session"/g) ?? []).length < 200)
})

test("rows say whether work is in progress, needs you, or just finished", () => {
  const now = Date.parse("2026-11-25T13:00:00Z")
  const sent = new Date(original)
  const state = (patch: Partial<typeof first>) => rowState({ ...first, ...patch }, sent, now)
  assert.deepEqual(state({ status: "running" }), { tone: "working", label: "Working" })
  assert.deepEqual(state({ status: "waiting_approval" }), { tone: "attention", label: "Needs approval" })
  assert.deepEqual(state({ status: "failed" }), { tone: "failed", label: "Failed" })
  assert.deepEqual(state({ status: "idle", latestEventSeq: 4 }), { tone: "finished", label: "Finished" })
  assert.deepEqual(state({ status: "idle", latestEventSeq: 4, lastUserMessage: undefined }), { tone: "finished", label: "Finished" })
  assert.deepEqual(state({ status: "archived" }), { tone: "quiet", label: "Archived" })
  const goal = { objective: "Ship", criteria: [], state: "paused" as const, note: "", ticks: 1, maxTicks: null, expiresAt: null, updatedAt: original }
  assert.deepEqual(state({ status: "idle", latestEventSeq: 4, goal }), { tone: "quiet", label: "Goal paused" })
  assert.deepEqual(state({ status: "idle", latestEventSeq: 4, lastActiveAt: "2026-11-24T12:00:00Z" }), { tone: "quiet", label: timeAgo(sent, now) })
  assert.deepEqual(state({ status: "idle", latestEventSeq: 0 }), { tone: "quiet", label: timeAgo(sent, now) })
  assert.deepEqual(state({ status: "idle", latestEventSeq: 1, linkedFromSessionId: "source", lastUserMessage: undefined }), { tone: "quiet", label: timeAgo(sent, now) })
  assert.deepEqual(state({ status: "idle", latestEventSeq: 9, linkedFromSessionId: "source" }), { tone: "finished", label: "Finished" })
  assert.equal(timeAgo(new Date(now - 3 * 60_000), now), "3 minutes ago")
  assert.equal(timeAgo(new Date(now - 2 * 3600_000), now), "2 hours ago")
})

test("pull requests show as a count and history is one recent list", () => {
  const withPrs = { ...first, pullRequests: [
    { repository: "o/r", prNumber: 1, branch: "a", status: "open" },
    { repository: "o/r", prNumber: 2, branch: "b", status: "merged" },
  ] }
  const older = { ...first, id: "older", createdAt: "2026-10-01T12:00:00Z", lastUserMessage: { at: "2026-10-01T12:00:00Z", text: "Old" } }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([withPrs, older], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  }))
  assert.match(markup, /data-state="open" aria-label="2 pull requests, open"/)
  assert.equal(markup.match(/<summary>/g)?.length, 1)
  assert.match(markup, /<summary>Recent<small>2<\/small>/)
})

test("the pull request badge takes GitHub's state: open, then merged, then closed", () => {
  const badge = (statuses: string[]) => renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([{ ...first, pullRequests: statuses.map((status, index) =>
      ({ repository: "o/r", prNumber: index + 1, branch: `b${index}`, status })) }], new Set()),
    selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  })).match(/class="session-prs" data-state="(\w+)"/)?.[1]
  assert.equal(badge(["closed", "open"]), "open")
  assert.equal(badge(["closed", "merged"]), "merged")
  assert.equal(badge(["closed"]), "closed")
  assert.equal(badge([]), undefined)
})

test("a teammate's session names who started it and offers no owner actions", () => {
  const shared = { ...first, id: "shared", title: "Fix billing", sharedBy: "Olivia Owner" }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([shared], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
  }))
  assert.match(markup, /<summary>Recent/)
  assert.match(markup, /Started by Olivia Owner</)
  assert.match(markup, /From Slack/)
  // They can pin it for themselves, but not rename, move or delete it.
  assert.match(markup, /Pin session: Fix billing/)
  assert.doesNotMatch(markup, /Actions for/)
})

test("work in progress gets its own group between Pinned and Recent, and stays in its folder too", () => {
  const props = { selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {} }
  const pinned = { ...first, id: "pinned", title: "Pinned and running", pinned: true, status: "running" as const }
  const running = { ...first, id: "running", title: "Deploy the fix", status: "running" as const }
  const parent = { ...first, id: "parent", title: "Plan the launch" }
  const child = { ...first, id: "child", title: "Draft the notes", parentSessionId: "parent", status: "running" as const }
  const idle = { ...first, id: "idle", title: "Old question" }
  const markup = renderToStaticMarkup(createElement(SessionHistory, { ...props, rows: historyRows([pinned, running, parent, child, idle], new Set()) }))
  assert.deepEqual([...markup.matchAll(/<summary>(\w+)<small>(\d+)/g)].map(match => `${match[1]} ${match[2]}`), ["Pinned 1", "Working 2", "Recent 1"])
  const [, pinnedGroup, workingGroup, recentGroup] = markup.split("<summary>")
  // Pinned wins over Working, and a parent follows its running child into Working.
  assert.match(pinnedGroup, /Pinned and running/)
  assert.match(workingGroup, /Deploy the fix/)
  assert.match(workingGroup, /Plan the launch.*session-children.*Draft the notes/s)
  assert.match(recentGroup, /Old question/)
  assert.doesNotMatch(recentGroup, /Plan the launch|Deploy the fix/)
  // Search results stay one flat list.
  const search = renderToStaticMarkup(createElement(SessionHistory, { ...props, flat: true, rows: historyRows([running, idle], new Set()) }))
  assert.doesNotMatch(search, /<summary>Working/)

  // A working session in a folder shows in Working and keeps its place in the folder.
  const filed = renderToStaticMarkup(createElement(SessionHistory, { ...props, selected: "idle", folders: [{ id: "work", name: "Work" }],
    rows: historyRows([{ ...parent, folderId: "work" }, { ...child, folderId: "work" }, { ...idle, folderId: "work" },
      { ...running, id: "loose", title: "Unfiled and running" }], new Set()) }))
  const [lead, folder] = filed.split("folder-link")
  assert.match(lead, /<summary>Working<small>2<.*Plan the launch.*Draft the notes/s)
  assert.match(folder, /<small>3<\/small>.*folder-history.*Plan the launch.*Draft the notes/s)
  assert.match(folder, /folder-history.*Old question/s)
  // One outside any folder is not repeated under Recent.
  assert.equal(filed.match(/class="session-title">Unfiled and running</g)?.length, 1)
  assert.doesNotMatch(filed, /<summary>Recent/)
})

test("the Recent filter narrows only Recent and is built from the rows Recent actually shows", () => {
  const props = { selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {} }
  const mine = { ...first, id: "mine", title: "My own work" }
  const theirs = { ...first, id: "theirs", title: "Their request", sharedBy: "Olivia Owner" }
  const theirsRunning = { ...first, id: "busy", title: "Their running work", sharedBy: "Olivia Owner", status: "running" as const }
  const rows = historyRows([mine, theirs, theirsRunning], new Set())
  type FilterRow = Pick<(typeof rows)[number], "session" | "isSlack">
  const control = (matches: (row: FilterRow) => boolean, label = "Mine") => (given: FilterRow[]) => {
    seen = given.map(row => row.session.id)
    return { matches, label, menu: createElement("button", { className: "session-filter" }), onClear() {} }
  }
  let seen: string[] = []
  const markup = renderToStaticMarkup(createElement(SessionHistory, { ...props, rows, recent: control(row => !row.session.sharedBy) }))
  assert.match(markup, /<summary>Working<small>1<.*Their running work/s)
  assert.match(markup, /<summary>Recent<small>1<\/small>.*class="session-filter-label">Mine<\/span><\/summary><button class="session-filter">/s)
  assert.match(markup, /My own work/)
  assert.doesNotMatch(markup, /Their request/)
  // The control sees the settled rows only, never the working one.
  assert.deepEqual(seen.sort(), ["mine", "theirs"])
  const none = renderToStaticMarkup(createElement(SessionHistory, { ...props, rows, recent: control(() => false) }))
  assert.match(none, /<summary>Recent<small>0<.*No sessions match this filter\..*Clear filter/s)
  // With nothing filtered there is no label, and search ignores the filter.
  const off = renderToStaticMarkup(createElement(SessionHistory, { ...props, rows, recent: control(() => true, "") }))
  assert.doesNotMatch(off, /session-filter-label|No sessions match/)
  const search = renderToStaticMarkup(createElement(SessionHistory, { ...props, rows, flat: true, recent: control(() => false) }))
  assert.match(search, /Their request/)
  assert.doesNotMatch(search, /session-filter/)
  // A child whose parent is filed in a folder stands alone in Recent, so it is offered to the filter; a nested child is not.
  const filedParent = { ...first, id: "filed", title: "Filed parent", folderId: "work" }
  const loose = { ...first, id: "loose", title: "Unfiled child", parentSessionId: "filed" }
  const nested = { ...first, id: "nested", title: "Nested child", parentSessionId: "mine" }
  renderToStaticMarkup(createElement(SessionHistory, { ...props, folders: [{ id: "work", name: "Work" }],
    rows: historyRows([filedParent, loose, mine, nested], new Set()), recent: control(() => true, "") }))
  assert.deepEqual(seen.sort(), ["loose", "mine"])
})
