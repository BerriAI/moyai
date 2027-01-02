import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import test, { afterEach } from "node:test"
import { act, createElement, Profiler } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionSchema, type Session, type SessionFolder } from "@moyai/shared"
import { botChat, botSession, botSessions, filterableRows, filterHistoryRows, goalSessions, historyRows, madeLabel, personalSessions, rowState, SessionHistory, sessionBotId, sessionBotIds, shortTime, timeAgo, workingFamilies } from "../src/components/SessionHistory"
import { sessionPress } from "../src/components/SessionHistory"
import { HomeActivity } from "../src/components/HomeActivity"
import { boardTasks } from "../src/components/kanbanState"
import { UnseenSessions } from "../src/desktop"
import { forgetSidebarOpen, setSidebarOpen } from "../src/sidebarOpenState"

// Open and closed choices are remembered across mounts, so each test starts without any.
afterEach(forgetSidebarOpen)

const original = "2026-11-22T12:00:00Z"
const later = "2026-11-24T12:00:00Z"
const first = SessionSchema.parse({
  id: "first", title: "Slack · can we fix this", userId: "person", modelId: "test", harnessId: "test", blueprintId: "test",
  // Active recently: quiet fixtures should exercise Recent, not the auto-archive of long-inactive families.
  createdAt: original, updatedAt: "2026-11-25T12:00:00Z", lastActiveAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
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

test("a row shows the last picture or video its session showed", () => {
  const render = (proof?: string) => renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([{ ...first, id: "s 1", proof }], new Set()), selected: "", onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.match(render("images/image-1.png"), /class="session-proof" aria-hidden="true"><img src="\/api\/sessions\/s%201\/thumbnails\/images\/image-1\.png" alt=""/)
  // A video has no still, so the row asks the server for nothing.
  const video = render("media/00000000-0000-4000-8000-000000000000.mp4")
  assert.match(video, /class="session-proof" aria-hidden="true"><svg[^>]*lucide-play/)
  assert.doesNotMatch(video, /thumbnails/)
  assert.doesNotMatch(render(), /session-proof/)
})

test("nests child sessions under their parent; orphans stay top-level", () => {
  const parent = { ...first, id: "parent", title: "Build the dashboard" }
  const child = { ...first, id: "child", title: "Write the API layer", parentSessionId: "parent",
    status: "running" as const, lastUserMessage: { at: later, text: "Write the API layer" } }
  const orphan = { ...first, id: "orphan", title: "Stray child", parentSessionId: "missing" }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, child, orphan], new Set()), selected: "child", onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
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
    rows: historyRows([parent, child, orphan], new Set()), flat: true, selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.doesNotMatch(flatMarkup, /class="session-children"/)
  assert.doesNotMatch(flatMarkup, /lucide-(message-square|git-branch)|(?:Commit|Child)</)
  assert.ok(flatMarkup.indexOf("Write the API layer") < flatMarkup.indexOf("Build the dashboard"))
})

test("groups pinned sessions first; search results stay flat", () => {
  const pinned = { ...first, id: "pinned", title: "Keep this handy", pinned: true }
  const recent = { ...first, id: "recent", title: "Publish notes", lastUserMessage: { at: later, text: "Share the draft" } }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([pinned, recent], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  // The pinned session leads in its own group even though the other session is newer.
  assert.match(markup, /<summary>Pinned/)
  assert.ok(markup.indexOf("Keep this handy") < markup.indexOf("Publish notes"))
  assert.match(markup, /aria-label="Unpin session: Keep this handy"[^>]*aria-pressed="true"/)
  assert.match(markup, /aria-label="Pin session: Publish notes"/)
  const flatMarkup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([pinned, recent], new Set()), flat: true, selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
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
    rows, selected: session.id, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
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
    selected: first.id, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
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
    selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.match(markup, /<summary>Pinned/)
  assert.ok(markup.indexOf("Urgent pin") < markup.indexOf("folder-link"))
  assert.doesNotMatch(markup, /Backlog item/)
  // With the folder open, the pinned session is neither listed nor counted there.
  const open = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([pinnedInFolder, unpinnedInFolder], new Set()), folders: [{ id: "work", name: "Work" }],
    selected: unpinnedInFolder.id, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.match(open.split("folder-link")[1], /<small>1<\/small>.*folder-history.*Backlog item/s)
  assert.equal(open.match(/class="session-title">Urgent pin</g)?.length, 1)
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
      selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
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
  const props = { rows: historyRows([parent, ...kids], new Set()), onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {} }
  const collapsed = renderToStaticMarkup(createElement(SessionHistory, { ...props, selected: null }))
  assert.match(collapsed, /aria-expanded="false"[^>]*>.*200 child sessions/s)
  assert.doesNotMatch(collapsed, /Kid \d/)
  // Opening a child auto-expands its family and keeps it visible even past the first page.
  const active = renderToStaticMarkup(createElement(SessionHistory, { ...props, selected: "kid-150" }))
  assert.match(active, /aria-expanded="true"/)
  assert.match(active, /Show/)
  assert.ok((active.match(/class="sidebar-session"/g) ?? []).length < 200)
})

test("a blocked child stays behind the collapsed toggle, and leads the first page once its family is open", () => {
  const parent = { ...first, id: "parent", title: "Fan out" }
  const kids = Array.from({ length: 60 }, (_, i) => ({ ...first, id: `kid-${i}`, title: `Kid ${i}`, parentSessionId: "parent" }))
  const blocked = { ...first, id: "kid-blocked", title: "Stuck kid", parentSessionId: "parent", needsYou: "Pick a region" }
  const render = (selected: string | null) => renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, ...kids.slice(0, 30), blocked, ...kids.slice(30)], new Set()),
    selected, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  // The family stays collapsed; the toggle alone says a child is waiting.
  const collapsed = render(null)
  assert.match(collapsed, /aria-expanded="false"[^>]*>.*61 child sessions · 1 needs you/s)
  assert.doesNotMatch(collapsed, /Stuck kid|Kid \d/)
  // Once open, the blocked child renders before every idle sibling.
  const markup = render("kid-59")
  assert.match(markup, /aria-expanded="true"[^>]*>.*61 child sessions · 1 needs you/s)
  const stuck = markup.indexOf("Stuck kid")
  assert.ok(stuck !== -1 && stuck < markup.indexOf("Kid "), "blocked child should lead the page")
})

