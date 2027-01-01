import assert from "node:assert/strict"
import test from "node:test"
import { ManualBoardStageSchema, SessionSchema, SessionStatusSchema } from "@moyai/shared"
import {
  boardTasks,
  canMoveToStage,
  cardNote,
  columnForSession,
  defaultFolderForNewTask,
  filterBoardTasks,
  formatRelativeTime,
  groupBoardColumns,
  isStaleNeedsInput,
  resolveBoardScope,
  sameBoardTask,
  scopeHeading,
  summarizeBoard,
} from "../src/components/kanbanState"

/** Runs `work` and says how many relative times ("4 days ago") were formatted meanwhile. */
function relativeTimesFormatted(work: () => void) {
  const format = Intl.RelativeTimeFormat.prototype.format
  let count = 0
  Intl.RelativeTimeFormat.prototype.format = function (value: number, unit: Intl.RelativeTimeFormatUnit) { count++; return format.call(this, value, unit) }
  try { work() } finally { Intl.RelativeTimeFormat.prototype.format = format }
  return count
}

const base = SessionSchema.parse({
  id: "s-1",
  title: "Add rate limiting to the public API",
  userId: "u-1",
  modelId: "anthropic/claude-fable-5",
  harnessId: "claude-code",
  blueprintId: "portable-default",
  createdAt: "2026-12-17T10:00:00Z",
  updatedAt: "2026-12-17T10:00:00Z",
  // Active recently: quiet fixtures should exercise the live columns, not the week-inactive auto-archive.
  lastActiveAt: new Date(Date.now() - 3600_000).toISOString(),
})

test("manual stage moves are available only for idle or paused sessions", () => {
  for (const status of SessionStatusSchema.options) {
    for (const stage of ManualBoardStageSchema.options) {
      assert.equal(canMoveToStage({ ...base, status }, stage), status === "idle" || status === "paused", `${status} -> ${stage}`)
    }
  }
})

test("all merged or all closed PRs prevent only a manual move to review", () => {
  const pr = (prNumber: number, status: string) => ({ repository: "example/web", prNumber, branch: "work", status })
  for (const status of ["merged", "closed"]) {
    const session = { ...base, pullRequests: [pr(1, status), pr(2, status)] }
    assert.equal(canMoveToStage(session, "in_review"), false)
    assert.equal(canMoveToStage(session, "backlog"), true)
    assert.equal(canMoveToStage(session, "done"), true)
  }
  assert.equal(canMoveToStage({ ...base, pullRequests: [] }, "in_review"), true)
  assert.equal(canMoveToStage({ ...base, pullRequests: [pr(1, "open"), pr(2, "closed")] }, "in_review"), true)
  assert.equal(canMoveToStage({ ...base, pullRequests: [pr(1, "merged"), pr(2, "closed")] }, "in_review"), true)
})

test("columnForSession prioritizes every runtime status over manual stages", () => {
  assert.equal(columnForSession({ ...base, status: "running", boardStage: "done" }), "in_progress")
  assert.equal(columnForSession({ ...base, status: "allocating", boardStage: "backlog" }), "in_progress")
  assert.equal(columnForSession({ ...base, status: "checkpointing", boardStage: "in_review" }), "in_review")
  assert.equal(columnForSession({ ...base, status: "checkpointing" }), "done")
  // A failed run stays failed while its workspace is saved, whatever its timers still say.
  const saving = { ...base, status: "checkpointing" as const, checkInAt: new Date(Date.now() + 60_000).toISOString() }
  assert.equal(columnForSession({ ...saving, checkpointAfterFailure: true }), "done")
  assert.equal(columnForSession(saving), "in_progress")
  assert.equal(cardNote({ column: "done", session: { ...saving, checkpointAfterFailure: true } }), "The run failed")
  assert.equal(columnForSession({ ...base, status: "waiting_approval", boardStage: "done" }), "in_progress")
  assert.equal(columnForSession({ ...base, status: "idle" }), "done")
  assert.equal(columnForSession({ ...base, status: "paused", latestEventSeq: 1 }), "done")
  assert.equal(columnForSession({ ...base, status: "failed", boardStage: "backlog" }), "done")
  assert.equal(columnForSession({ ...base, status: "archived", boardStage: "done" }), "archived")
  // An idle session has answered unless its agent said otherwise; a scheduled check-back keeps it working.
  assert.equal(columnForSession({ ...base, lastUserMessage: { at: base.updatedAt, text: "Investigate" } }), "done")
  assert.equal(columnForSession({ ...base, lastUserMessage: { at: base.updatedAt, text: "Investigate" }, checkInAt: new Date(Date.now() + 3600_000).toISOString() }), "in_progress")
})

