import assert from "node:assert/strict"
import test from "node:test"
import { SessionSchema } from "@moyai/shared"
import {
  boardTasks,
  columnForStatus,
  filterBoardTasks,
  formatRelativeTime,
  groupBoardColumns,
  resolveBoardScope,
  scopeHeading,
  summarizeBoard,
} from "../src/components/kanbanState"

const base = SessionSchema.parse({
  id: "s-1",
  title: "Add rate limiting to the public API",
  userId: "u-1",
  modelId: "anthropic/claude-fable-5",
  harnessId: "claude-code",
  blueprintId: "portable-default",
  createdAt: "2026-12-17T10:00:00Z",
  updatedAt: "2026-12-17T10:00:00Z",
  lastActiveAt: "2026-12-17T10:00:00Z",
})

test("columnForStatus maps every session status to its kanban column", () => {
  assert.equal(columnForStatus("running"), "in_progress")
  assert.equal(columnForStatus("allocating"), "in_progress")
  assert.equal(columnForStatus("checkpointing"), "in_progress")
  assert.equal(columnForStatus("waiting_approval"), "needs_approval")
  assert.equal(columnForStatus("idle"), "ready")
  assert.equal(columnForStatus("paused"), "ready")
  assert.equal(columnForStatus("failed"), "failed")
  assert.equal(columnForStatus("archived"), "archived")
})

test("boardTasks excludes bot DM chats, preserves delegated bot tasks, and attaches project names", () => {
  const folders = [{ id: "f-api", name: "API Platform" }]
  const sessions = [
    { ...base, id: "t-1", folderId: "f-api", status: "running" as const },
    { ...base, id: "bot-dm", isBotChat: true, botId: "b-1", title: "Chat with Bot" },
    { ...base, id: "bot-task", botId: "b-1", taskKey: "tk-1", title: "Nightly check", status: "idle" as const },
    { ...base, id: "orphan", folderId: "deleted-folder", status: "failed" as const },
  ]
  const tasks = boardTasks(sessions, folders, new Set())
  assert.deepEqual(tasks.map(t => t.session.id), ["bot-task", "orphan", "t-1"])
  assert.equal(tasks.find(t => t.session.id === "t-1")?.folderName, "API Platform")
  assert.equal(tasks.find(t => t.session.id === "orphan")?.folderName, null)
})

test("filterBoardTasks filters by view, project, unassigned, harness, and search term", () => {
  const folders = [
    { id: "f-api", name: "API Platform" },
    { id: "f-bugs", name: "Bug triage" },
  ]
  const tasks = boardTasks([
    { ...base, id: "s-run", title: "Add rate limiting", folderId: "f-api", status: "running", harnessId: "claude-code" },
    { ...base, id: "s-apr", title: "Upgrade Postgres driver", folderId: "f-api", status: "waiting_approval", harnessId: "codex" },
    { ...base, id: "s-fail", title: "Fix flaky checkout CI", folderId: "f-bugs", status: "failed", harnessId: "codex" },
    { ...base, id: "s-idle", title: "CSV export for reports", folderId: null, status: "idle", harnessId: "hermes" },
  ], folders, new Set())

  assert.equal(filterBoardTasks(tasks, { kind: "view", view: "all" }, "", null).length, 4)
  assert.deepEqual(
    filterBoardTasks(tasks, { kind: "view", view: "active" }, "", null).map(t => t.session.id).sort(),
    ["s-apr", "s-run"],
  )
  assert.deepEqual(
    filterBoardTasks(tasks, { kind: "view", view: "attention" }, "", null).map(t => t.session.id).sort(),
    ["s-apr", "s-fail"],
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
    filterBoardTasks(tasks, { kind: "view", view: "all" }, "", "codex").map(t => t.session.id).sort(),
    ["s-apr", "s-fail"],
  )
  assert.deepEqual(
    filterBoardTasks(tasks, { kind: "view", view: "all" }, "postgres", null).map(t => t.session.id),
    ["s-apr"],
  )
  assert.deepEqual(
    filterBoardTasks(tasks, { kind: "view", view: "all" }, "bug triage", null).map(t => t.session.id),
    ["s-fail"],
  )
})

test("groupBoardColumns always returns 4 primary columns and adds Archived only when present", () => {
  const tasks = boardTasks([
    { ...base, id: "s-1", status: "running" },
    { ...base, id: "s-2", status: "idle" },
  ], [], new Set())
  const columns = groupBoardColumns(tasks)
  assert.deepEqual(columns.map(c => c.id), ["in_progress", "needs_approval", "ready", "failed"])
  assert.equal(columns[0].tasks.length, 1)
  assert.equal(columns[2].tasks.length, 1)

  const withArchived = boardTasks([{ ...base, id: "s-3", status: "archived" }], [], new Set())
  assert.deepEqual(groupBoardColumns(withArchived).map(c => c.id), [
    "in_progress", "needs_approval", "ready", "failed", "archived",
  ])
})

test("summarizeBoard computes scope counts and working agents", () => {
  const folders = [
    { id: "f-api", name: "API Platform" },
    { id: "f-empty", name: "Mobile app" },
  ]
  const tasks = boardTasks([
    { ...base, id: "s-1", folderId: "f-api", status: "running", harnessId: "claude-code" },
    { ...base, id: "s-2", folderId: "f-api", status: "allocating", harnessId: "codex" },
    { ...base, id: "s-3", folderId: null, status: "waiting_approval", harnessId: "codex" },
    { ...base, id: "s-4", folderId: null, status: "failed", harnessId: "hermes" },
  ], folders, new Set())

  const summary = summarizeBoard(tasks, folders)
  assert.equal(summary.counts.all, 4)
  assert.equal(summary.counts.active, 3)
  assert.equal(summary.counts.attention, 2)
  assert.equal(summary.counts.unassigned, 2)
  assert.equal(summary.counts.byFolder["f-api"], 2)
  assert.equal(summary.counts.byFolder["f-empty"], 0)
  assert.equal(summary.workingCount, 2)
  assert.deepEqual(summary.workingHarnessIds.sort(), ["claude-code", "codex"])
})

test("resolveBoardScope falls back to all tasks when a project is deleted", () => {
  const folders = [{ id: "f-1", name: "API Platform" }]
  assert.deepEqual(resolveBoardScope({ kind: "project", folderId: "f-1" }, folders), { kind: "project", folderId: "f-1" })
  assert.deepEqual(resolveBoardScope({ kind: "project", folderId: "missing" }, folders), { kind: "view", view: "all" })
  assert.equal(scopeHeading({ kind: "project", folderId: "f-1" }, folders), "API Platform")
  assert.equal(scopeHeading({ kind: "unassigned" }, folders), "No project")
})

test("formatRelativeTime formats seconds, minutes, hours, and days", () => {
  const now = new Date("2026-12-17T12:00:00Z")
  assert.equal(formatRelativeTime(new Date("2026-12-17T11:59:30Z"), now), "just now")
  assert.equal(formatRelativeTime(new Date("2026-12-17T11:55:00Z"), now), "5m ago")
  assert.equal(formatRelativeTime(new Date("2026-12-17T09:00:00Z"), now), "3h ago")
  assert.equal(formatRelativeTime(new Date("2026-12-15T12:00:00Z"), now), "2d ago")
})