test("rows say whether work is in progress, needs you, or just finished", () => {
  const now = Date.parse("2026-11-25T13:00:00Z")
  const sent = new Date(original)
  const state = (patch: Partial<typeof first>) => rowState({ ...first, ...patch }, sent, now)
  assert.deepEqual(state({ status: "running" }), { tone: "working", label: "Working" })
  assert.deepEqual(state({ status: "waiting_approval" }), { tone: "attention", label: "Needs approval" })
  assert.deepEqual(state({ status: "idle", latestEventSeq: 4, needsYou: "Pick a region" }), { tone: "attention", label: "Needs you" })
  assert.equal(state({ status: "running", needsYou: "Pick a region" }).label, "Working")
  assert.deepEqual(state({ status: "running", activity: "Run command" }), { tone: "working", label: "Run command" })
  assert.equal(state({ status: "allocating", activity: "Run command" }).label, "Working")
  assert.equal(state({ status: "idle", latestEventSeq: 4, activity: "Run command" }).label, "Finished")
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

test("a finished row says what its latest turn made, and stays Finished when that is nothing countable", () => {
  const now = Date.parse("2026-11-25T13:00:00Z")
  const sent = new Date(original)
  const state = (patch: Partial<typeof first>) => rowState({ ...first, status: "idle", latestEventSeq: 4, ...patch }, sent, now)
  const pr = (prNumber: number, status: string, repository = "berriai/moyai") => ({ repository, prNumber, branch: "b", status })
  assert.deepEqual(state({ made: { pictures: 2 } }), { tone: "finished", label: "Done · 2 pictures" })
  assert.equal(state({ made: { videos: 1 } }).label, "Done · 1 video")
  assert.equal(state({ made: { files: 1 } }).label, "Done · 1 file")
  assert.equal(state({ made: { artifacts: 3 } }).label, "Done · 3 artifacts")
  assert.equal(state({ made: { pictures: 1, videos: 2 } }).label, "Done · 1 picture, 2 videos")
  // A row has room for two kinds, and says there is more. Its tooltip names them all.
  const everything = { pictures: 1, videos: 2, files: 1, artifacts: 1 }
  assert.equal(state({ made: everything }).label, "Done · 1 picture, 2 videos and more")
  assert.equal(madeLabel({ made: everything }, true), "1 picture, 2 videos, 1 file, 1 artifact")
  const html = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([{ ...first, status: "idle", latestEventSeq: 4, made: everything }], new Set()), selected: "", onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.match(html, /title="[^"]*1 picture, 2 videos, 1 file, 1 artifact[^"]*"/)
  assert.match(html, /data-tone="finished"[^>]*>Done · 1 picture, 2 videos and more<\/time>/)
  // Nothing countable, or a server that does not say: the word stays as it was.
  for (const made of [null, undefined, {}]) assert.equal(state({ made }).label, "Finished")
  assert.equal(state({ made: null, pullRequests: [] }).label, "Finished")

  // A pull request is named only when the turn completed and made nothing else, and in the state it is in now.
  const done = (pullRequests: ReturnType<typeof pr>[]) => state({ made: {}, pullRequests }).label
  assert.equal(done([pr(1, "merged")]), "Done · PR merged")
  assert.equal(done([pr(1, "open")]), "Done · PR open")
  assert.equal(done([pr(1, "merged"), pr(2, "merged")]), "Done · 2 PRs merged")
  // An open one wins, as it does for the row's icon, and only those are counted.
  assert.equal(done([pr(1, "merged"), pr(2, "open")]), "Done · PR open")
  assert.equal(done([pr(1, "merged", "gitlab.com/group/project")]), "Done · MR merged")
  assert.equal(done([pr(1, "merged", "gitlab.com/group/project"), pr(2, "merged")]), "Done · 2 pull requests merged")
  // A pull request closed without merging is nothing made.
  assert.equal(done([pr(1, "closed")]), "Finished")
  assert.equal(state({ made: { pictures: 1 }, pullRequests: [pr(1, "merged")] }).label, "Done · 1 picture")
  // A turn that was stopped or failed, and a teammate's row, carry no count. Their pull request does not make them done.
  for (const made of [null, undefined]) assert.equal(state({ made, pullRequests: [pr(1, "merged")] }).label, "Finished")

  // Every other state keeps its own word, whatever the last turn made.
  const made = { pictures: 2 }
  assert.equal(state({ made, status: "running" }).label, "Working")
  assert.equal(state({ made, status: "failed" }).label, "Failed")
  assert.equal(state({ made, needsYou: "Pick a region" }).label, "Needs you")
  assert.equal(state({ made, lastActiveAt: "2026-11-24T12:00:00Z" }).label, timeAgo(sent, now))
})

test("saving the workspace after a turn reads like an idle session, not Working", () => {
  const now = Date.parse("2026-11-25T13:00:00Z")
  const sent = new Date(original)
  const state = (patch: Partial<typeof first>) => rowState({ ...first, status: "checkpointing", latestEventSeq: 4, ...patch }, sent, now)
  assert.deepEqual(state({}), { tone: "finished", label: "Finished" })
  // A save that keeps failing is retried long after the agent stopped.
  assert.deepEqual(state({ lastActiveAt: "2026-11-23T12:00:00Z" }), { tone: "quiet", label: timeAgo(sent, now) })
  assert.deepEqual(state({ needsYou: "Pick a region" }), { tone: "attention", label: "Needs you" })
  assert.deepEqual(state({ checkpointAfterFailure: true }), { tone: "failed", label: "Failed" })
})

test("pull requests show as a count and history is one recent list", () => {
  const withPrs = { ...first, pullRequests: [
    { repository: "o/r", prNumber: 1, branch: "a", status: "open" },
    { repository: "o/r", prNumber: 2, branch: "b", status: "merged" },
  ] }
  const older = { ...first, id: "older", createdAt: "2026-10-01T12:00:00Z", lastUserMessage: { at: "2026-10-01T12:00:00Z", text: "Old" } }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([withPrs, older], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.match(markup, /data-state="open" aria-label="2 pull requests, open"/)
  assert.equal(markup.match(/<summary>/g)?.length, 1)
  assert.match(markup, /<summary>Recent<small>2<\/small>/)
})

test("the pull request badge takes GitHub's state: open, then merged, then closed", () => {
  const badge = (statuses: string[]) => renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([{ ...first, pullRequests: statuses.map((status, index) =>
      ({ repository: "o/r", prNumber: index + 1, branch: `b${index}`, status })) }], new Set()),
    selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  })).match(/class="session-prs" data-state="(\w+)"/)?.[1]
  assert.equal(badge(["closed", "open"]), "open")
  assert.equal(badge(["closed", "merged"]), "merged")
  assert.equal(badge(["closed"]), "closed")
  assert.equal(badge([]), undefined)
})

// The phone sidebar keeps one line per session and hid everything in the byline but the state,
// which left no sign of a pull request there.
test("the phone sidebar keeps the pull request badge, named by its number and state", () => {
  const badge = (status: string) => renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([{ ...first, pullRequests: [{ repository: "o/r", prNumber: 123, branch: "b", status }] }], new Set()),
    selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  })).match(/<span class="session-prs"[^]*?<\/span>/)?.[0] ?? ""
  for (const [status, icon] of [["open", "lucide-git-pull-request"], ["merged", "lucide-git-merge"], ["closed", "lucide-git-pull-request-closed"]]) {
    const markup = badge(status)
    assert.match(markup, new RegExp(`data-state="${status}"`))
    assert.match(markup, new RegExp(`(aria-label|title)="PR #123 ${status}"[^>]*(aria-label|title)="PR #123 ${status}"`))
    assert.match(markup, new RegExp(`class="[^"]*\\b${icon}\\b(?!-)`))
  }
  const css = readFileSync(new URL("../src/mobile.css", import.meta.url), "utf8")
  const hidden = [...css.matchAll(/\.mobile-sidebar \.session-byline > ([^{]+)\{[^}]*display: none/g)].map(match => match[1])
  assert.ok(hidden.length, "mobile.css trims the byline to one line")
  for (const selector of hidden) assert.match(selector, /:not\([^)]*\.session-prs/, "the pull request badge stays on a phone")
  // A lone pull request is just its icon on a phone, which the stylesheet decides from the count on the badge.
  assert.match(badge("open"), /data-count="1"/)
  const two = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([{ ...first, pullRequests: [1, 2].map(prNumber => ({ repository: "o/r", prNumber, branch: `b${prNumber}`, status: "open" })) }], new Set()),
    selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.match(two, /class="session-prs"[^>]*data-count="2"/)
  const iconOnly = [...css.matchAll(/\.mobile-sidebar \.session-prs(\[[^\]]*\])? \{[^}]*font-size: 0/g)].map(match => match[1])
  assert.deepEqual(iconOnly, ['[data-count="1"]'], "only a lone pull request drops its count")
})

test("the list answers what needs you, what is working, and what happened, in that order", () => {
  const blocked = { ...first, id: "blocked", title: "Blocked on a choice", needsYou: "Pick a region" }
  const running = { ...first, id: "running", title: "Running task", status: "running" as const }
  const idle = { ...first, id: "idle", title: "Old question" }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([idle, running, blocked], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.match(markup, /<summary>Needs you<small>1<.*Blocked on a choice.*<summary>Working<small>1<.*Running task.*<summary>Recent<small>1<.*Old question/s)
  // Search results keep the ranked order in one flat list.
  const flat = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([idle, running, blocked], new Set()), flat: true, selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.doesNotMatch(flat, /<summary>(Needs you|Working)/)
})

test("families collapse by default, live or blocked work included, and the toggle says what is inside", () => {
  const parent = { ...first, id: "parent", title: "Fan out" }
  const runningKid = { ...first, id: "kid-run", title: "Live kid", parentSessionId: "parent", status: "running" as const }
  const blockedKid = { ...first, id: "kid-block", title: "Blocked kid", parentSessionId: "parent", needsYou: "Pick a region" }
  const failedKid = { ...first, id: "kid-fail", title: "Failed kid", parentSessionId: "parent", status: "failed" as const }
  const render = (selected: string | null) => renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, runningKid, blockedKid, failedKid], new Set()), selected, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  // Nothing unfolds on its own; the toggle summarizes the live, waiting and failed work inside.
  const markup = render(null)
  assert.match(markup, /aria-expanded="false"[^>]*>.*3 child sessions · 1 working · 1 needs you · 1 blocked/s)
  assert.doesNotMatch(markup, /Live kid|Blocked kid|Failed kid/)
  // Opening a session inside reveals its family.
  assert.match(render("kid-run"), /aria-expanded="true"[^>]*>.*Live kid/s)
})

