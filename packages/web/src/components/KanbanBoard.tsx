import React from "react"
import { DropdownMenu } from "radix-ui"
import {
  Activity,
  Bot,
  CircleAlert,
  Ellipsis,
  Folder,
  FolderInput,
  GitBranch,
  Inbox,
  Layers,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Plus,
  Slack,
  Trash2,
  TriangleAlert,
} from "lucide-react"
import type { HarnessEntry, Session, SessionFolder } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type ModelItem, type SessionDefaults } from "../v2-api"
import { modelForHarness } from "../modelSelection"
import { HarnessLogo } from "./HarnessLogo"
import { EmptyState, ErrorNotice, Field, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import type { OrganizationAction } from "./SessionHistory"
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
  type KanbanTask,
} from "./kanbanState"
import "./kanban.css"

const DRAG_MIME = "text/x-moyai-session-id"

function harnessDisplayName(harnessId: string, harnesses: HarnessEntry[]): string {
  const entry = harnesses.find(h => h.id === harnessId)
  if (entry) return entry.name
  return harnessId.split("-").map(part => part ? part[0].toUpperCase() + part.slice(1) : "").join(" ")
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
        <button className="board-nav-add" onClick={() => onAction({ kind: "New folder" })}>
          <Plus size={13} aria-hidden />New
        </button>
      </div>
      {folders.length === 0 ? (
        <div className="board-projects-empty">
          <span>Group related tasks into projects to track them together.</span>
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
                className="board-nav-item"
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
                  <DropdownMenu.Trigger className="session-actions" aria-label={`Actions for project ${folder.name}`}>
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
          {summary.counts.unassigned > 0 && (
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
          )}
        </>
      )}
    </div>
  </>
}