test("columnForSession applies deliberate stages and otherwise derives progress from linked PRs", () => {
  const pr = (prNumber: number, status: string) => ({ repository: "example/web", prNumber, branch: "work", status })
  const open = [pr(1, "open"), pr(2, "merged")]
  assert.equal(columnForSession({ ...base, pullRequests: open }), "in_review")
  assert.equal(columnForSession({ ...base, boardStage: "done", pullRequests: open }), "done")
  // There is no Backlog column: a saved draft is placed like any other quiet session.
  assert.equal(columnForSession({ ...base, boardStage: "backlog", pullRequests: open }), "in_review")
  assert.equal(columnForSession({ ...base, boardStage: "backlog" }), "done")
  assert.equal(columnForSession({ ...base, boardStage: "in_review", pullRequests: [] }), "in_review")
  assert.equal(columnForSession({ ...base, boardStage: "in_review", pullRequests: [pr(1, "merged"), pr(2, "merged")] }), "done")
  assert.equal(columnForSession({ ...base, boardStage: "in_review", pullRequests: [pr(1, "closed"), pr(2, "closed")] }), "in_review")
  assert.equal(columnForSession({ ...base, latestEventSeq: 1, pullRequests: [pr(1, "closed"), pr(2, "merged")] }), "done")
})

test("a hand-set review placement and an unread update survive the auto-archive window; time alone ages a quiet task", () => {
  const stale = { ...base, latestEventSeq: 1, lastUserMessage: { at: base.updatedAt, text: "Go" }, lastActiveAt: "2026-12-01T10:00:00Z" }
  const justQuiet = Date.parse(stale.lastActiveAt) + 3600_000
  const longQuiet = Date.parse(stale.lastActiveAt) + 3 * 24 * 3600_000
  // A quiet idle session is finished; time alone then ages it into the archive.
  assert.equal(columnForSession(stale, justQuiet), "done")
  assert.equal(columnForSession(stale, longQuiet), "archived")
  assert.equal(columnForSession({ ...stale, boardStage: "in_review" }, longQuiet), "in_review")
  // An unread update keeps it visible (out of the archive).
  assert.equal(columnForSession(stale, longQuiet, new Set([stale.id])), "done")
  // A scheduled check-back is judged against the same clock as everything else.
  assert.equal(columnForSession({ ...stale, checkInAt: new Date(justQuiet + 3600_000).toISOString() }, justQuiet), "in_progress")
})

test("boardTasks leaves out bots and their own work, preserves work handed to a bot, and attaches project names", () => {
  const folders = [{ id: "f-api", name: "API Platform" }]
  const sessions = [
    { ...base, id: "t-1", folderId: "f-api", status: "running" as const },
    { ...base, id: "bot-dm", isBotChat: true, botId: "b-1", title: "Chat with Bot" },
    { ...base, id: "bot-task", botId: "b-1", taskKey: "tk-1", parentSessionId: "t-1", title: "Nightly check", status: "idle" as const },
    { ...base, id: "bot-own", botId: "b-1", taskKey: "tk-2", parentSessionId: "bot-dm", title: "Bot's own work" },
    { ...base, id: "orphan", folderId: "deleted-folder", status: "failed" as const },
  ]
  const tasks = boardTasks(sessions, folders, new Set())
  assert.deepEqual(tasks.map(t => t.session.id), ["bot-task", "orphan", "t-1"])
  assert.equal(tasks.find(t => t.session.id === "t-1")?.folderName, "API Platform")
  assert.equal(tasks.find(t => t.session.id === "orphan")?.folderName, null)
})