test("sessions on the same pull request cluster under the most recent one", () => {
  const pr = { repository: "o/r", prNumber: 7, branch: "fix", status: "open" }
  const head = { ...first, id: "head", title: "Fix the retry loop", pullRequests: [pr], lastUserMessage: { at: later, text: "Fix the retry loop" } }
  const followUp = { ...first, id: "follow", title: "Address review comments", pullRequests: [pr] }
  const unrelated = { ...first, id: "unrelated", title: "Something else", pullRequests: [{ ...pr, prNumber: 8 }] }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([head, followUp, unrelated], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.match(markup, /aria-label="Related sessions of Fix the retry loop"/)
  assert.match(markup, /1 related session · linked PRs</)
  // The follow-up only appears inside the cluster; the session on another PR stays a top-level row.
  assert.doesNotMatch(markup.split('class="session-children"')[0], /Address review comments/)
  assert.match(markup, /<summary>Recent<small>2</)
  assert.equal(markup.match(/class="session-title">Something else</g)?.length, 1)
  // Search results stay flat.
  const flat = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([head, followUp, unrelated], new Set()), flat: true, selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.doesNotMatch(flat, /session-children/)
})

test("a teammate's session names who started it", () => {
  const shared = { ...first, id: "shared", title: "Fix billing", sharedBy: "Olivia Owner" }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([shared], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.match(markup, /<summary>Recent/)
  assert.match(markup, /Started by Olivia Owner</)
  assert.match(markup, /From Slack/)
  // They can pin it for themselves. sessionLink.test.ts covers its menu.
  assert.match(markup, /Pin session: Fix billing/)
})

test("the filter narrows Recent by the session that started each family, and leaves the rest alone", () => {
  const history = (props: Partial<Parameters<typeof SessionHistory>[0]> & Pick<Parameters<typeof SessionHistory>[0], "rows">) =>
    renderToStaticMarkup(createElement(SessionHistory,
      { selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {}, ...props }))
  const mine = { ...first, id: "mine", title: "My own work" }
  const nested = { ...first, id: "nested", title: "Nested child", parentSessionId: "mine" }
  const theirs = { ...first, id: "theirs", title: "Their request", sharedBy: "Olivia Owner", status: "running" as const }
  const theirsPinned = { ...first, id: "kept", title: "Their pinned thread", sharedBy: "Olivia Owner", pinned: true }
  const rows = historyRows([mine, nested, theirs, theirsPinned], new Set())
  const onlyMine = (row: (typeof rows)[number]) => !row.session.sharedBy
  // Running work leads in its own group.
  assert.match(history({ rows }), /<summary>Pinned<small>1<.*<summary>Working<small>1<.*Their request.*<summary>Recent<small>1<.*My own work/s)
  const markup = history({ rows, matches: onlyMine })
  // The quiet child collapses behind its toggle to keep the list short.
  assert.match(markup, /Their pinned thread.*<summary>Recent<small>1<.*My own work.*1 child session/s)
  assert.doesNotMatch(markup, /Nested child/)
  assert.doesNotMatch(markup, /Their request/)
  // Search looks through everything.
  assert.match(history({ rows, flat: true, matches: onlyMine }), /Their request/)

  const ids = (given: typeof rows) => given.map(row => row.session.id).sort()
  // The filter is offered families, not nested children or pinned sessions.
  assert.deepEqual(ids(filterableRows(rows, [])), ["mine", "theirs"])
  // A child whose parent is filed in a folder stands alone in Recent; the filed parent heads its folder's
  // families, and the filter is offered both so a teammate who only appears inside a project still separates.
  const filed = { ...first, id: "filed", title: "Filed parent", folderId: "work", sharedBy: "Olivia Owner" }
  const loose = { ...first, id: "loose", title: "Unfiled child", parentSessionId: "filed" }
  const folders = [{ id: "work", name: "Work" }]
  const withFolders = historyRows([filed, loose, mine, nested, theirsPinned], new Set())
  assert.deepEqual(ids(filterableRows(withFolders, folders)), ["filed", "loose", "mine"])
  const foldered = history({ rows: withFolders, folders, matches: onlyMine, selected: "filed" })
  // A Started by filter narrows project contents too, so the teammate's filed parent steps out of its section.
  assert.match(foldered, /Their pinned thread.*folder-history.*<summary>Recent<small>2</s)
  assert.doesNotMatch(foldered, /Filed parent/)
})

test("a sleeping session with a timer says when it checks back instead of Finished", () => {
  const now = Date.parse("2026-11-25T13:00:00Z")
  const state = (patch: object) => rowState({ ...first, latestEventSeq: 4, lastActiveAt: "2026-11-25T12:55:00Z", ...patch }, new Date(original), now)
  assert.deepEqual(state({ checkInAt: "2026-11-25T13:10:00Z" }), { tone: "waiting", label: "Checks back in 10 minutes" })
  assert.equal(state({ checkInAt: "2026-11-25T13:10:00Z", status: "paused" }).label, "Checks back in 10 minutes")
  assert.equal(state({ checkInAt: "2026-11-25T12:59:50Z" }).label, "Checking back")
  // Later timers name the clock time today, or the day.
  assert.match(state({ checkInAt: "2026-11-25T15:30:00Z" }).label, /^Checks back \d/)
  assert.match(state({ checkInAt: "2026-11-28T13:00:00Z" }).label, /^Checks back \D+ 2\d$/)
  assert.equal(state({}).label, "Finished")
  // A turn in progress, an approval or a failure still says so.
  assert.equal(state({ checkInAt: "2026-11-25T13:10:00Z", status: "running" }).label, "Working")
  assert.equal(state({ checkInAt: "2026-11-25T13:10:00Z", status: "waiting_approval" }).label, "Needs approval")
  assert.equal(state({ checkInAt: "2026-11-25T13:10:00Z", status: "failed" }).label, "Failed")
})

test("a blocked or live child surfaces its quiet family under Needs you or Working", () => {
  const parent = { ...first, id: "parent", title: "Fan out" }
  const blockedKid = { ...first, id: "kid", title: "Blocked kid", parentSessionId: "parent", needsYou: "Pick a region" }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, blockedKid], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.match(markup, /<summary>Needs you<small>1<.*Fan out/s)
  assert.doesNotMatch(markup, /<summary>Recent/)
})

test("a collapsed family shows the unread dot for updates tucked inside", () => {
  const parent = { ...first, id: "parent", title: "Fan out" }
  const kids = [1, 2, 3, 4].map(n => ({ ...first, id: `kid-${n}`, title: `Kid ${n}`, parentSessionId: "parent" }))
  const markup = renderToStaticMarkup(createElement(UnseenSessions.Provider, { value: new Set(["kid-2"]) },
    createElement(SessionHistory, {
      rows: historyRows([parent, ...kids], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
    })))
  assert.match(markup, /aria-expanded="false"[^>]*>.*4 child sessions.*session-unseen/s)
})

test("an older session linked to two pull-request clusters joins them into one family", () => {
  const pr = { repository: "o/r", prNumber: 7, branch: "fix", status: "open" }
  const head = { ...first, id: "head", title: "Fix the retry loop", pullRequests: [pr], lastUserMessage: { at: later, text: "Fix the retry loop" } }
  const other = { ...first, id: "other", title: "Tune the backoff", pullRequests: [{ ...pr, prNumber: 8 }] }
  // The bridge lists the older cluster's pull request first; the newest session still leads.
  const bridge = { ...first, id: "bridge", title: "Start the retry work", pullRequests: [{ ...pr, prNumber: 8 }, pr],
    lastUserMessage: { at: new Date(Date.parse(first.createdAt) - 86_400_000).toISOString(), text: "Start the retry work" } }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([head, other, bridge], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  // Both newer heads and the session that links them show as one family under the most recent.
  assert.match(markup, /<summary>Recent<small>1</)
  assert.match(markup, /2 related sessions · linked PRs</)
  assert.doesNotMatch(markup.split('class="session-children"')[0], /Tune the backoff|Start the retry work/)
  assert.match(markup.split('class="session-children"')[0], /Fix the retry loop/)
})

test("while a filter is active, a related pull-request session stands on its own and is filterable", () => {
  const pr = { repository: "o/r", prNumber: 7, branch: "fix", status: "open" }
  const head = { ...first, id: "head", title: "Fix the retry loop", pullRequests: [pr], lastUserMessage: { at: later, text: "Fix the retry loop" } }
  const followUp = { ...first, id: "follow", title: "Address review comments", pullRequests: [pr], sharedBy: "Olivia Owner" }
  const rows = historyRows([head, followUp], new Set())
  // Both sessions are offered to the filter, not just the cluster head.
  assert.deepEqual(filterableRows(rows, []).map(row => row.session.id), ["head", "follow"])
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows, matches: row => Boolean(row.session.sharedBy),
    selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  // The matching follow-up shows even though its cluster head is filtered out.
  assert.match(markup, /Address review comments/)
  assert.doesNotMatch(markup, /Fix the retry loop|session-children/)
})

test("a family stays collapsed when nested work turns live, and the user's toggle sticks", () => {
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
  const parent = { ...first, id: "parent", title: "Fan out" }
  const kid = { ...first, id: "kid", title: "The kid", parentSessionId: "parent" }
  const render = (sessions: Session[]) => act(() => root.render(createElement(SessionHistory, {
    rows: historyRows(sessions, new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  })))
  const toggle = () => container.querySelector<HTMLButtonElement>("button.session-children-toggle")!
  try {
    render([parent, kid])
    assert.equal(toggle().getAttribute("aria-expanded"), "false")
    // The child starts running: the family moves to Working but does not unfold.
    render([parent, { ...kid, status: "running" as const }])
    assert.equal(toggle().getAttribute("aria-expanded"), "false")
    // The user opens it; their choice outlives the family moving between groups.
    act(() => toggle().click())
    assert.equal(toggle().getAttribute("aria-expanded"), "true")
    render([parent, { ...kid, status: "waiting_approval" as const }])
    assert.equal(toggle().getAttribute("aria-expanded"), "true")
    act(() => toggle().click())
    render([parent, { ...kid, status: "running" as const }])
    assert.equal(toggle().getAttribute("aria-expanded"), "false")
  } finally {
    act(() => root.unmount())
    globalThis.window = previousWindow
    globalThis.document = previousDocument
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    dom.window.close()
  }
})

test("a family quiet past the archive window (default 2 days) archives itself, children and all, behind a closed Archive section", () => {
  const stale = new Date(Date.now() - 9 * 24 * 3600_000).toISOString()
  const parent = { ...first, id: "parent", title: "Old fan out", lastActiveAt: stale }
  const kid = { ...first, id: "kid", title: "Old kid", parentSessionId: "parent", lastActiveAt: stale }
  const fresh = { ...first, id: "fresh", title: "Fresh question" }
  const markup = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, kid, fresh], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  // The stale family leaves Recent for an Archive that renders closed; the fresh session stays in Recent.
  assert.match(markup, /<summary>Recent<small>1<.*Fresh question/s)
  assert.match(markup, /<details class="session-day"(?![^>]*open)[^>]*><summary>Archive<small>1</)
  // A closed Archive counts its families without drawing them: it can hold every session a person ever started.
  assert.doesNotMatch(markup, /Old fan out/)
  // One recently active child keeps the whole family out of the Archive.
  const liveKid = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, { ...kid, lastActiveAt: first.lastActiveAt }, fresh], new Set()),
    selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.doesNotMatch(liveKid, /<summary>Archive/)
  // The open session never archives out from under the user.
  const selected = renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows([parent, kid, fresh], new Set()), selected: "kid", onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  assert.doesNotMatch(selected, /<summary>Archive/)
  // An unread update keeps its family in Recent instead of tucking it into the closed Archive unseen.
  const unread = renderToStaticMarkup(createElement(UnseenSessions.Provider, { value: new Set(["kid"]) },
    createElement(SessionHistory, {
      rows: historyRows([parent, kid, fresh], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
    })))
  assert.doesNotMatch(unread, /<summary>Archive/)
  assert.match(unread, /<summary>Recent<small>2</)
})

test("the project facet applies per session: pinned rows and children filed elsewhere step aside, the chosen project opens", () => {
  const filed = { ...first, id: "filed", title: "Filed work", folderId: "work" }
  const pinnedElsewhere = { ...first, id: "pin-other", title: "Pinned elsewhere", folderId: "other", pinned: true }
  const parent = { ...first, id: "parent", title: "Unfiled parent" }
  const filedChild = { ...first, id: "filed-child", title: "Filed child", parentSessionId: "parent", folderId: "work" }
  const rows = historyRows([filed, pinnedElsewhere, parent, filedChild], new Set())
  const render = (props: Partial<Parameters<typeof SessionHistory>[0]>) =>
    renderToStaticMarkup(createElement(SessionHistory, {
      rows, selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {}, ...props,
    }))
  const inWork = (row: { session: Session }) => row.session.folderId === "work"
  // Choosing Work renders only its section, revealed, without the pinned session from another project.
  const work = render({ folders: [{ id: "work", name: "Work" }], matches: inWork, inProject: inWork, openFolder: "work" })
  assert.match(work, /folder-link" aria-expanded="true".*Filed work/s)
  assert.doesNotMatch(work, /Pinned elsewhere/)
  // Choosing No project hides a child filed in a project even under its unfiled parent.
  const unfiled = (row: { session: Session }) => !row.session.folderId
  const none = render({ folders: [], matches: unfiled, inProject: unfiled })
  assert.match(none, /Unfiled parent/)
  assert.doesNotMatch(none, /Filed work|Filed child|Pinned elsewhere|child session/)
})

test("the sidebar's Needs you holds the same sessions as the board's, wherever they are filed", () => {
  const goal = { objective: "Ship", criteria: [], state: "blocked" as const, note: "", ticks: 1, maxTicks: null, expiresAt: null, updatedAt: original }
  const ask = { needsYou: "Pick a region" }
  const sessions: Session[] = [
    { ...first, id: "plain", ...ask }, { ...first, id: "pinned", pinned: true, ...ask }, { ...first, id: "filed", folderId: "work", ...ask },
    { ...first, id: "pinned-parent", pinned: true }, { ...first, id: "pinned-kid", parentSessionId: "pinned-parent", ...ask },
    { ...first, id: "chat", isBotChat: true, botId: "bot", ...ask },
    { ...first, id: "approval", status: "waiting_approval" }, { ...first, id: "failed", status: "failed" }, { ...first, id: "goal", goal },
    { ...first, id: "marked-done", boardStage: "done", ...ask }, { ...first, id: "running", status: "running", ...ask },
    { ...first, id: "idle" }, { ...first, id: "filed-idle", folderId: "work" },
  ].map(session => ({ ...session, title: `Task ${session.id}.`, titleEdited: true }) as Session)
  for (const folders of [[], [{ id: "work", name: "Work" }]]) {
    const markup = renderToStaticMarkup(createElement(SessionHistory, {
      rows: historyRows(personalSessions(sessions), new Set()), folders, selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
    }))
    const section = (label: string) => [...(markup.split(`<summary>${label}<`)[1]?.split("</details>")[0] ?? "")
      .matchAll(/class="session-title">Task ([\w-]+)\./g)].map(match => match[1]).sort()
    const board = boardTasks(sessions, folders, new Set()).filter(task => task.column === "needs_input").map(task => task.session.id).sort()
    assert.deepEqual(board, ["filed", "pinned", "pinned-kid", "plain"])
    assert.deepEqual(section("Needs you"), board)
    assert.deepEqual(section("Pinned"), ["pinned-parent"])
    assert.deepEqual(section("Working"), ["approval", "running"])
  }
})

test("a checkmark acknowledges anything in Needs you, whatever its state, and a whole family at once", async t => {
  const { JSDOM } = createRequire(import.meta.url)("jsdom")
  const { window } = new JSDOM("<main></main>", { url: "https://moyai.example" })
  t.mock.property(globalThis, "window", window)
  t.mock.property(globalThis, "document", window.document)
  t.mock.property(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }, "IS_REACT_ACT_ENVIRONMENT", true)
  const needsYou = "Pick a region"
  let sessions: Session[] = [
    { ...first, id: "idle", title: "Asked", needsYou },
    { ...first, id: "failed", title: "Asked then failed", status: "failed", needsYou },
    { ...first, id: "approval", title: "Asked and waiting", status: "waiting_approval", needsYou },
    { ...first, id: "pinned", title: "Pinned ask", pinned: true, needsYou },
    { ...first, id: "parent", title: "Quiet parent" },
    { ...first, id: "kid-a", title: "Kid A", parentSessionId: "parent", needsYou },
    { ...first, id: "kid-b", title: "Kid B", parentSessionId: "parent", needsYou },
    { ...first, id: "fine", title: "Fine" },
    { ...first, id: "failed-quietly", title: "Failed quietly", status: "failed" },
  ]
  const container: HTMLElement = window.document.querySelector("main")!
  const root = createRoot(container)
  t.after(async () => { await act(() => root.unmount()); window.close() })
  const render = () => act(() => root.render(createElement(SessionHistory, {
    rows: historyRows(sessions, new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAction() {},
    onAcknowledge(asking) {
      const ids = asking.map(session => session.id)
      sessions = sessions.map(session => ids.includes(session.id) ? { ...session, needsYou: null } : session)
    },
  })))
  const checks = () => [...container.querySelectorAll<HTMLButtonElement>(".sidebar-session-ack")]
    .map(button => button.getAttribute("aria-label")!.replace("Acknowledge: ", "")).sort()
  const groups = () => [...container.querySelectorAll(".session-day > summary")].map(summary => summary.textContent)
  await render()
  // The kids' own checkmarks sit behind the collapsed toggle; their parent's acknowledges the whole family.
  assert.deepEqual(checks(), ["Asked", "Asked and waiting", "Asked then failed", "Pinned ask", "Quiet parent"])
  assert.deepEqual(groups(), ["Needs you5", "Recent2"])
  for (const title of ["Quiet parent", "Asked", "Asked then failed", "Asked and waiting", "Pinned ask"]) {
    await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="Acknowledge: ${title}"]`)!.click())
    await render()
  }
  assert.deepEqual(checks(), [])
  assert.deepEqual(groups(), ["Pinned1", "Working1", "Recent5"])
  assert.ok(boardTasks(sessions, [], new Set()).every(task => task.column !== "needs_input"))
})

test("a row announces its session before the click: a mouse as it presses, a finger as it lifts from a tap", async t => {
  const { JSDOM } = createRequire(import.meta.url)("jsdom")
  const { window } = new JSDOM("<main></main>", { url: "https://moyai.example" })
  t.mock.property(globalThis, "window", window)
  t.mock.property(globalThis, "document", window.document)
  t.mock.property(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }, "IS_REACT_ACT_ENVIRONMENT", true)
  const container: HTMLElement = window.document.querySelector("main")!
  const root = createRoot(container)
  t.after(async () => { sessionPress.current = null; await act(() => root.unmount()); window.close() })
  const calls: string[] = []
  sessionPress.current = { start: (id: string) => { calls.push(`start:${id}`) }, cancel: (id: string) => { calls.push(`cancel:${id}`) } }
  await act(() => root.render(createElement(SessionHistory, {
    rows: historyRows([first], new Set()), selected: null, onOpen(id: string) { calls.push(`open:${id}`) },
    onDelete() {}, onTogglePin() {}, onAction() {}, onAcknowledge() {},
  })))
  const row = container.querySelector<HTMLButtonElement>(".sidebar-session-link")!
  let now = 1000
  const pointer = (type: string, pointerType: string, button = 0) => act(async () => {
    const event = new window.MouseEvent(type, { bubbles: true, button })
    Object.defineProperty(event, "pointerType", { value: pointerType })
    Object.defineProperty(event, "timeStamp", { value: now })
    row.dispatchEvent(event)
  })
  // A mouse press is announced as it goes down, ahead of its click.
  await pointer("pointerdown", "mouse")
  await pointer("pointerup", "mouse")
  await act(async () => row.click())
  assert.deepEqual(calls, ["start:first", "open:first"])
  calls.length = 0
  await pointer("pointerdown", "mouse", 2)
  assert.deepEqual(calls, [], "a right-click asks for the menu, not the session")
  // A finger going down may be a scroll, which the browser cancels, so only the lift of a tap is announced.
  await pointer("pointerdown", "touch")
  await pointer("pointercancel", "touch")
  assert.deepEqual(calls, ["cancel:first"])
  calls.length = 0
  await pointer("pointerdown", "touch")
  now += 80
  await pointer("pointerup", "touch")
  await act(async () => row.click())
  assert.deepEqual(calls, ["start:first", "open:first"])
  // A finger that rested long enough to ask for the row's actions is not opening the session.
  calls.length = 0
  await pointer("pointerdown", "touch")
  now += 460
  await pointer("pointerup", "touch")
  assert.deepEqual(calls, [])
})

test("phone rows say how long ago in a few characters", () => {
  const now = Date.parse("2026-11-25T12:00:00Z")
  const ago = (minutes: number) => shortTime(new Date(now - minutes * 60_000), now)
  assert.deepEqual([ago(0), ago(18), ago(5 * 60), ago(3 * 24 * 60)], ["now", "18m", "5h", "3d"])
  assert.match(ago(30 * 24 * 60), /26/)
  assert.equal(ago(-5), "now", "a clock behind the server never shows a negative time")
})

test("Home on a phone leads with two asks, links to the rest and counts running work once", () => {
  const at = (minutes: number) => ({ at: new Date(Date.now() - minutes * 60_000).toISOString(), text: "Go" })
  const ask = (id: string, minutes: number) => ({ ...first, id, title: `Session ${id}`, needsYou: `Decide ${id}`, lastUserMessage: at(minutes) })
  const running = { ...first, id: "run", status: "running" as const }
  const render = (sessions: Session[]) => renderToStaticMarkup(createElement(HomeActivity, { sessions, onOpen() {}, onOpenMenu() {} }))
  const html = render([ask("c", 30), ask("a", 5), ask("b", 10), running, { ...running, id: "child", parentSessionId: "run" }])
  assert.ok(html.indexOf("Decide a") < html.indexOf("Decide b"))
  assert.doesNotMatch(html, /Decide c/)
  assert.match(html, /See all 3/)
  assert.match(html, />1 working/)
  const child = { ...running, id: "child", parentSessionId: first.id }
  assert.match(render([first, child]), />1 working/, "a quiet parent with a running child is working")
  assert.doesNotMatch(render([{ ...first, needsYou: "Pick" }, child]), /working/, "a family that needs you is not also counted as working")
  assert.equal(render([first]), "", "nothing to say means no empty heading")
})

test("Home on a phone builds its rows once while the session list is the same one", () => {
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
  // Only building a row reads this field, so it counts how often the rows are built.
  let built = 0
  const counted = (id: string): Session => Object.defineProperty({ ...first, id, status: "running" as const }, "titleEdited", {
    enumerable: true, get() { built++; return false },
  })
  // A bot's own work is not the person's: Home leaves it out of the count.
  const sessions = [counted("a"), counted("b"), { ...first, id: "bot-run", status: "running" as const, botId: "bot" }]
  const draw = (list: Session[]) => act(() => root.render(createElement(HomeActivity, { sessions: list, onOpen() {}, onOpenMenu() {} })))
  try {
    draw(sessions)
    assert.match(container.textContent ?? "", /2 working/)
    const once = built
    assert.ok(once >= 2)
    // Typing in a search box on another page draws the app again with the same sessions.
    draw(sessions)
    draw(sessions)
    assert.equal(built, once, "the same list reuses its rows")
    draw([...sessions, counted("c")])
    assert.ok(built > once, "a changed list builds them again")
    assert.match(container.textContent ?? "", /3 working/)
  } finally {
    act(() => root.unmount())
    globalThis.window = previousWindow
    globalThis.document = previousDocument
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    dom.window.close()
  }
})

test("the Archive draws its rows once opened, and a long list draws every row after its first screenful", () => {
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
  const stale = new Date(Date.now() - 9 * 24 * 3600_000).toISOString()
  const run = { ...first, id: "run", title: "[Auto] Nightly sweep", automationId: "sweep", lastActiveAt: stale }
  const recent = Array.from({ length: 45 }, (_, index) => ({ ...first, id: `recent-${index}`, title: `Recent ${index}` }))
  const props = { selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {} }
  const titles = () => [...container.querySelectorAll(".session-title")].map(node => node.textContent)
  try {
    const rows = historyRows([...recent, run, { ...run, id: "run-2" }], new Set())
    // Only what fits the first screenful is there before anything else can happen.
    assert.ok((renderToStaticMarkup(createElement(SessionHistory, { rows, ...props })).match(/class="session-title"/g) ?? []).length < recent.length)
    act(() => root.render(createElement(SessionHistory, { rows, ...props })))
    assert.equal(titles().length, recent.length, "every recent row follows, and no archived one")
    const archive = container.querySelector<HTMLDetailsElement>('[data-group="Archive"]')!
    assert.equal(archive.querySelector("summary small")!.textContent, "2")
    act(() => {
      archive.open = true
      archive.dispatchEvent(new dom.window.Event("toggle"))
    })
    // History groups an automation's runs and starts them closed, here as in Recent.
    const group = archive.querySelector<HTMLButtonElement>("button[aria-expanded]")!
    assert.deepEqual([group.getAttribute("aria-expanded"), group.title, group.querySelector("small")!.textContent], ["false", "Nightly sweep", "2"])
    // A section closed by hand takes no share of the first screenful, so the next open one still draws its rows at once.
    const working = Array.from({ length: 30 }, (_, index) => ({ ...first, id: `working-${index}`, title: `Working ${index}`, status: "running" as const }))
    const mixed = historyRows([...working, ...recent], new Set())
    const drawnIn = (label: string) => (renderToStaticMarkup(createElement(SessionHistory, { rows: mixed, ...props }))
      .split("<details").find(part => part.includes(`data-group="${label}"`))?.match(/class="session-title"/g) ?? []).length
    assert.deepEqual([drawnIn("Working"), drawnIn("Recent")], [20, 0], "an open Working section fills the first screenful")
    // A phone shows fewer rows, so its menu asks for a smaller first screenful.
    assert.equal((renderToStaticMarkup(createElement(SessionHistory, { rows: mixed, firstRows: 12, ...props })).match(/class="session-title"/g) ?? []).length, 12)
    setSidebarOpen("group:Working", false)
    assert.deepEqual([drawnIn("Working"), drawnIn("Recent")], [0, 20])
    setSidebarOpen("group:Working", true)
    // Closing it takes its rows away again. The group the user opened inside is still open on the way back.
    act(() => group.click())
    act(() => {
      archive.open = false
      archive.dispatchEvent(new dom.window.Event("toggle"))
    })
    assert.equal(archive.querySelector("button"), null)
    act(() => {
      archive.open = true
      archive.dispatchEvent(new dom.window.Event("toggle"))
    })
    assert.equal(archive.querySelector("button[aria-expanded]")!.getAttribute("aria-expanded"), "true")
  } finally {
    act(() => root.unmount())
    globalThis.window = previousWindow
    globalThis.document = previousDocument
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    dom.window.close()
  }
})

test("a change to one session in a long list draws once and touches only that session's row", () => {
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
  const sessions = Array.from({ length: 300 }, (_, index) => ({ ...first, id: `recent-${index}`, title: `Recent ${index}` }))
  const props = { selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {} }
  let draws = 0
  const draw = (list: Session[]) => act(() => root.render(createElement(Profiler, { id: "list", onRender() { draws++ } },
    createElement(SessionHistory, { rows: historyRows(list, new Set()), ...props }))))
  const drawn = () => [...container.querySelectorAll(".sidebar-session")]
  try {
    draw(sessions)
    const before = drawn()
    assert.equal(before.length, sessions.length)
    const changes = new dom.window.MutationObserver(() => {})
    changes.observe(container, { subtree: true, childList: true, characterData: true, attributes: true })
    draws = 0
    draw(sessions.map(session => session.id === "recent-7" ? { ...session, title: "Renamed" } : session))
    const changed = changes.takeRecords()
    assert.equal(draws, 1, "the list is drawn once for the change, with no second pass")
    const after = drawn()
    const row = after.find(item => item.querySelector(".session-title")!.textContent === "Renamed")
    assert.ok(row, "the new title is on screen")
    assert.ok(after.every((item, index) => item === before[index]), "every row is still the element it was, so none was built anew")
    // Today the new title is 4 changes: its text, its tooltip, and the labels of the two buttons that name it.
    // The limit leaves room for one more control on a row, never for a second row.
    assert.ok(changed.length <= 6, `one new title changed the page ${changed.length} times`)
    assert.ok(changed.every(change => row.contains(change.target)), "nothing outside the row changed")
  } finally {
    act(() => root.unmount())
    globalThis.window = previousWindow
    globalThis.document = previousDocument
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    dom.window.close()
  }
})

test("each section groups an automation's repeated runs under its name", () => {
  const run = { ...first, id: "run", title: "[Auto] Nightly sweep", automationId: "sweep" }
  const run2 = { ...run, id: "run-2" }
  const child = { ...first, id: "run-child", title: "Sweep helper", parentSessionId: "run" }
  const triage = { ...first, id: "triage-run", title: "[Auto] Triage", automationId: "triage" }
  const render = (sessions: Session[], { selected = null, flat = false, names, folders }: {
    selected?: string | null; flat?: boolean; names?: Map<string, string>; folders?: SessionFolder[]
  } = {}) => renderToStaticMarkup(createElement(SessionHistory, {
    rows: historyRows(sessions, new Set()), flat, selected, automationNames: names, folders,
    onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
  }))
  const section = (html: string, label: string) => html.split("<details").find(part => part.includes(`data-group="${label}"`)) ?? ""
  const heading = (html: string) => [...html.matchAll(/aria-expanded="(true|false)" title="([^"]*)".*?<small>(\d+)</g)].map(match => match.slice(1).join(" "))
  const recent = section(render([first, run, child, run2, triage]), "Recent")
  assert.match(recent, /<summary>Recent<small>4</, "the section still counts every run")
  assert.deepEqual(heading(recent), ["false Nightly sweep 2"], "a single run stays a plain row")
  assert.match(recent, />\[Auto\] Triage</)
  assert.doesNotMatch(recent, /Sweep helper/)
  // The automation's current name wins; without it, any run that still carries the name supplies it.
  const retitled = { ...run, id: "run-3", title: "Fixed two flaky tests", lastUserMessage: { at: later, text: "sweep" } }
  assert.deepEqual(heading(render([run, retitled], { names: new Map([["sweep", "Weekly sweep"]]) })), ["false Weekly sweep 2"])
  assert.deepEqual(heading(render([run, retitled])), ["false Nightly sweep 2"])
  for (const selected of ["run", "run-child"]) assert.deepEqual(heading(render([run, child, run2], { selected })), ["true Nightly sweep 2"])
  // Each section groups its own runs, and only history starts closed.
  const both = (extra: Partial<Session>) => [run, run2].map(session => ({ ...session, ...extra }))
  assert.deepEqual(heading(section(render(both({ needsYou: "Pick" })), "Needs you")), ["true Nightly sweep 2"])
  assert.deepEqual(heading(section(render(both({ status: "running" })), "Working")), ["true Nightly sweep 2"])
  assert.deepEqual(heading(section(render(both({ pinned: true })), "Pinned")), ["true Nightly sweep 2"])
  const mixed = render([run, run2, ...both({ status: "running" }).map(session => ({ ...session, id: `${session.id}-live` }))])
  assert.deepEqual([section(mixed, "Working"), section(mixed, "Recent")].map(heading), [["true Nightly sweep 2"], ["false Nightly sweep 2"]])
  const folder: SessionFolder = { id: "folder", name: "Upkeep" }
  assert.deepEqual(heading(render(both({ folderId: "folder" }), { folders: [folder], selected: "run" })), ["true Nightly sweep 2"], "projects group runs too")
  assert.deepEqual(heading(render([run, run2], { flat: true })), [], "search results stay in one ranked list")
  // A run that leads the user's own session on the same pull request must not hide it.
  const pullRequests = [{ repository: "o/r", prNumber: 1, branch: "b", status: "open" }]
  const newer = { ...run, pullRequests, lastUserMessage: { at: later, text: "sweep" } }
  assert.deepEqual(heading(render([newer, { ...first, pullRequests }, run2])), [])
  // Runs on one pull request, from the same automation or another, each count towards their own automation.
  const shared = [run, run2, triage, { ...triage, id: "triage-run-2" }].map(session => ({ ...session, pullRequests }))
  assert.deepEqual(heading(render(shared)).sort(), ["false Nightly sweep 2", "false Triage 2"])
})

test("bots and their work stay off the personal list and open beside their bot instead", () => {
  const chat = { ...first, id: "chat", botId: "bot", isBotChat: true }
  const task = { ...first, id: "task", botId: "bot", taskKey: "weekly", parentSessionId: "chat" }
  const followUp = { ...first, id: "follow-up", parentSessionId: "task" }
  const thread = { ...first, id: "thread", botId: "bot" }
  const delegated = { ...first, id: "delegated", botId: "bot", taskKey: "handed", parentSessionId: "first" }
  const orphan = { ...first, id: "orphan", botId: "bot", parentSessionId: "gone" }
  // A teammate's bot lists none of their work for anyone else, so the session list keeps it.
  const joined = { ...first, id: "joined", botId: "theirs", sharedBy: "Olivia Owner" }
  const sessions = [first, chat, task, followUp, thread, delegated, orphan, joined]
  const personal = personalSessions(sessions)
  assert.deepEqual(personal.map(session => session.id), ["first", "delegated", "joined"])
  assert.deepEqual([chat, task, followUp, thread].map(session => botSession(session, personal)), [chat, task, followUp, thread])
  // Work a personal session handed to a bot is listed under that session, so opening it keeps the list.
  assert.deepEqual([first, delegated, undefined].map(session => botSession(session, personal)), [null, null, null])
  assert.deepEqual(botSessions("bot", sessions).map(session => session.id), ["task", "follow-up", "thread", "orphan"])
  assert.equal(botChat("bot", [task, { ...chat, id: "theirs", sharedBy: "Olivia Owner" }, chat])?.id, "chat")
  assert.equal(botChat("other", sessions), undefined)
})

test("sections, projects, child groups and automation groups keep the user's open or closed choice when the list remounts", async () => {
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
  const sessions = [
    { ...first, id: "asking", title: "Pick a region", needsYou: "Pick a region" },
    { ...first, id: "fan-out", title: "Fan out" },
    { ...first, id: "fan-kid", title: "The kid", parentSessionId: "fan-out" },
    { ...first, id: "filed", title: "Filed away", folderId: "work" },
    { ...first, id: "nightly-1", title: "[Auto] Nightly sweep", automationId: "sweep" },
    { ...first, id: "nightly-2", title: "[Auto] Nightly sweep", automationId: "sweep" },
  ]
  // The phone sidebar unmounts on close, so each open is a fresh mount of the same list.
  const mount = () => {
    const root = createRoot(container)
    act(() => root.render(createElement(SessionHistory, {
      rows: historyRows(sessions, new Set()), folders: [{ id: "work", name: "Work" }],
      selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
    })))
    return root
  }
  const section = (label: string) => container.querySelector<HTMLDetailsElement>(`details[data-group="${label}"]`)!
  const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")]
    .find(item => item.textContent?.includes(text))!
  const state = () => ({
    needsYou: section("Needs you").open, recent: section("Recent").open,
    project: button("Work").getAttribute("aria-expanded"), family: button("1 child session").getAttribute("aria-expanded"),
    automation: button("Nightly sweep").getAttribute("aria-expanded"),
  })
  // The browser reports a section's toggle after the click, as an event of its own.
  const toggleSection = async (label: string) => {
    act(() => section(label).querySelector("summary")!.click())
    await act(() => new Promise<void>(resolve => setTimeout(resolve)))
  }
  let root = mount()
  try {
    assert.deepEqual(state(), { needsYou: true, recent: true, project: "false", family: "false", automation: "false" })
    // Every kind of collapsible leaves its default.
    await toggleSection("Needs you")
    for (const text of ["Work", "1 child session", "Nightly sweep"]) act(() => button(text).click())
    const chosen = { needsYou: false, recent: true, project: "true", family: "true", automation: "true" }
    assert.deepEqual(state(), chosen)
    act(() => root.unmount())
    root = mount()
    assert.deepEqual(state(), chosen)
    // Putting one back is remembered just the same.
    await toggleSection("Needs you")
    act(() => button("Work").click())
    act(() => root.unmount())
    root = mount()
    assert.deepEqual(state(), { ...chosen, needsYou: true, project: "false" })
  } finally {
    act(() => root.unmount())
    globalThis.window = previousWindow
    globalThis.document = previousDocument
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    dom.window.close()
  }
})

test("a group closed around the open session stays closed on remount, and opens for another session inside", () => {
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
  const sessions = [
    { ...first, id: "fan-out", title: "Fan out", folderId: "work" },
    { ...first, id: "kid", title: "The kid", parentSessionId: "fan-out", folderId: "work" },
    { ...first, id: "other-kid", title: "The other kid", parentSessionId: "fan-out", folderId: "work" },
  ]
  const mount = (selected: string | null) => {
    const root = createRoot(container)
    act(() => root.render(createElement(SessionHistory, {
      rows: historyRows(sessions, new Set()), folders: [{ id: "work", name: "Work" }],
      selected, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
    })))
    return root
  }
  const expanded = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")]
    .find(item => item.textContent?.includes(text))?.getAttribute("aria-expanded")
  const click = (text: string) => act(() => [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")]
    .find(item => item.textContent?.includes(text))!.click())
  let root = mount("kid")
  try {
    // The open session reveals its project and its family.
    assert.deepEqual([expanded("Work"), expanded("2 child sessions")], ["true", "true"])
    click("2 child sessions")
    act(() => root.unmount())
    root = mount("kid")
    assert.deepEqual([expanded("Work"), expanded("2 child sessions")], ["true", "false"])
    click("Work")
    act(() => root.unmount())
    root = mount("kid")
    assert.equal(expanded("Work"), "false")
    // Opening a different session inside reveals both again.
    act(() => root.unmount())
    root = mount("other-kid")
    assert.deepEqual([expanded("Work"), expanded("2 child sessions")], ["true", "true"])
    // Revealed groups stay open once the open session is elsewhere.
    act(() => root.unmount())
    root = mount(null)
    assert.deepEqual([expanded("Work"), expanded("2 child sessions")], ["true", "true"])
  } finally {
    act(() => root.unmount())
    globalThis.window = previousWindow
    globalThis.document = previousDocument
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    dom.window.close()
  }
})

/** A session that counts how often each of its fields is read, to show what a step looks at without timing it. */
function counting<T extends Session>(session: T, reads: Map<string, number>): T {
  return new Proxy(session, {
    get(target, key, receiver) {
      if (typeof key === "string") reads.set(key, (reads.get(key) ?? 0) + 1)
      return Reflect.get(target, key, receiver)
    },
  })
}

/** Runs `work` with a document to render into. */
function withDocument(work: (container: HTMLElement) => void) {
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
  try {
    work(document.getElementById("root")!)
  } finally {
    globalThis.window = previousWindow
    globalThis.document = previousDocument
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    dom.window.close()
  }
}

test("a row is built once for each session object, so a list update rebuilds only what changed", () => {
  const other = { ...first, id: "other", title: "Publish notes", lastUserMessage: { at: later, text: "Share the draft" } }
  const [otherRow, firstRow] = historyRows([first, other], new Set())
  assert.deepEqual([otherRow.session, firstRow.session], [other, first])
  // The next list holds the same object for an unchanged session and a new one for the session that changed.
  const renamed = { ...other, title: "Publish the notes", titleEdited: true }
  const next = historyRows([renamed, first], new Set())
  assert.equal(next[1], firstRow)
  assert.notEqual(next[0], otherRow)
  assert.equal(next[0].title, "Publish the notes")
  // Home and the board list the same sessions as the menu and get the same rows.
  assert.equal(historyRows([first], new Set())[0], firstRow)
  // Whether a session came from Slack changes its title, so it has a row for each answer.
  const slack = historyRows([first], new Set(["first"]))[0]
  assert.notEqual(slack, firstRow)
  assert.deepEqual([slack.isSlack, slack.title, firstRow.isSlack, firstRow.title], [true, "The recording will not open", false, "Slack · can we fix this"])
  assert.equal(historyRows([first], new Set(["first"]))[0], slack)
})

test("finding each session's bot, and a family's pull-request head, reads a long list once", () => {
  const reads = new Map<string, number>()
  // Bot tasks whose own sessions name no bot, among a person's sessions.
  const sessions = Array.from({ length: 300 }, (_, index) => counting({
    ...first, id: `s${index}`, botId: index % 50 ? null : "bot", parentSessionId: index % 50 > 0 && index % 50 < 5 ? `s${index - index % 50}` : null,
  }, reads))
  const bots = sessionBotIds(sessions)
  assert.equal(bots.size, 30)
  assert.deepEqual(sessions.map(session => bots.get(session)), sessions.map(session => sessionBotId(session, sessions)))
  reads.clear()
  assert.equal(botSessions("bot", sessions).length, 30)
  assert.ok(reads.get("id")! < 20 * sessions.length, `${reads.get("id")} reads of an id for ${sessions.length} sessions`)
  // Every second session follows up on the pull request of the one before it, so each looks for its head.
  const paired = Array.from({ length: 300 }, (_, index) => counting({
    ...first, id: `p${index}`, lastUserMessage: { at: new Date(Date.parse(later) - index * 60_000).toISOString(), text: "Go" },
    pullRequests: [{ repository: "acme/app", prNumber: index >> 1, branch: "change", status: "open" as const }],
  }, reads))
  const rows = historyRows(paired, new Set())
  reads.clear()
  assert.equal(workingFamilies(rows).length, 0)
  assert.ok(reads.get("id")! < 20 * paired.length, `${reads.get("id")} reads of an id for ${paired.length} sessions`)
})

test("a closed Archive costs no time formatting, and the list regroups for a new list, not for each render around it", () => {
  const quiet = new Date(Date.now() - 4 * 24 * 3600_000).toISOString()
  const reads = new Map<string, number>()
  const old = Array.from({ length: 40 }, (_, index) => counting({
    ...first, id: `old-${index}`, title: `Old ${index}`, lastActiveAt: quiet, lastUserMessage: { at: quiet, text: "Go" },
    ...(index % 4 === 1 && { parentSessionId: `old-${index - 1}` }),
  }, reads))
  const rows = historyRows([first, ...old], new Set())
  const props = () => ({ rows, selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {} })
  // "4 days ago" is written on a row that is drawn. The archived families are only counted.
  const format = Intl.RelativeTimeFormat.prototype.format
  let formatted = 0
  Intl.RelativeTimeFormat.prototype.format = function (value: number, unit: Intl.RelativeTimeFormatUnit) { formatted++; return format.call(this, value, unit) }
  try {
    const markup = renderToStaticMarkup(createElement(SessionHistory, props()))
    assert.match(markup, /data-group="Archive"[^>]*><summary>Archive<small>30<\/small>/)
    assert.equal(formatted, 0)
  } finally { Intl.RelativeTimeFormat.prototype.format = format }
  withDocument(container => {
    const root = createRoot(container)
    try {
      act(() => root.render(createElement(SessionHistory, props())))
      assert.equal(container.querySelector('[data-group="Archive"] summary small')!.textContent, "30")
      // The page around the list renders again with the same list: a reply streaming, a key typed.
      reads.clear()
      act(() => root.render(createElement(SessionHistory, props())))
      assert.deepEqual([...reads], [], "no archived session is read again")
      // A new list is grouped again: the one session that changed leaves the Archive.
      const woken = { ...old[0], status: "running" as const }
      const next = historyRows([first, woken, ...old.slice(1)], new Set())
      act(() => root.render(createElement(SessionHistory, { ...props(), rows: next })))
      assert.equal(container.querySelector('[data-group="Archive"] summary small')!.textContent, "29")
      assert.match(container.querySelector('[data-group="Working"]')!.textContent!, /Old 0/)
      // So is the same list when the open session changes: an open session stays out of the Archive.
      act(() => root.render(createElement(SessionHistory, { ...props(), rows: next, selected: "old-8" })))
      assert.equal(container.querySelector('[data-group="Archive"] summary small')!.textContent, "28")
      assert.match(container.querySelector('[data-group="Recent"]')!.textContent!, /Old 8/)
    } finally { act(() => root.unmount()) }
  })
})

test("Home reads the list once for each update, not on every key typed in its message box", () => {
  const reads = new Map<string, number>()
  const bot = { ...first, id: "bot-chat", botId: "bot", isBotChat: true, needsYou: "Pick a region" }
  const sessions = [counting({ ...first, id: "ask", needsYou: "Decide" }, reads), counting({ ...first, id: "run", status: "running" as const }, reads), counting(bot, reads)]
  const props = () => ({ sessions, onOpen() {}, onOpenMenu() {} })
  withDocument(container => {
    const root = createRoot(container)
    try {
      act(() => root.render(createElement(HomeActivity, props())))
      // A bot's ask belongs to Bots, as in the menu.
      assert.deepEqual([...container.querySelectorAll("strong")].map(node => node.textContent), ["Decide"])
      assert.match(container.textContent!, /1 working/)
      reads.clear()
      act(() => root.render(createElement(HomeActivity, props())))
      assert.deepEqual([reads.get("status"), reads.get("parentSessionId"), reads.get("botId")], [undefined, undefined, undefined])
      const next = [...sessions.slice(0, 2), { ...first, id: "run-2", status: "running" as const }]
      act(() => root.render(createElement(HomeActivity, { ...props(), sessions: next })))
      assert.match(container.textContent!, /2 working/)
    } finally { act(() => root.unmount()) }
  })
})

test("a search lowercases each row when it is built, not again for every key typed", () => {
  const rows = historyRows([first, { ...first, id: "other", title: "Publish Notes", titleEdited: true, lastUserMessage: { at: later, text: "Share the DRAFT" } }], new Set())
  const lower = String.prototype.toLowerCase
  let lowered = 0
  String.prototype.toLowerCase = function () { lowered++; return lower.call(this) }
  try {
    // Each key looks through the same text: the title as stored, the title as shown and the last message.
    assert.deepEqual(filterHistoryRows(rows, "n").map(row => row.session.id), ["other", "first"])
    assert.deepEqual(filterHistoryRows(rows, "notes").map(row => row.session.id), ["other"])
    assert.deepEqual(filterHistoryRows(rows, "draft").map(row => row.session.id), ["other"])
    assert.deepEqual(filterHistoryRows(rows, "slack · can").map(row => row.session.id), ["first"])
    assert.deepEqual(filterHistoryRows(rows, "recording").map(row => row.session.id), ["first"])
    assert.equal(lowered, 0)
  } finally { String.prototype.toLowerCase = lower }
  assert.equal(filterHistoryRows(rows, ""), rows)
  // A row that was not built by the list, such as a copy with another title, is still searched.
  assert.deepEqual(filterHistoryRows([{ ...rows[0], title: "Renamed HERE" }], "here").length, 1)
})
