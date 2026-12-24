import type { BoardStage, ManualBoardStage, Session, SessionFolder } from "@moyai/shared"
import type { AppRoute } from "../appRoute"
import { autoArchived, historyRows, needsYou } from "./SessionHistory"

// The board has no Backlog column: a saved draft is placed like any other quiet session and keeps its Start action.
export type KanbanColumnId = Exclude<BoardStage, "backlog">
export type KanbanTone = "active" | "warning" | "ready" | "done" | "muted"
export type BoardLayout = "board" | "list"
type ColumnId = KanbanColumnId | "archived"

export type BoardScope =
  | { kind: "all" }
  | { kind: "project"; folderId: string }
  | { kind: "unassigned" }

export interface KanbanColumnSpec<Id extends ColumnId = ColumnId> {
  id: Id
  label: string
  hint?: string
  tone: KanbanTone
}

export const PRIMARY_COLUMNS: readonly KanbanColumnSpec<KanbanColumnId>[] = [
  { id: "needs_input", label: "Needs you", hint: "Stuck until you do something", tone: "warning" },
  { id: "in_progress", label: "Working", hint: "An agent is on it", tone: "active" },
  { id: "in_review", label: "Open PRs", hint: "Built, but not merged yet", tone: "ready" },
  { id: "done", label: "Finished", hint: "Nothing running or waiting on you", tone: "done" },
]

export const ARCHIVED_COLUMN: KanbanColumnSpec = {
  id: "archived",
  label: "Archived",
  tone: "muted",
}

export type HistoryRow = ReturnType<typeof historyRows>[number]

export interface KanbanTask extends HistoryRow {
  column: ColumnId
  folderName: string | null
  /** A running child of this session will report back and wake it. */
  awaitingChild: boolean
}

export interface KanbanColumnGroup extends KanbanColumnSpec {
  tasks: KanbanTask[]
}

export interface BoardSummary {
  counts: {
    all: number
    archived: number
    unassigned: number
    byFolder: Record<string, number>
    needsInputByFolder: Record<string, number>
  }
  workingCount: number
  workingHarnessIds: string[]
  presentHarnessIds: string[]
}

export function isWorkingStatus(status: Session["status"]): boolean {
  return status === "running" || status === "allocating" || status === "checkpointing"
}

export function canMoveToStage(session: Session, stage: ManualBoardStage): boolean {
  const { status, pullRequests } = session
  if (status === "archived" || isWorkingStatus(status) || status === "waiting_approval" || status === "failed") return false
  if (stage === "in_review" && pullRequests?.length &&
    (pullRequests.every(pr => pr.status === "merged") || pullRequests.every(pr => pr.status === "closed"))) return false
  return true
}

function neverStarted(session: Session): boolean {
  // A harness-switch fork records a status event on creation, so it only counts once someone has prompted it.
  return !session.lastUserMessage && (session.latestEventSeq === 0 || Boolean(session.linkedFromSessionId))
}

function allClosed({ pullRequests }: Session): boolean {
  return Boolean(pullRequests?.length && pullRequests.every(pr => pr.status === "closed"))
}

/** What a card says about its state: the agent's own words in Needs you, otherwise anything its column alone would hide. */
export function cardNote({ column, session }: Pick<KanbanTask, "column" | "session">): string | null {
  if (column === "needs_input") return session.needsYou ?? null
  if (session.status === "waiting_approval") return "Waiting for your approval"
  if (column === "archived" || session.boardStage === "done" || isWorkingStatus(session.status)) return null
  if (session.status === "failed") return "The run failed"
  if (session.boardStage === "backlog" || neverStarted(session)) return "Not started yet"
  if (session.goal?.state === "blocked") return session.goal.note || "The goal is blocked"
  if (allClosed(session)) return "PR closed without merging"
  if (session.goal?.state === "paused") return "The goal is paused"
  return null
}

const NO_UNSEEN: ReadonlySet<string> = new Set()