test("filterBoardTasks filters by project, unassigned, harness, search term, and archive visibility", () => {
  const folders = [
    { id: "f-api", name: "API Platform" },
    { id: "f-bugs", name: "Bug triage" },
  ]
  const tasks = boardTasks([
    { ...base, id: "s-run", title: "Add rate limiting", folderId: "f-api", status: "running", harnessId: "claude-code" },
    { ...base, id: "s-apr", title: "Upgrade Postgres driver", folderId: "f-api", status: "waiting_approval", harnessId: "codex" },
    { ...base, id: "s-fail", title: "Fix flaky checkout CI", folderId: "f-bugs", status: "failed", harnessId: "codex" },
    { ...base, id: "s-idle", title: "CSV export for reports", folderId: null, status: "idle", harnessId: "hermes" },
    { ...base, id: "s-archived", title: "Old task", folderId: "f-bugs", status: "archived" },
  ], folders, new Set())

  assert.equal(filterBoardTasks(tasks, { kind: "all" }, "", null).length, 4)
  assert.deepEqual(
    filterBoardTasks(tasks, { kind: "project", folderId: "f-bugs" }, "", null, true).map(t => t.session.id),
    ["s-archived", "s-fail"],
  )
  assert.deepEqual(
    filterBoardTasks(tasks, { kind: "project", folderId: "f-api" }, "", null).map(t => t.session.id).sort(),
    ["s-apr", "s-run"],
  )
  assert.deepEqual(
    filterBoardTasks(tasks, { kind: "unassigned" }, "", null).map(t => t.session.id),
    ["s-idle"],
  )
  assert.deepEqual(
    filterBoardTasks(tasks, { kind: "all" }, "", "codex").map(t => t.session.id).sort(),
    ["s-apr", "s-fail"],
  )
  assert.deepEqual(
    filterBoardTasks(tasks, { kind: "all" }, "postgres", null).map(t => t.session.id),
    ["s-apr"],
  )
  // Search looks through everything, like the sidebar's: an archived match surfaces without "Show archived".
  assert.deepEqual(
    filterBoardTasks(tasks, { kind: "all" }, "bug triage", null).map(t => t.session.id),
    ["s-archived", "s-fail"],
  )
})

test("groupBoardColumns always returns 4 primary columns and adds Archived only when present", () => {
  const tasks = boardTasks([
    { ...base, id: "s-1", status: "running" },
    { ...base, id: "s-2", status: "idle", needsYou: "Pick a region" },
  ], [], new Set())
  const columns = groupBoardColumns(tasks)
  assert.deepEqual(columns.map(c => c.id), ["needs_input", "in_progress", "in_review", "done"])
  assert.equal(columns[0].tasks.length, 1)
  assert.equal(columns[1].tasks.length, 1)

  const withArchived = boardTasks([{ ...base, id: "s-3", status: "archived" }], [], new Set())
  assert.deepEqual(groupBoardColumns(withArchived).map(c => c.id), [
    "needs_input", "in_progress", "in_review", "done", "archived",
  ])
})

