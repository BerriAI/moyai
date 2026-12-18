import React from "react"
import { DropdownMenu } from "radix-ui"
import {
  Activity,
  Archive,
  Bot,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleX,
  Ellipsis,
  Folder,
  FolderInput,
  GitBranch,
  Inbox,
  Layers,
  ListFilter,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Plus,
  Slack,
  Trash2,
  X,
} from "lucide-react"
import type { HarnessEntry, Session, SessionFolder } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type ModelItem, type SessionDefaults } from "../v2-api"
import { draftSessionOptions, selectDraftDefaults, selectDraftHarness } from "../modelSelection"
import { HarnessLogo } from "./HarnessLogo"
import { EmptyState, ErrorNotice, Field, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import { SlackSyncAction, type OrganizationAction } from "./SessionHistory"
import { sessionStatus } from "./SessionStatus"
import { SlackSessions } from "./SlackThread"
import {
  boardTasks,
  filterBoardTasks,
  formatRelativeTime,
  groupBoardColumns,
  resolveBoardScope,
  scopeHeading,
  summarizeBoard,
  type BoardScope,
  type BoardSummary,
  type KanbanColumnId,
  type KanbanTask,
} from "./kanbanState"
import "./kanban.css"

const DRAG_MIME = "text/x-moyai-session-id"

function harnessDisplayName(harnessId: string, harnesses: HarnessEntry[]): string {
  const entry = harnesses.find(h => h.id === harnessId)
  if (entry) return entry.name
  return harnessId.split("-").map(part => part ? part[0].toUpperCase() + part.slice(1) : "").join(" ")
}

function shortTaskKey(sessionId: string): string {
  const cleaned = sessionId.replace(/^sess[-_]?/i, "").replace(/[^a-zA-Z0-9]/g, "")
  return `MOY-${(cleaned.slice(0, 4) || sessionId.slice(0, 4)).toUpperCase()}`
}

function ColumnIcon({ id }: { id: KanbanColumnId }) {
  switch (id) {
    case "in_progress":
      return <CircleDot size={14} className="kanban-col-icon" data-tone="active" aria-hidden />
    case "needs_approval":
      return <CircleAlert size={14} className="kanban-col-icon" data-tone="warning" aria-hidden />
    case "ready":
      return <CircleCheck size={14} className="kanban-col-icon" data-tone="ready" aria-hidden />
    case "failed":
      return <CircleX size={14} className="kanban-col-icon" data-tone="danger" aria-hidden />
    case "archived":
      return <Archive size={14} className="kanban-col-icon" data-tone="muted" aria-hidden />
  }
}

export function BoardSidebarContent({
  folders,
  summary,
  scope,
  onSelectScope,
  onAction,
  onMoveToFolder,
}: {
  folders: SessionFolder[]
  summary: BoardSummary
  scope: BoardScope
  onSelectScope: (scope: BoardScope) => void
  onAction: (action: OrganizationAction) => void
  onMoveToFolder: (sessionId: string, folderId: string | null) => Promise<void>
}) {
  const [dropTarget, setDropTarget] = React.useState<string | null>(null)

  function handleDragOver(targetKey: string, event: React.DragEvent) {
    if (!event.dataTransfer.types.includes(DRAG_MIME) && !event.dataTransfer.types.includes("text/plain")) return
    event.preventDefault()
    event.dataTransfer.dropEffect = "move"
    if (dropTarget !== targetKey) setDropTarget(targetKey)
  }

  function handleDrop(folderId: string | null, event: React.DragEvent) {
    event.preventDefault()
    setDropTarget(null)
    const sessionId = event.dataTransfer.getData(DRAG_MIME) || event.dataTransfer.getData("text/plain")
    if (sessionId) void onMoveToFolder(sessionId, folderId)
  }

  const views = [
    { id: "all" as const, label: "All tasks", count: summary.counts.all, Icon: Layers },
    { id: "active" as const, label: "Active", count: summary.counts.active, Icon: Activity },
    { id: "attention" as const, label: "Needs attention", count: summary.counts.attention, Icon: CircleAlert },
  ]

  return <>
    <div className="board-nav-section" role="group" aria-label="Views">
      <div className="board-nav-label"><span>Views</span></div>
      {views.map(({ id, label, count, Icon }) => (
        <div className="board-nav-item" key={id}>
          <button
            className="sidebar-link"
            aria-current={scope.kind === "view" && scope.view === id ? "page" : undefined}
            onClick={() => onSelectScope({ kind: "view", view: id })}
          >
            <Icon size={15} aria-hidden />
            <span>{label}</span>
            <small>{count}</small>
          </button>
        </div>
      ))}
    </div>

    <div className="board-nav-section board-nav-projects" role="group" aria-label="Projects">
      <div className="board-nav-label">
        <span>Projects</span>
        <button className="board-nav-add" aria-label="New project" title="New project" onClick={() => onAction({ kind: "New folder" })}>
          <Plus size={14} aria-hidden />
        </button>
      </div>
      {folders.length === 0 ? (
        <div className="board-projects-empty">
          <span>Organize tasks into projects to track them together.</span>
          <Button variant="secondary" size="sm" onClick={() => onAction({ kind: "New folder" })}>
            <Plus size={14} />Create project
          </Button>
        </div>
      ) : (
        <>
          {folders.map(folder => {
            const selected = scope.kind === "project" && scope.folderId === folder.id
            const count = summary.counts.byFolder[folder.id] ?? 0
            return (
              <div
                className="board-nav-item has-menu"
                key={folder.id}
                data-drop-target={dropTarget === folder.id || undefined}
                onDragOver={event => handleDragOver(folder.id, event)}
                onDragLeave={() => setDropTarget(current => current === folder.id ? null : current)}
                onDrop={event => handleDrop(folder.id, event)}
              >
                <button
                  className="sidebar-link"
                  aria-current={selected ? "page" : undefined}
                  onClick={() => onSelectScope({ kind: "project", folderId: folder.id })}
                  title={folder.name}
                >
                  <Folder size={15} aria-hidden />
                  <span>{folder.name}</span>
                  <small>{count}</small>
                </button>
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger className="session-actions board-project-menu" aria-label={`Actions for project ${folder.name}`}>
                    <Ellipsis size={15} />
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content className="menu" align="end" sideOffset={4} collisionPadding={8}>
                      <DropdownMenu.Item onSelect={() => onAction({ kind: "Rename folder", folder })}>
                        <Pencil size={15} />Rename project
                      </DropdownMenu.Item>
                      <DropdownMenu.Item data-danger onSelect={() => onAction({ kind: "Delete folder", folder })}>
                        <Trash2 size={15} />Delete project
                      </DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              </div>
            )
          })}
          <div
            className="board-nav-item"
            data-drop-target={dropTarget === "__unassigned__" || undefined}
            onDragOver={event => handleDragOver("__unassigned__", event)}
            onDragLeave={() => setDropTarget(current => current === "__unassigned__" ? null : current)}
            onDrop={event => handleDrop(null, event)}
          >
            <button
              className="sidebar-link"
              aria-current={scope.kind === "unassigned" ? "page" : undefined}
              onClick={() => onSelectScope({ kind: "unassigned" })}
            >
              <Inbox size={15} aria-hidden />
              <span>No project</span>
              <small>{summary.counts.unassigned}</small>
            </button>
          </div>
        </>
      )}
    </div>
  </>
}

function KanbanCard({
  task,
  harnesses,
  showProjectTag,
  onOpen,
  onSelectProject,
  onAction,
  onDelete,
}: {
  task: KanbanTask
  harnesses: HarnessEntry[]
  showProjectTag: boolean
  onOpen: (id: string) => void
  onSelectProject: (folderId: string) => void
  onAction: (action: OrganizationAction) => void
  onDelete: (session: Session) => void
}) {
  const [dragging, setDragging] = React.useState(false)
  const { session, title, isSlack, sent, folderName } = task
  const isChild = Boolean(session.parentSessionId)
  const isBotTask = Boolean(session.botId && !session.isBotChat)
  const SourceIcon = isChild ? GitBranch : isSlack ? Slack : isBotTask ? Bot : null
  const agentName = harnessDisplayName(session.harnessId, harnesses)
  const statusLabel = sessionStatus[session.status]

  return (
    <article
      className="kanban-card"
      draggable
      data-dragging={dragging || undefined}
      onDragStart={event => {
        setDragging(true)
        event.dataTransfer.setData(DRAG_MIME, session.id)
        event.dataTransfer.setData("text/plain", session.id)
        event.dataTransfer.effectAllowed = "move"
      }}
      onDragEnd={() => setDragging(false)}
    >
      <div className="kanban-card-meta">
        <span className="kanban-card-key">
          {SourceIcon && <SourceIcon size={11} aria-hidden />}
          <span>{shortTaskKey(session.id)}</span>
        </span>
        <div className="kanban-card-meta-right">
          {task.column === "in_progress" && (
            <span className="kanban-status-tag" data-tone="active">
              <LoaderCircle size={11} className="spinning" aria-hidden />
              {session.status === "running" ? "Working" : statusLabel}
            </span>
          )}
          {task.column === "needs_approval" && (
            <span className="kanban-status-tag" data-tone="warning">
              Approval
            </span>
          )}
          {task.column === "failed" && (
            <span className="kanban-status-tag" data-tone="danger">
              Failed
            </span>
          )}
          {session.status === "paused" && (
            <span className="kanban-status-tag" data-tone="muted">Paused</span>
          )}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger className="kanban-card-menu" aria-label={`Actions for ${title}`}>
              <Ellipsis size={14} />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="menu" align="end" sideOffset={4} collisionPadding={8}>
                <DropdownMenu.Item onSelect={() => onOpen(session.id)}>
                  <MessageSquare size={15} />Open task
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => onAction({ kind: "Rename session", session })}>
                  <Pencil size={15} />Rename task
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => onAction({ kind: "Move to folder", session })}>
                  <FolderInput size={15} />Move to project
                </DropdownMenu.Item>
                <SlackSyncAction session={session} isSlack={isSlack} onAction={onAction} />
                <DropdownMenu.Item data-danger onSelect={() => onDelete(session)}>
                  <Trash2 size={15} />Delete task
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      </div>

      <button className="kanban-card-title" onClick={() => onOpen(session.id)} title={title}>
        {title}
      </button>

      <div className="kanban-card-footer">
        <div className="kanban-card-footer-left">
          <span className="kanban-card-agent" title={agentName}>
            <HarnessLogo harnessId={session.harnessId} size={13} />
            <span>{agentName}</span>
          </span>
          {showProjectTag && folderName && session.folderId && (
            <button
              className="kanban-project-link"
              onClick={() => onSelectProject(session.folderId!)}
              title={`Project: ${folderName}`}
            >
              <span>·</span>
              <span>{folderName}</span>
            </button>
          )}
        </div>
        <time className="kanban-card-time" dateTime={sent.toISOString()} title={`${task.day}, ${task.clock}`}>
          {formatRelativeTime(sent)}
        </time>
      </div>
    </article>
  )
}