export function columnForSession(session: Session, now = Date.now(), unseen: ReadonlySet<string> = NO_UNSEEN, awaitingChild = false): KanbanColumnId | "archived" {
  const { status, boardStage, pullRequests } = session
  if (status === "archived") return "archived"
  if (isWorkingStatus(status)) return "in_progress"
  if (needsYou(session)) return "needs_input"
  // A turn paused on an approval is still in progress.
  if (status === "waiting_approval") return "in_progress"
  // A stage someone set by hand is a placement to respect: it never auto-archives out from under them.
  if (boardStage === "done") return "done"
  // A failed run is over, whatever its goal, children or timers still say.
  if (status === "failed") return boardStage === "in_review" || pullRequests?.some(pr => pr.status === "open") ? "in_review" : "done"
  // A goal still being worked or verified, or a running child whose result will wake this session, is the
  // agent's move between turns: such work stays live instead of archiving or following its pull requests.
  // A hand-set review stage wins over both — the user placed the card there knowing the work continues.
  if (boardStage !== "in_review") {
    if (session.goal?.state === "active" || session.goal?.state === "verifying") return "in_progress"
    if (awaitingChild) return "in_progress"
    // An unread update stays visible, mirroring the sidebar keeping unseen families out of its Archive.
    if (!unseen.has(session.id)
      && autoArchived(session, new Date(session.lastUserMessage?.at ?? session.createdAt), now)) return "archived"
  }
  if (pullRequests?.some(pr => pr.status === "open")) return "in_review"
  if (pullRequests?.length && pullRequests.every(pr => pr.status === "merged")) return "done"
  if (boardStage === "in_review") return "in_review"
  // A scheduled check-back also means the agent owns the next move. Any other quiet session is
  // finished: an agent that still needs the user says so through needsYou.
  if (session.checkInAt && Date.parse(session.checkInAt) > now) return "in_progress"
  return "done"
}

export function boardTasks(
  sessions: Session[],
  folders: SessionFolder[],
  slack: ReadonlySet<string>,
  now = Date.now(),
  unseen: ReadonlySet<string> = NO_UNSEEN,
): KanbanTask[] {
  const folderNames = new Map(folders.map(folder => [folder.id, folder.name]))
  // A parent that delegated work and ended its turn wakes when the running child reports back.
  // The server says which working children have a turn whose result wakes the parent: a delegated task's
  // admitted turn and a plain child's parent-started turns do; a turn someone sent the child directly does not.
  const awaiting = new Set<string>()
  for (const session of sessions) {
    if (session.parentSessionId && isWorkingStatus(session.status) && session.wakesParent) {
      awaiting.add(session.parentSessionId)
    }
  }
  // A bot chat is not a task, but one whose agent needs the user shows here as it does in the sidebar.
  const taskSessions = sessions.filter(session => (!session.isBotChat || needsYou(session)) && !session.sharedBy)
  return historyRows(taskSessions, slack).map(row => ({
    ...row,
    column: columnForSession(row.session, now, unseen, awaiting.has(row.session.id)),
    awaitingChild: awaiting.has(row.session.id),
    folderName: row.session.folderId ? (folderNames.get(row.session.folderId) ?? null) : null,
  }))
}

export function resolveBoardScope(scope: BoardScope, folders: readonly Pick<SessionFolder, "id">[]): BoardScope {
  if (scope.kind === "project" && !folders.some(folder => folder.id === scope.folderId)) {
    return { kind: "all" }
  }
  return scope
}

export function resolveBoardRoute(route: AppRoute, folders: readonly Pick<SessionFolder, "id">[] | undefined): AppRoute {
  if (route.tab !== "board" || !folders) return route
  const scope = resolveBoardScope(route.scope, folders)
  return scope === route.scope ? route : { ...route, scope }
}

export function defaultFolderForNewTask(scope: BoardScope, folders: SessionFolder[]): string | null {
  if (scope.kind === "project") return scope.folderId
  if (scope.kind === "unassigned") return null
  return folders.find(folder => folder.isDefault)?.id ?? null
}