test("summarizeBoard computes scope counts and working agents", () => {
  const folders = [
    { id: "f-api", name: "API Platform" },
    { id: "f-empty", name: "Mobile app" },
  ]
  const tasks = boardTasks([
    { ...base, id: "s-1", folderId: "f-api", status: "running", harnessId: "claude-code" },
    { ...base, id: "s-2", folderId: "f-api", needsYou: "Pick a region", harnessId: "codex" },
    { ...base, id: "s-3", folderId: null, status: "waiting_approval", harnessId: "codex" },
    { ...base, id: "s-4", folderId: null, status: "failed", harnessId: "hermes" },
    { ...base, id: "s-5", folderId: null, status: "archived" },
    { ...base, id: "s-6", folderId: null, latestEventSeq: 1 },
  ], folders, new Set())

  const summary = summarizeBoard(tasks, folders)
  assert.equal(summary.counts.all, 5)
  assert.equal(summary.counts.archived, 1)
  assert.equal(summary.counts.unassigned, 3)
  assert.equal(summary.counts.byFolder["f-api"], 2)
  assert.equal(summary.counts.byFolder["f-empty"], 0)
  assert.deepEqual(summary.counts.needsInputByFolder, { "f-api": 1, "f-empty": 0 })
  assert.equal(summary.workingCount, 1)
  assert.deepEqual(summary.workingHarnessIds, ["claude-code"])
  assert.deepEqual(summary.presentHarnessIds.sort(), ["claude-code", "codex", "hermes"])
})

test("resolveBoardScope falls back to all projects when a project is deleted", () => {
  const folders = [{ id: "f-1", name: "API Platform" }]
  assert.deepEqual(resolveBoardScope({ kind: "project", folderId: "f-1" }, folders), { kind: "project", folderId: "f-1" })
  assert.deepEqual(resolveBoardScope({ kind: "project", folderId: "missing" }, folders), { kind: "all" })
  assert.equal(scopeHeading({ kind: "project", folderId: "f-1" }, folders), "API Platform")
  assert.equal(scopeHeading({ kind: "unassigned" }, folders), "No project")
})

test("new tasks use the default only from All projects, not from No project", () => {
  const folders = [{ id: "chosen", name: "Selected project" }, { id: "default", name: "Default project", isDefault: true }]
  assert.equal(defaultFolderForNewTask({ kind: "project", folderId: "chosen" }, folders), "chosen")
  assert.equal(defaultFolderForNewTask({ kind: "all" }, folders), "default")
  assert.equal(defaultFolderForNewTask({ kind: "unassigned" }, folders), null)
  assert.equal(defaultFolderForNewTask({ kind: "all" }, []), null)
})

test("staleness begins 24 hours after activity, even if a task's metadata was edited since", () => {
  const [blocked, working] = boardTasks([
    { ...base, id: "blocked", needsYou: "Pick a region", updatedAt: "2026-12-18T09:00:00Z", lastActiveAt: "2026-12-17T10:00:00Z" },
    { ...base, id: "working", status: "running", lastActiveAt: "2026-12-17T10:00:00Z" },
  ], [], new Set())
  assert.equal(isStaleNeedsInput(blocked, new Date("2026-12-18T09:59:59Z")), false)
  assert.equal(isStaleNeedsInput(blocked, new Date("2026-12-18T10:00:00Z")), true)
  assert.equal(isStaleNeedsInput(working, new Date("2026-12-18T10:00:00Z")), false)
})

test("columns run Needs you oldest first and everything else most recently updated first", () => {
  const at = (id: string, updatedAt: string, extra: object) => ({ ...base, id, updatedAt, ...extra })
  const asking = { status: "failed" as const, needsYou: "Pick a region" }
  const [needsYou, working] = groupBoardColumns(boardTasks([
    at("asked-late", "2026-12-17T11:00:00Z", asking), at("asked-early", "2026-12-17T10:00:00Z", asking),
    at("working-early", "2026-12-17T10:00:00Z", { status: "running" }), at("working-late", "2026-12-17T11:00:00Z", { status: "running" }),
  ], [], new Set()))
  assert.deepEqual(needsYou.tasks.map(task => task.session.id), ["asked-early", "asked-late"])
  assert.deepEqual(working.tasks.map(task => task.session.id), ["working-late", "working-early"])
})

test("formatRelativeTime formats seconds, minutes, hours, and days", () => {
  const now = new Date("2026-12-17T12:00:00Z")
  assert.equal(formatRelativeTime(new Date("2026-12-17T11:59:30Z"), now), "just now")
  assert.equal(formatRelativeTime(new Date("2026-12-17T11:55:00Z"), now), "5m ago")
  assert.equal(formatRelativeTime(new Date("2026-12-17T09:00:00Z"), now), "3h ago")
  assert.equal(formatRelativeTime(new Date("2026-12-15T12:00:00Z"), now), "2d ago")
})