function KanbanCard({
  task,
  harnesses,
  showProjectChip,
  onOpen,
  onSelectProject,
  onAction,
  onDelete,
}: {
  task: KanbanTask
  harnesses: HarnessEntry[]
  showProjectChip: boolean
  onOpen: (id: string) => void
  onSelectProject: (folderId: string) => void
  onAction: (action: OrganizationAction) => void
  onDelete: (session: Session) => void
}) {
  const [dragging, setDragging] = React.useState(false)
  const { session, title, preview, isSlack, sent, folderName } = task
  const isChild = Boolean(session.parentSessionId)
  const isBotTask = Boolean(session.botId && !session.isBotChat)
  const SourceIcon = isChild ? GitBranch : isSlack ? Slack : isBotTask ? Bot : MessageSquare
  const sourceLabel = isChild ? "Child" : isSlack ? "Slack" : isBotTask ? "Bot" : "Moyai"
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
        <span className="kanban-card-source">
          <SourceIcon size={12} aria-hidden />
          {sourceLabel}
        </span>
        {task.column === "in_progress" && (
          <span className="kanban-pill" data-tone="active">
            <LoaderCircle size={11} className="spinning" aria-hidden />
            {session.status === "running" ? "Working" : statusLabel}
          </span>
        )}
        {task.column === "needs_approval" && (
          <span className="kanban-pill" data-tone="warning">
            <CircleAlert size={11} aria-hidden />
            Needs approval
          </span>
        )}
        {task.column === "failed" && (
          <span className="kanban-pill" data-tone="danger">
            <TriangleAlert size={11} aria-hidden />
            Failed
          </span>
        )}
        {session.status === "paused" && (
          <span className="kanban-pill" data-tone="muted">Paused</span>
        )}
        <time dateTime={sent.toISOString()} title={`${task.day}, ${task.clock}`}>
          {formatRelativeTime(sent)}
        </time>
      </div>

      <button className="kanban-card-title" onClick={() => onOpen(session.id)} title={title}>
        {title}
      </button>

      {preview && <p className="kanban-card-preview" title={preview}>{preview}</p>}

      <div className="kanban-card-footer">
        <span className="kanban-card-agent" title={agentName}>
          <HarnessLogo harnessId={session.harnessId} size={13} />
          <span>{agentName}</span>
        </span>
        <div className="kanban-card-right">
          {showProjectChip && folderName && session.folderId && (
            <button
              className="kanban-project-chip"
              onClick={() => onSelectProject(session.folderId!)}
              title={`Project: ${folderName}`}
            >
              <Folder size={11} aria-hidden />
              <span>{folderName}</span>
            </button>
          )}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger className="kanban-card-menu" aria-label={`Actions for ${title}`}>
              <Ellipsis size={15} />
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
                <DropdownMenu.Item data-danger onSelect={() => onDelete(session)}>
                  <Trash2 size={15} />Delete task
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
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
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  folders: SessionFolder[]
  defaultFolderId: string | null
  harnesses: HarnessEntry[]
  models: ModelItem[]
  defaults?: SessionDefaults
  onCreated: (session: Session, folderCreated: boolean) => Promise<void>
}) {
  const initialHarness = defaults?.harnessId || harnesses[0]?.id || "claude-code"
  const [prompt, setPrompt] = React.useState("")
  const [folderChoice, setFolderChoice] = React.useState<string>(defaultFolderId ?? "")
  const [newFolderName, setNewFolderName] = React.useState("")
  const [harnessId, setHarnessId] = React.useState(initialHarness)
  const [modelId, setModelId] = React.useState(() => defaults?.modelId || modelForHarness(models, initialHarness) || "")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    if (!open) return
    const nextHarness = defaults?.harnessId || harnesses[0]?.id || "claude-code"
    setPrompt("")
    setFolderChoice(defaultFolderId ?? "")
    setNewFolderName("")
    setHarnessId(nextHarness)
    setModelId(defaults?.modelId || modelForHarness(models, nextHarness) || "")
    setError("")
    setBusy(false)
  }, [open, defaultFolderId, defaults, harnesses, models])

  function selectHarness(next: string) {
    setHarnessId(next)
    const recommended = modelForHarness(models, next)
    if (recommended) setModelId(recommended)
  }

  const needsNewFolder = folderChoice === "__new__"
  const disabled = busy || !prompt.trim() || (needsNewFolder && !newFolderName.trim())

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (disabled) return
    setBusy(true)
    setError("")
    try {
      let folderId: string | null = folderChoice && folderChoice !== "__new__" ? folderChoice : null
      let folderCreated = false
      if (needsNewFolder) {
        const saved = await api.saveFolder(newFolderName.trim())
        folderId = saved.folder.id
        folderCreated = true
      }
      const created = await api.createSession({
        prompt: prompt.trim(),
        harnessId,
        modelId: modelId || undefined,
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
    : [{ id: initialHarness, name: harnessDisplayName(initialHarness, []), description: "" }]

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
            {folders.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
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
              value={modelId}
              disabled={busy}
              onChange={event => setModelId(event.target.value)}
            >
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
  scope,
  sidebarCollapsed,
  onSelectScope,
  onOpenSession,
  onOrganized,
  onAction,
  onDeleteSession,
}: {
  sessions: Session[]
  folders: SessionFolder[]
  harnesses: HarnessEntry[]
  models: ModelItem[]
  defaults?: SessionDefaults
  scope: BoardScope
  sidebarCollapsed: boolean
  onSelectScope: (scope: BoardScope) => void
  onOpenSession: (id: string) => void
  onOrganized: () => Promise<void>
  onAction: (action: OrganizationAction) => void
  onDeleteSession: (session: Session) => void
}) {
  const slack = React.useContext(SlackSessions)
  const [search, setSearch] = React.useState("")
  const [harnessFilter, setHarnessFilter] = React.useState<string | null>(null)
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
          {resolvedScope.kind === "project" ? <Folder size={18} aria-hidden /> : <Layers size={18} aria-hidden />}
          <h1>{title}</h1>
          <span className="kanban-count-badge" aria-label={`${visibleTasks.length} tasks`}>{visibleTasks.length}</span>
        </div>

        <div className="kanban-header-actions">
          {summary.workingCount > 0 && (
            <button
              className="kanban-working-pill"
              onClick={() => onSelectScope({ kind: "view", view: "active" })}
              title="Show active tasks"
            >
              <span className="kanban-working-logos" aria-hidden>
                {summary.workingHarnessIds.slice(0, 3).map(id => <HarnessLogo key={id} harnessId={id} size={13} />)}
              </span>
              <span>{summary.workingCount} {summary.workingCount === 1 ? "agent" : "agents"} working</span>
            </button>
          )}
          <Button onClick={() => setCreating(true)}>
            <Plus size={15} />New task
          </Button>
        </div>
      </header>

      <div className="kanban-toolbar">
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
              {summary.counts.unassigned > 0 && (
                <option value="unassigned">No project ({summary.counts.unassigned})</option>
              )}
            </optgroup>
          )}
        </select>

        <SearchField value={search} onChange={setSearch} placeholder="Search tasks" />

        {filterHarnessIds.length > 1 && (
          <div className="kanban-harness-filters" role="group" aria-label="Filter by agent">
            <button type="button" aria-pressed={harnessFilter === null} onClick={() => setHarnessFilter(null)}>
              All agents
            </button>
            {filterHarnessIds.map(id => (
              <button
                key={id}
                type="button"
                aria-pressed={harnessFilter === id}
                onClick={() => setHarnessFilter(current => current === id ? null : id)}
              >
                <HarnessLogo harnessId={id} size={13} />
                <span>{harnessDisplayName(id, harnesses)}</span>
              </button>
            ))}
          </div>
        )}
      </div>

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
              <Button variant="secondary" onClick={() => { setSearch(""); setHarnessFilter(null) }}>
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
                    <span className="kanban-status-dot" data-tone={column.tone} aria-hidden />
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
                      <Plus size={15} />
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
                        showProjectChip={resolvedScope.kind !== "project"}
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
