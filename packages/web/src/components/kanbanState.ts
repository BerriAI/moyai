import type { Session, SessionFolder } from "@moyai/shared"
import type { AppRoute } from "../appRoute"
import { historyRows } from "./SessionHistory"

export type KanbanColumnId = "in_progress" | "needs_approval" | "ready" | "failed" | "archived"
export type KanbanTone = "active" | "warning" | "ready" | "danger" | "muted"
export type BoardViewId = "all" | "active" | "attention"

export type BoardScope =
  | { kind: "view"; view: BoardViewId }
  | { kind: "project"; folderId: string }
  | { kind: "unassigned" }

export interface KanbanColumnSpec {
  id: KanbanColumnId
  label: string
  tone: KanbanTone
}

export const PRIMARY_COLUMNS: readonly KanbanColumnSpec[] = [
  { id: "in_progress", label: "In progress", tone: "active" },
  { id: "needs_approval", label: "Needs approval", tone: "warning" },
  { id: "ready", label: "Ready", tone: "ready" },
  { id: "failed", label: "Failed", tone: "danger" },
]

export const ARCHIVED_COLUMN: KanbanColumnSpec = {
  id: "archived",
  label: "Archived",
  tone: "muted",
}

export type HistoryRow = ReturnType<typeof historyRows>[number]

export interface KanbanTask extends HistoryRow {
  column: KanbanColumnId
  folderName: string | null
}

export interface KanbanColumnGroup extends KanbanColumnSpec {
  tasks: KanbanTask[]
}

export interface BoardSummary {
  counts: {
    all: number
    active: number
    attention: number
    unassigned: number
    byFolder: Record<string, number>
  }
  workingCount: number
  workingHarnessIds: string[]
  presentHarnessIds: string[]
}

export function columnForStatus(status: Session["status"]): KanbanColumnId {
  switch (status) {
    case "running":
    case "allocating":
    case "checkpointing":
      return "in_progress"
    case "waiting_approval":
      return "needs_approval"
    case "failed":
      return "failed"
    case "archived":
      return "archived"
    case "idle":
    case "paused":
    default:
      return "ready"
  }
}

export function boardTasks(
  sessions: Session[],
  folders: SessionFolder[],
  slack: ReadonlySet<string>,
): KanbanTask[] {
  const folderNames = new Map(folders.map(folder => [folder.id, folder.name]))
  const taskSessions = sessions.filter(session => !session.isBotChat)
  return historyRows(taskSessions, slack).map(row => ({
    ...row,
    column: columnForStatus(row.session.status),
    folderName: row.session.folderId ? (folderNames.get(row.session.folderId) ?? null) : null,
  }))
}

export function resolveBoardScope(scope: BoardScope, folders: readonly Pick<SessionFolder, "id">[]): BoardScope {
  if (scope.kind === "project" && !folders.some(folder => folder.id === scope.folderId)) {
    return { kind: "view", view: "all" }
  }
  return scope
}

export function resolveBoardRoute(route: AppRoute, folders: readonly Pick<SessionFolder, "id">[] | undefined): AppRoute {
  if (route.tab !== "board" || !folders) return route
  const scope = resolveBoardScope(route.scope, folders)
  return scope === route.scope ? route : { ...route, scope }
}

export function matchesBoardScope(task: KanbanTask, scope: BoardScope): boolean {
  switch (scope.kind) {
    case "view":
      if (scope.view === "all") return true
      if (scope.view === "active") return task.column === "in_progress" || task.column === "needs_approval"
      return task.column === "needs_approval" || task.column === "failed"
    case "project":
      return task.session.folderId === scope.folderId
    case "unassigned":
      return task.folderName === null
  }
}

export function filterBoardTasks(
  tasks: KanbanTask[],
  scope: BoardScope,
  search: string,
  harnessId: string | null,
): KanbanTask[] {
  const term = search.trim().toLowerCase()
  return tasks.filter(task => {
    if (!matchesBoardScope(task, scope)) return false
    if (harnessId && task.session.harnessId !== harnessId) return false
    if (!term) return true
    return [
      task.title,
      task.session.title,
      task.preview,
      task.session.lastUserMessage?.text ?? "",
      task.folderName ?? "",
      task.session.harnessId,
    ].some(value => value.toLowerCase().includes(term))
  })
}

export function groupBoardColumns(tasks: KanbanTask[]): KanbanColumnGroup[] {
  const buckets = new Map<KanbanColumnId, KanbanTask[]>()
  for (const col of PRIMARY_COLUMNS) buckets.set(col.id, [])
  buckets.set(ARCHIVED_COLUMN.id, [])

  for (const task of tasks) {
    buckets.get(task.column)!.push(task)
  }

  const groups: KanbanColumnGroup[] = PRIMARY_COLUMNS.map(col => ({
    ...col,
    tasks: buckets.get(col.id)!,
  }))
  const archived = buckets.get(ARCHIVED_COLUMN.id)!
  if (archived.length > 0) {
    groups.push({ ...ARCHIVED_COLUMN, tasks: archived })
  }
  return groups
}

export function summarizeBoard(tasks: KanbanTask[], folders: SessionFolder[]): BoardSummary {
  const byFolder: Record<string, number> = {}
  for (const folder of folders) byFolder[folder.id] = 0

  let active = 0
  let attention = 0
  let unassigned = 0
  let workingCount = 0
  const workingHarnesses = new Set<string>()
  const presentHarnesses = new Set<string>()

  for (const task of tasks) {
    presentHarnesses.add(task.session.harnessId)
    if (task.column === "in_progress") {
      workingCount++
      active++
      workingHarnesses.add(task.session.harnessId)
    } else if (task.column === "needs_approval") {
      active++
      attention++
    } else if (task.column === "failed") {
      attention++
    }

    if (task.folderName !== null && task.session.folderId) {
      byFolder[task.session.folderId] = (byFolder[task.session.folderId] ?? 0) + 1
    } else {
      unassigned++
    }
  }

  return {
    counts: {
      all: tasks.length,
      active,
      attention,
      unassigned,
      byFolder,
    },
    workingCount,
    workingHarnessIds: Array.from(workingHarnesses),
    presentHarnessIds: Array.from(presentHarnesses),
  }
}

const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })

export function formatRelativeTime(date: Date, now: Date = new Date()): string {
  const diffSeconds = Math.max(0, Math.floor((now.getTime() - date.getTime()) / 1000))
  if (diffSeconds < 60) return "just now"
  const diffMinutes = Math.floor(diffSeconds / 60)
  if (diffMinutes < 60) return `${diffMinutes}m ago`
  const diffHours = Math.floor(diffMinutes / 60)
  if (diffHours < 24) return `${diffHours}h ago`
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays < 7) return `${diffDays}d ago`
  return shortDate.format(date)
}

export function scopeHeading(scope: BoardScope, folders: SessionFolder[]): string {
  switch (scope.kind) {
    case "view":
      if (scope.view === "all") return "All tasks"
      if (scope.view === "active") return "Active tasks"
      return "Needs attention"
    case "project":
      return folders.find(folder => folder.id === scope.folderId)?.name ?? "Project"
    case "unassigned":
      return "No project"
  }
}