test("an idle session past the archive window (default 2 days) leaves the live columns for archived; placements and timers hold it back", () => {
  const stale = new Date(Date.now() - 9 * 24 * 3600_000).toISOString()
  const pr = (prNumber: number, status: string) => ({ repository: "example/web", prNumber, branch: "work", status })
  assert.equal(columnForSession({ ...base, latestEventSeq: 1, lastActiveAt: stale }), "archived")
  assert.equal(columnForSession({ ...base, lastActiveAt: stale, pullRequests: [pr(1, "merged")] }), "archived")
  // A hand-set stage is a deliberate placement; a running status or a check-back timer means it is not done.
  assert.equal(columnForSession({ ...base, lastActiveAt: stale, boardStage: "done" }), "done")
  assert.equal(columnForSession({ ...base, status: "running", lastActiveAt: stale }), "in_progress")
  assert.equal(columnForSession({ ...base, latestEventSeq: 1, lastActiveAt: stale, checkInAt: new Date(Date.now() + 3600_000).toISOString() }), "in_progress")
})

test("a session working toward a goal stays in Working between turns", () => {
  const between = { ...base, latestEventSeq: 3, lastUserMessage: { at: base.updatedAt, text: "Go" } }
  const goal = (state: "active" | "verifying" | "blocked") => ({
    state, objective: "Ship it", updatedAt: base.updatedAt, criteria: [], note: "", ticks: 0, maxTicks: null, expiresAt: null,
  })
  assert.equal(columnForSession(between), "done")
  assert.equal(columnForSession({ ...between, goal: goal("active") }), "in_progress")
  assert.equal(columnForSession({ ...between, goal: goal("verifying") }), "in_progress")
  assert.equal(columnForSession({ ...between, goal: goal("blocked") }), "done")
  // A failed run is over even if its goal is still marked active.
  assert.equal(columnForSession({ ...between, status: "failed", goal: goal("active") }), "done")
  assert.equal(columnForSession({ ...between, status: "failed", goal: goal("verifying"),
    pullRequests: [{ repository: "example/web", prNumber: 1, branch: "work", status: "open" }] }), "in_review")
  assert.equal(columnForSession({ ...between, status: "failed" }, Date.now(), new Set(), true), "done")
  assert.equal(columnForSession({ ...between, status: "failed", checkInAt: new Date(Date.now() + 3600_000).toISOString() }), "done")
  // A saved review stage still gives way once every pull request is merged.
  assert.equal(columnForSession({ ...between, status: "failed", boardStage: "in_review" }), "in_review")
  assert.equal(columnForSession({ ...between, status: "failed", boardStage: "in_review",
    pullRequests: [{ repository: "example/web", prNumber: 1, branch: "work", status: "merged" }] }), "done")
  // A hand-set review placement wins over live goal or awaited-child work.
  assert.equal(columnForSession({ ...between, goal: goal("active"), boardStage: "in_review" }), "in_review")
  assert.equal(columnForSession({ ...between, boardStage: "in_review" }, Date.now(), new Set(), true), "in_review")
})