function NewTaskDialog({
  open,
  onOpenChange,
  folders,
  defaultFolderId,
  harnesses,
  models,
  defaults,
  modelsLoading,
  modelError,
  signedIn,
  onFolderCreated,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  folders: SessionFolder[]
  defaultFolderId: string | null
  harnesses: HarnessEntry[]
  models: ModelItem[]
  defaults?: SessionDefaults
  modelsLoading: boolean
  modelError: string
  signedIn: boolean
  onFolderCreated: (folder: SessionFolder) => void
  onCreated: (session: Session, folderCreated: boolean) => Promise<void>
}) {
  const [prompt, setPrompt] = React.useState("")
  const [folderChoice, setFolderChoice] = React.useState<string>(defaultFolderId ?? "")
  const [newFolderName, setNewFolderName] = React.useState("")
  const [pendingFolder, setPendingFolder] = React.useState<SessionFolder | null>(null)
  const [draftChoice, setDraftChoice] = React.useState<Partial<SessionDefaults>>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const wasOpenRef = React.useRef(false)
  const createdFolderIdRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    const justOpened = open && !wasOpenRef.current
    wasOpenRef.current = open
    if (!justOpened) return
    setPrompt("")
    setFolderChoice(defaultFolderId ?? "")
    setNewFolderName("")
    setPendingFolder(null)
    setDraftChoice(undefined)
    setError("")
    setBusy(false)
    createdFolderIdRef.current = null
  }, [open, defaultFolderId])

  const effectiveDefaults: SessionDefaults = defaults ?? {
    harnessId: harnesses[0]?.id ?? "claude-code",
    modelId: "",
  }
  const { harnessId, modelId: selectedModel } = selectDraftDefaults(models, effectiveDefaults, draftChoice)

  function selectHarness(next: string) {
    setDraftChoice(previous => selectDraftHarness(models, next, previous))
  }

  function selectModel(next: string) {
    setDraftChoice(current => ({ ...current, modelId: next }))
  }

  const folderOptions = React.useMemo(() => {
    if (!pendingFolder || folders.some(folder => folder.id === pendingFolder.id)) return folders
    return [...folders, pendingFolder]
  }, [folders, pendingFolder])

  const catalogLoading = modelsLoading || (harnesses.length === 0 && !modelError)
  const needsNewFolder = folderChoice === "__new__"
  const disabled = busy || catalogLoading || !prompt.trim() || (needsNewFolder && !newFolderName.trim())

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (disabled) return
    setBusy(true)
    setError("")
    try {
      const options = draftSessionOptions(models, selectedModel, draftChoice, defaults, signedIn, modelError)
      let folderId: string | null = folderChoice && folderChoice !== "__new__" ? folderChoice : null
      let folderCreated = Boolean(createdFolderIdRef.current && folderId === createdFolderIdRef.current)
      if (needsNewFolder) {
        const saved = await api.saveFolder(newFolderName.trim())
        folderId = saved.folder.id
        folderCreated = true
        createdFolderIdRef.current = saved.folder.id
        setPendingFolder(saved.folder)
        setFolderChoice(saved.folder.id)
        setNewFolderName("")
        onFolderCreated(saved.folder)
      }
      const created = await api.createSession({
        prompt: prompt.trim(),
        harnessId: options.harnessId,
        modelId: options.modelId,
        folderId,
        operationKey: `op-${crypto.randomUUID()}`,
      })
      await onCreated(created.session, folderCreated)
      onOpenChange(false)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  const harnessChoices = harnesses.length > 0
    ? harnesses
    : [{ id: effectiveDefaults.harnessId, name: harnessDisplayName(effectiveDefaults.harnessId, []), description: "" }]

  return (
    <ManagementDialog
      open={open}
      onOpenChange={next => { if (!next && !busy) onOpenChange(false) }}
      title="New task"
      description="Start a background coding agent task and track it on your board."
      footer={<>
        <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button form="kanban-new-task" type="submit" disabled={disabled}>
          {busy ? "Starting…" : "Start task"}
        </Button>
      </>}
    >
      <form id="kanban-new-task" className="management-form" onSubmit={submit}>
        <Field label="Task prompt">
          <textarea
            autoFocus
            rows={4}
            placeholder="Describe what you want the agent to build, fix, or investigate…"
            value={prompt}
            disabled={busy}
            onChange={event => setPrompt(event.target.value)}
            onKeyDown={event => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !disabled) {
                event.preventDefault()
                event.currentTarget.form?.requestSubmit()
              }
            }}
          />
        </Field>

        <Field label="Project">
          <select
            className="management-input"
            value={folderChoice}
            disabled={busy}
            onChange={event => setFolderChoice(event.target.value)}
          >
            <option value="">No project</option>
            {folderOptions.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
            <option value="__new__">+ New project…</option>
          </select>
        </Field>

        {needsNewFolder && (
          <Field label="New project name">
            <input
              value={newFolderName}
              maxLength={80}
              disabled={busy}
              placeholder="e.g. API Platform"
              onChange={event => setNewFolderName(event.target.value)}
            />
          </Field>
        )}

        <div className="management-field">
          <span>Agent</span>
          <div className="kanban-harness-grid" role="group" aria-label="Agent">
            {harnessChoices.map(entry => (
              <button
                key={entry.id}
                type="button"
                className="kanban-harness-option"
                aria-pressed={harnessId === entry.id}
                disabled={busy}
                onClick={() => selectHarness(entry.id)}
              >
                <HarnessLogo harnessId={entry.id} size={16} />
                <span>{entry.name}</span>
              </button>
            ))}
          </div>
        </div>

        {models.length > 0 && (
          <Field label="Model">
            <select
              className="management-input"
              value={selectedModel}
              disabled={busy}
              onChange={event => selectModel(event.target.value)}
            >
              {!selectedModel && <option value="" disabled>Select a model…</option>}
              {models.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
            </select>
          </Field>
        )}

        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>
  )
}