export function matchesBoardScope(task: KanbanTask, scope: BoardScope): boolean {
  switch (scope.kind) {
    case "all":
      return true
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
  showArchived = false,
): KanbanTask[] {
  const term = search.trim().toLowerCase()
  return tasks.filter(task => {
    if (!matchesBoardScope(task, scope)) return false
    // Search looks through everything, like the sidebar's: an archived match must not silently vanish from results.
    if (!showArchived && !term && task.column === "archived") return false
    if (harnessId && task.session.harnessId !== harnessId) return false
    if (!term) return true
    return [
      task.title,
      task.session.title,
      task.preview,
      cardNote(task) ?? "",
      task.session.lastUserMessage?.text ?? "",
      task.session.backlogDraft?.content ?? "",
      task.folderName ?? "",
      task.session.harnessId,
    ].some(value => value.toLowerCase().includes(term))
  })
}

export function groupBoardColumns(tasks: KanbanTask[]): KanbanColumnGroup[] {
  const buckets = new Map<ColumnId, KanbanTask[]>()
  for (const col of PRIMARY_COLUMNS) buckets.set(col.id, [])
  buckets.set(ARCHIVED_COLUMN.id, [])

  for (const task of tasks) {
    buckets.get(task.column)!.push(task)
  }

  const groups: KanbanColumnGroup[] = PRIMARY_COLUMNS.map(col => ({
    ...col,
    tasks: sortProjectTasks(buckets.get(col.id)!),
  }))
  const archived = buckets.get(ARCHIVED_COLUMN.id)!
  if (archived.length > 0) {
    groups.push({ ...ARCHIVED_COLUMN, tasks: archived })
  }
  return groups
}

/** Live work, for the header count and card label: the session's own running turn, or a card the goal or an
    awaited child holds in Working. Placement rules (hand stages, approval, failure) exclude the rest. */
export function liveBoardTask(task: Pick<KanbanTask, "column" | "session" | "awaitingChild">): boolean {
  if (isWorkingStatus(task.session.status)) return true
  if (task.column !== "in_progress" || task.session.status === "waiting_approval") return false
  const goal = task.session.goal?.state
  return goal === "active" || goal === "verifying" || task.awaitingChild
}

export function summarizeBoard(tasks: KanbanTask[], folders: SessionFolder[]): BoardSummary {
  const byFolder: Record<string, number> = Object.fromEntries(folders.map(folder => [folder.id, 0]))
  const needsInputByFolder: Record<string, number> = Object.fromEntries(folders.map(folder => [folder.id, 0]))

  let archived = 0
  let unassigned = 0
  let workingCount = 0
  const workingHarnesses = new Set<string>()
  const presentHarnesses = new Set<string>()

  for (const task of tasks) {
    presentHarnesses.add(task.session.harnessId)
    if (task.column === "archived") {
      archived++
      continue
    }
    if (liveBoardTask(task)) {
      workingCount++
      workingHarnesses.add(task.session.harnessId)
    }

    if (task.folderName !== null && task.session.folderId) {
      byFolder[task.session.folderId] = (byFolder[task.session.folderId] ?? 0) + 1
      if (task.column === "needs_input") {
        needsInputByFolder[task.session.folderId] = (needsInputByFolder[task.session.folderId] ?? 0) + 1
      }
    } else {
      unassigned++
    }
  }

  return {
    counts: {
      all: tasks.length - archived,
      archived,
      unassigned,
      byFolder,
      needsInputByFolder,
    },
    workingCount,
    workingHarnessIds: Array.from(workingHarnesses),
    presentHarnessIds: Array.from(presentHarnesses),
  }
}

export function isStaleNeedsInput(task: KanbanTask, now: Date = new Date()): boolean {
  return task.column === "needs_input" && now.getTime() - Date.parse(task.session.lastActiveAt) >= 24 * 60 * 60 * 1000
}

function sortProjectTasks(tasks: KanbanTask[]): KanbanTask[] {
  return tasks.slice().sort((a, b) => {
    const aNeedsInput = a.column === "needs_input"
    const bNeedsInput = b.column === "needs_input"
    if (aNeedsInput !== bNeedsInput) return aNeedsInput ? -1 : 1
    const difference = Date.parse(b.session.updatedAt) - Date.parse(a.session.updatedAt)
    return (aNeedsInput ? -difference : difference) || a.session.id.localeCompare(b.session.id)
  })
}

export function groupBoardByProject(tasks: KanbanTask[], folders: SessionFolder[]) {
  const groups = new Map(folders.map(folder => [folder.id, [] as KanbanTask[]]))
  const unassigned: KanbanTask[] = []
  for (const task of tasks) {
    const group = task.session.folderId ? groups.get(task.session.folderId) : undefined
    if (group) group.push(task)
    else unassigned.push(task)
  }
  function project(folderId: string | null, name: string, tasks: KanbanTask[]) {
    const counts: Record<KanbanColumnId, number> = { in_progress: 0, needs_input: 0, in_review: 0, done: 0 }
    for (const task of tasks) if (task.column !== "archived") counts[task.column]++
    return { folderId, name, counts, tasks: sortProjectTasks(tasks) }
  }
  const projects = folders.map(folder => project(folder.id, folder.name, groups.get(folder.id)!))
  if (unassigned.length) projects.push(project(null, "No project", unassigned))
  return projects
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
    case "all":
      return "All projects"
    case "project":
      return folders.find(folder => folder.id === scope.folderId)?.name ?? "Project"
    case "unassigned":
      return "No project"
  }
}