test("live work follows placement: goals and awaited children count only in Working, and label their cards", () => {
  const between = { ...base, latestEventSeq: 3, lastUserMessage: { at: base.updatedAt, text: "Go" } }
  const goal = (state: "active" | "verifying") => ({
    state, objective: "Ship it", updatedAt: base.updatedAt, criteria: [], note: "", ticks: 0, maxTicks: null, expiresAt: null,
  })
  const child = { ...base, id: "kid", parentSessionId: "s-1", status: "running" as const, wakesParent: true }
  const botChild = { ...base, id: "bot-kid", parentSessionId: "s-other", status: "running" as const, botId: "b-1" }
  const botTask = { ...base, id: "task-kid", parentSessionId: "s-task", status: "running" as const, botId: "b-1", taskKey: "tk-9", wakesParent: true }
  // A finished task someone messaged directly keeps its taskKey, but this turn reports to nobody.
  const continuedTask = { ...base, id: "continued-kid", parentSessionId: "s-continued", status: "running" as const, botId: "b-1", taskKey: "tk-8" }
  const tasks = boardTasks([
    { ...between, goal: goal("active") },
    { ...between, id: "s-apr", status: "waiting_approval", goal: goal("active") },
    { ...between, id: "s-other" },
    { ...between, id: "s-task" },
    { ...between, id: "s-continued" },
    child, botChild, botTask, continuedTask,
  ], [], new Set())
  const column = (id: string) => tasks.find(task => task.session.id === id)?.column
  // A parent stays live only while a child's turn will wake it, as the server says.
  assert.equal(column("s-1"), "in_progress")
  assert.equal(column("s-task"), "in_progress")
  assert.equal(column("s-other"), "done")
  assert.equal(column("s-continued"), "done")
  // A turn paused on an approval stays in Working but must not count as working.
  assert.equal(column("s-apr"), "in_progress")
  assert.equal(summarizeBoard(tasks, []).workingCount, 6)
  // A turn can be queued behind a child's workspace save. Only a save that hides such a turn keeps the parent live.
  const saving = boardTasks([
    { ...between }, { ...between, id: "s-other" },
    { ...child, status: "checkpointing" }, { ...botChild, status: "checkpointing" },
  ], [], new Set())
  assert.equal(saving.find(task => task.session.id === "s-1")?.column, "in_progress")
  assert.equal(saving.find(task => task.session.id === "s-other")?.column, "done")
  assert.equal(summarizeBoard(saving, []).workingCount, 1)
})

test("what the agent needs from the user outranks PRs, timers and age, but not live work or a card marked done", () => {
  const pr = (status: string) => [{ repository: "example/web", prNumber: 1, branch: "work", status }]
  const asked = { ...base, latestEventSeq: 3, lastUserMessage: { at: base.updatedAt, text: "Go" }, needsYou: "Pick a region" }
  for (const extra of [{}, { pullRequests: pr("open") }, { pullRequests: pr("merged") }, { lastActiveAt: "2026-01-01T00:00:00Z" },
    { checkInAt: new Date(Date.now() + 3600_000).toISOString() }]) {
    assert.equal(columnForSession({ ...asked, ...extra }), "needs_input")
  }
  assert.equal(columnForSession({ ...asked, status: "running" }), "in_progress")
  assert.equal(columnForSession({ ...asked, boardStage: "done" }), "done")
})

test("only the agent's own request puts a card in Needs you", () => {
  const goal = (state: "blocked" | "paused") => ({
    state, objective: "Ship it", updatedAt: base.updatedAt, criteria: [], note: "", ticks: 0, maxTicks: null, expiresAt: null,
  })
  const closed = [{ repository: "example/web", prNumber: 1, branch: "work", status: "closed" }]
  // Everything that used to land there without the agent asking.
  const older: Partial<typeof base>[] = [{ status: "waiting_approval" }, { status: "failed" }, { boardStage: "backlog" }, {},
    { goal: goal("blocked") }, { goal: goal("paused") }, { pullRequests: closed }]
  for (const extra of older) {
    assert.notEqual(columnForSession({ ...base, ...extra }), "needs_input", JSON.stringify(extra))
    assert.equal(columnForSession({ ...base, ...extra, needsYou: "Pick a region" }), "needs_input", JSON.stringify(extra))
  }
  const chat = { ...base, isBotChat: true, botId: "b-1" }
  // A bot that needs you says so in Bots, not here.
  assert.deepEqual(boardTasks([chat, { ...chat, id: "asking", needsYou: "Pick a region" }], [], new Set()), [])
})