export function KanbanBoard({
  sessions,
  folders,
  harnesses,
  models,
  defaults,
  modelsLoading,
  modelError,
  signedIn,
  scope,
  search,
  harnessFilter,
  sidebarCollapsed,
  onSelectScope,
  onSearchChange,
  onHarnessFilterChange,
  onClearFilters,
  onOpenSession,
  onOrganized,
  onFolderCreated,
  onAction,
  onDeleteSession,
}: {
  sessions: Session[]
  folders: SessionFolder[]
  harnesses: HarnessEntry[]
  models: ModelItem[]
  defaults?: SessionDefaults
  modelsLoading: boolean
  modelError: string
  signedIn: boolean
  scope: BoardScope
  search: string
  harnessFilter: string | null
  sidebarCollapsed: boolean
  onSelectScope: (scope: BoardScope) => void
  onSearchChange: (search: string) => void
  onHarnessFilterChange: (agent: string | null) => void
  onClearFilters: () => void
  onOpenSession: (id: string) => void
  onOrganized: () => Promise<void>
  onFolderCreated: (folder: SessionFolder) => void
  onAction: (action: OrganizationAction) => void
  onDeleteSession: (session: Session) => void
}) {
  const slack = React.useContext(SlackSessions)
  const [filtersOpen, setFiltersOpen] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const [startedTask, setStartedTask] = React.useState<Session | null>(null)

  const resolvedScope = React.useMemo(() => resolveBoardScope(scope, folders), [scope, folders])
  const allTasks = React.useMemo(() => boardTasks(sessions, folders, slack), [sessions, folders, slack])
  const summary = React.useMemo(() => summarizeBoard(allTasks, folders), [allTasks, folders])
  const visibleTasks = React.useMemo(
    () => filterBoardTasks(allTasks, resolvedScope, search, harnessFilter),
    [allTasks, resolvedScope, search, harnessFilter],
  )
  const columns = React.useMemo(() => groupBoardColumns(visibleTasks), [visibleTasks])

  const title = scopeHeading(resolvedScope, folders)
  const activeFolderId = resolvedScope.kind === "project" ? resolvedScope.folderId : null
  const filterHarnessIds = React.useMemo(() => {
    const ids = new Set<string>(harnesses.map(h => h.id))
    for (const id of summary.presentHarnessIds) ids.add(id)
    return Array.from(ids)
  }, [harnesses, summary.presentHarnessIds])

  const hasFilters = Boolean(search.trim() || harnessFilter)
  const showToolbar = filtersOpen || hasFilters

  function scopeSelectValue(current: BoardScope): string {
    if (current.kind === "view") return `view:${current.view}`
    if (current.kind === "project") return `project:${current.folderId}`
    return "unassigned"
  }

  function handleScopeSelect(value: string) {
    if (value === "unassigned") return onSelectScope({ kind: "unassigned" })
    if (value.startsWith("project:")) return onSelectScope({ kind: "project", folderId: value.slice("project:".length) })
    const view = value.slice("view:".length)
    if (view === "all" || view === "active" || view === "attention") {
      onSelectScope({ kind: "view", view })
    }
  }

  return (
    <section className="kanban-panel" aria-label="Task board">
      <header className="kanban-header">
        <div className="kanban-heading">
          {resolvedScope.kind === "project" ? <Folder size={15} aria-hidden /> : <Layers size={15} aria-hidden />}
          <h1>{title}</h1>
          <select
            aria-label="Filter by view or project"
            className={`kanban-scope-select ${sidebarCollapsed ? "visible" : ""}`}
            value={scopeSelectValue(resolvedScope)}
            onChange={event => handleScopeSelect(event.target.value)}
          >
            <optgroup label="Views">
              <option value="view:all">All tasks ({summary.counts.all})</option>
              <option value="view:active">Active ({summary.counts.active})</option>
              <option value="view:attention">Needs attention ({summary.counts.attention})</option>
            </optgroup>
            {folders.length > 0 && (
              <optgroup label="Projects">
                {folders.map(folder => (
                  <option key={folder.id} value={`project:${folder.id}`}>
                    {folder.name} ({summary.counts.byFolder[folder.id] ?? 0})
                  </option>
                ))}
                <option value="unassigned">No project ({summary.counts.unassigned})</option>
              </optgroup>
            )}
          </select>
          <button
            type="button"
            className="kanban-filter-toggle"
            aria-label="Toggle filters"
            aria-pressed={showToolbar}
            data-active={hasFilters || undefined}
            title="Filter tasks"
            onClick={() => setFiltersOpen(open => !open)}
          >
            <ListFilter size={14} aria-hidden />
          </button>
        </div>

        <div className="kanban-header-actions">
          {summary.workingCount > 0 && (
            <button
              className="kanban-working-pill"
              onClick={() => onSelectScope({ kind: "view", view: "active" })}
              title="Show active tasks"
            >
              <span className="kanban-working-logos" aria-hidden>
                {summary.workingHarnessIds.slice(0, 3).map(id => <HarnessLogo key={id} harnessId={id} size={12} />)}
              </span>
              <span>{summary.workingCount} {summary.workingCount === 1 ? "agent" : "agents"} working</span>
            </button>
          )}
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus size={14} />New task
          </Button>
        </div>
      </header>

      {showToolbar && (
        <div className="kanban-toolbar">
          <SearchField value={search} onChange={onSearchChange} placeholder="Search tasks" />

          {filterHarnessIds.length > 1 && (
            <div className="kanban-harness-filters" role="group" aria-label="Filter by agent">
              <button type="button" aria-pressed={harnessFilter === null} onClick={() => onHarnessFilterChange(null)}>
                All agents
              </button>
              {filterHarnessIds.map(id => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={harnessFilter === id}
                  onClick={() => onHarnessFilterChange(harnessFilter === id ? null : id)}
                >
                  <HarnessLogo harnessId={id} size={12} />
                  <span>{harnessDisplayName(id, harnesses)}</span>
                </button>
              ))}
            </div>
          )}

          {hasFilters && (
            <button
              type="button"
              className="kanban-clear-filters"
              onClick={onClearFilters}
            >
              <X size={13} aria-hidden />Clear
            </button>
          )}
        </div>
      )}

      {startedTask && (
        <div className="kanban-banner" role="status">
          <span>Started “{startedTask.title}”.</span>
          <div className="kanban-banner-actions">
            <Button size="sm" variant="secondary" onClick={() => onOpenSession(startedTask.id)}>Open task</Button>
            <Button size="sm" variant="ghost" onClick={() => setStartedTask(null)}>Dismiss</Button>
          </div>
        </div>
      )}

      {visibleTasks.length === 0 ? (
        <div className="kanban-board-scroll">
          {hasFilters ? (
            <EmptyState
              icon={Layers}
              title="No matching tasks"
              description="Try a different search term or clear your agent filter."
            >
              <Button variant="secondary" onClick={onClearFilters}>
                Clear filters
              </Button>
            </EmptyState>
          ) : (
            <EmptyState
              icon={resolvedScope.kind === "project" ? Folder : Layers}
              title={resolvedScope.kind === "project" ? `No tasks in ${title} yet` : "No tasks yet"}
              description={resolvedScope.kind === "project"
                ? "Start a new task in this project, or drag an existing task card onto it."
                : "Start your first background coding task to see it move across the board."}
            >
              <Button onClick={() => setCreating(true)}>
                <Plus size={15} />New task
              </Button>
            </EmptyState>
          )}
        </div>
      ) : (
        <div className="kanban-board-scroll">
          <div className="kanban-columns">
            {columns.map(column => (
              <section className="kanban-column" key={column.id} aria-label={column.label}>
                <header className="kanban-column-header">
                  <div className="kanban-column-title">
                    <ColumnIcon id={column.id} />
                    <h2>{column.label}</h2>
                    <span className="kanban-column-count">{column.tasks.length}</span>
                  </div>
                  {column.id === "in_progress" && (
                    <button
                      className="kanban-column-add"
                      aria-label="New task"
                      title="New task"
                      onClick={() => setCreating(true)}
                    >
                      <Plus size={14} />
                    </button>
                  )}
                </header>
                <div className="kanban-column-body">
                  {column.tasks.length === 0 ? (
                    <div className="kanban-column-empty">No tasks</div>
                  ) : (
                    column.tasks.map(task => (
                      <KanbanCard
                        key={task.session.id}
                        task={task}
                        harnesses={harnesses}
                        showProjectTag={resolvedScope.kind !== "project"}
                        onOpen={onOpenSession}
                        onSelectProject={folderId => onSelectScope({ kind: "project", folderId })}
                        onAction={onAction}
                        onDelete={onDeleteSession}
                      />
                    ))
                  )}
                </div>
              </section>
            ))}
          </div>
        </div>
      )}

      <NewTaskDialog
        open={creating}
        onOpenChange={setCreating}
        folders={folders}
        defaultFolderId={activeFolderId}
        harnesses={harnesses}
        models={models}
        defaults={defaults}
        modelsLoading={modelsLoading}
        modelError={modelError}
        signedIn={signedIn}
        onFolderCreated={onFolderCreated}
        onCreated={async (session, folderCreated) => {
          setStartedTask(session)
          if (folderCreated && session.folderId) {
            onSelectScope({ kind: "project", folderId: session.folderId })
          }
          await onOrganized()
        }}
      />
    </section>
  )
}