test("cards say what their column alone would hide, and search finds it", () => {
  const ran = { latestEventSeq: 3, lastUserMessage: { at: base.updatedAt, text: "Go" } }
  const goal = (state: "blocked" | "paused", note = "") => ({
    state, objective: "Ship it", updatedAt: base.updatedAt, criteria: [], note, ticks: 0, maxTicks: null, expiresAt: null,
  })
  const reason = (extra: Partial<typeof base>) => {
    const [task] = boardTasks([{ ...base, ...ran, ...extra }], [], new Set())
    return cardNote(task)
  }
  assert.equal(reason({ status: "waiting_approval" }), "Waiting for your approval")
  assert.equal(reason({ status: "failed" }), "The run failed")
  assert.equal(reason({ needsYou: "Pick a region" }), "Pick a region")
  assert.equal(reason({ goal: goal("blocked", "Needs a deploy key") }), "Needs a deploy key")
  assert.equal(reason({ goal: goal("blocked") }), "The goal is blocked")
  assert.equal(reason({ goal: goal("paused") }), "The goal is paused")
  assert.equal(reason({ pullRequests: [{ repository: "example/web", prNumber: 1, branch: "work", status: "closed" }] }), "PR closed without merging")
  assert.equal(reason({ latestEventSeq: 0, lastUserMessage: undefined }), "Not started yet")
  assert.equal(reason({}), null)
  assert.equal(reason({ status: "running", needsYou: "Pick a region" }), null)

  const tasks = boardTasks([{ ...base, ...ran, needsYou: "Pick a region" }, { ...base, ...ran, id: "other" }], [], new Set())
  assert.deepEqual(filterBoardTasks(tasks, { kind: "all" }, "region", null).map(task => task.session.id), [base.id])
})

test("placing a long-quiet session on the board formats no time for it", () => {
  const quiet = new Date(Date.now() - 4 * 24 * 3600_000).toISOString()
  const old = Array.from({ length: 30 }, (_, index) => ({ ...base, id: `old-${index}`, latestEventSeq: 3, lastActiveAt: quiet, lastUserMessage: { at: quiet, text: "Go" } }))
  let tasks: ReturnType<typeof boardTasks> = []
  // A card's relative time is written when the card is drawn. Most of a long history is archived and never is.
  assert.equal(relativeTimesFormatted(() => { tasks = boardTasks(old, [], new Set()) }), 0)
  assert.deepEqual([...new Set(tasks.map(task => task.column))], ["archived"])
})

test("a task a list update left as it was is the same card, and a change to anything the card shows is not", () => {
  const now = Date.parse("2026-12-17T11:00:00Z")
  const listed = (extra: object = {}) => JSON.parse(JSON.stringify({
    ...base, needsYou: "Pick a region", lastUserMessage: { at: "2026-12-17T10:00:00Z", text: "Go" },
    pullRequests: [{ repository: "example/web", prNumber: 7, branch: "work", status: "open" }], ...extra,
  }))
  const task = (session: object, slack = new Set<string>()) => boardTasks([SessionSchema.parse(session)], [{ id: "f-1", name: "API" }], slack, now)[0]
  const before = task(listed())
  assert.notEqual(task(listed()).session, before.session)
  assert.ok(sameBoardTask(before, task(listed())))
  assert.ok(!sameBoardTask(before, task(listed({ title: "Renamed" }))))
  assert.ok(!sameBoardTask(before, task(listed({ needsYou: null }))), "the card moved to another column")
  assert.ok(!sameBoardTask(before, task(listed({ pullRequests: [{ repository: "example/web", prNumber: 7, branch: "work", status: "merged" }] }))))
  assert.ok(!sameBoardTask(before, task(listed({ pullRequests: [] }))))
  assert.ok(!sameBoardTask(before, task(listed({ folderId: "f-1" }))))
  assert.ok(!sameBoardTask(before, task(listed(), new Set([base.id]))), "it became a Slack session")
  assert.ok(!sameBoardTask(before, { ...before, awaitingChild: true }))
  assert.ok(!sameBoardTask(before, { ...before, session: { ...before.session, goal: undefined, needsYou: undefined } as never }), "a missing field is not an undefined one")
})
