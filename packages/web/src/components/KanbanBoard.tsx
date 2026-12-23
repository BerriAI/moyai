import React from "react"
import { DropdownMenu } from "radix-ui"
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Clock3,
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
  Star,
  Trash2,
  X,
} from "lucide-react"
import type { BoardColumn, HarnessEntry, ManualBoardStage, ReasoningEffort, Session, SessionFolder } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, startBacklogTask, type ModelItem, type SessionDefaults } from "../v2-api"
import { draftSessionOptions, selectDraftDefaults, selectDraftHarness, type draftPreferenceCatalogStatus } from "../modelSelection"
import { HarnessLogo } from "./HarnessLogo"
import { EffortSelect } from "./EffortSelect"
import { EmptyState, ErrorNotice, Field, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import { SlackSyncAction, type OrganizationAction } from "./SessionHistory"
import { SlackSessions } from "./SlackThread"
import {
  boardColumnSpecs,
  boardTasks,
  canMoveToStage,
  defaultFolderForNewTask,
  filterBoardTasks,
  formatRelativeTime,
  groupBoardColumns,
  groupBoardByProject,
  isStaleNeedsInput,
  isWorkingStatus,
  resolveBoardScope,
  scopeHeading,
  summarizeBoard,
  type BoardLayout,
  type BoardScope,
  type BoardSummary,
  type KanbanColumnSpec,
  type KanbanTask,
} from "./kanbanState"
import "./kanban.css"

const DRAG_MIME = "text/x-moyai-session-id"
const manualStages: ReadonlySet<string> = new Set<ManualBoardStage>(["backlog", "in_review", "done"])

function harnessDisplayName(harnessId: string, harnesses: HarnessEntry[]): string {
  const entry = harnesses.find(h => h.id === harnessId)
  if (entry) return entry.name
  return harnessId.split("-").map(part => part ? part[0].toUpperCase() + part.slice(1) : "").join(" ")
}

function shortTaskKey(sessionId: string): string {
  const cleaned = sessionId.replace(/^sess[-_]?/i, "").replace(/[^a-zA-Z0-9]/g, "")
  return `MOY-${(cleaned.slice(0, 4) || sessionId.slice(0, 4)).toUpperCase()}`
}

function ColumnIcon({ id }: { id: KanbanTask["column"] }) {
  switch (id) {
    case "backlog":
      return <Inbox size={14} className="kanban-col-icon" data-tone="muted" aria-hidden />
    case "in_progress":
      return <CircleDot size={14} className="kanban-col-icon" data-tone="active" aria-hidden />
    case "needs_input":
      return <CircleAlert size={14} className="kanban-col-icon" data-tone="warning" aria-hidden />
    case "in_review":
      return <CircleDot size={14} className="kanban-col-icon" data-tone="ready" aria-hidden />
    case "done":
      return <CircleCheck size={14} className="kanban-col-icon" data-tone="done" aria-hidden />
    case "archived":
      return <Archive size={14} className="kanban-col-icon" data-tone="muted" aria-hidden />
    default:
      return <CircleDashed size={14} className="kanban-col-icon" data-tone="muted" aria-hidden />
  }
}

type ColumnAction = { kind: "add" } | { kind: "rename" | "delete"; column: BoardColumn }

function ColumnDialog({ action, onClose, onSaved }: {
  action: ColumnAction | null
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const [name, setName] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    if (!action) return
    setName(action.kind === "rename" ? action.column.name : "")
    setBusy(false)
    setError("")
  }, [action])

  const removing = action?.kind === "delete"
  const disabled = busy || (!removing && !name.trim())

  async function submit() {
    if (!action || disabled) return
    setBusy(true)
    setError("")
    try {
      if (action.kind === "delete") await api.deleteBoardColumn(action.column.id)
      else await api.saveBoardColumn(name.trim(), action.kind === "rename" ? action.column.id : undefined)
      await onSaved()
      onClose()
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <ManagementDialog
      open={action !== null}
      onOpenChange={next => { if (!next && !busy) onClose() }}
      title={removing ? "Delete column" : action?.kind === "rename" ? "Rename column" : "New column"}
      description={removing
        ? `Sessions in “${action.column.name}” return to the stage their state implies.`
        : "Columns you add appear on your board in every project."}
      footer={<>
        <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button form="kanban-column-form" type="submit" variant={removing ? "destructive" : "default"} disabled={disabled}>
          {busy ? "Saving…" : removing ? "Delete column" : action?.kind === "rename" ? "Rename" : "Add column"}
        </Button>
      </>}
    >
      <form id="kanban-column-form" className="management-form" onSubmit={event => { event.preventDefault(); void submit() }}>
        {!removing && <Field label="Column name">
          <input autoFocus value={name} maxLength={80} disabled={busy} placeholder="e.g. Waiting on customer"
            onChange={event => setName(event.target.value)} />
        </Field>}
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>
  )
}

export function BoardSidebarContent({
  folders,
  summary,
  scope,
  onSelectScope,
  onAction,
  onMoveToFolder,
  onOrganized,
}: {
  folders: SessionFolder[]
  summary: BoardSummary
  scope: BoardScope
  onSelectScope: (scope: BoardScope) => void
  onAction: (action: OrganizationAction) => void
  onMoveToFolder: (sessionId: string, folderId: string | null) => Promise<void>
  onOrganized: () => Promise<void>
}) {
  const [dropTarget, setDropTarget] = React.useState<string | null>(null)
  const [defaultError, setDefaultError] = React.useState("")
  const [changingDefault, setChangingDefault] = React.useState(false)

  async function changeDefault(folder: SessionFolder) {
    setDefaultError("")
    setChangingDefault(true)
    try {
      await api.setDefaultFolder(folder.id, !folder.isDefault)
      await onOrganized()
    } catch (err) {
      setDefaultError(errorMessage(err))
    } finally {
      setChangingDefault(false)
    }
  }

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

  return <div className="board-nav-section board-nav-projects" role="group" aria-label="Projects">
      <div className="board-nav-label">
        <span>Projects</span>
        <button className="board-nav-add" aria-label="New project" title="New project" onClick={() => onAction({ kind: "New project" })}>
          <Plus size={14} aria-hidden />
        </button>
      </div>
      <div className="board-nav-item">
        <button className="sidebar-link" aria-current={scope.kind === "all" ? "page" : undefined}
          onClick={() => onSelectScope({ kind: "all" })}>
          <Layers size={15} aria-hidden /><span>All projects</span><small>{summary.counts.all}</small>
        </button>
      </div>
      {defaultError && <ErrorNotice>{defaultError}</ErrorNotice>}
          {folders.map(folder => {
            const selected = scope.kind === "project" && scope.folderId === folder.id
            const count = summary.counts.byFolder[folder.id] ?? 0
            const needsInput = summary.counts.needsInputByFolder[folder.id] ?? 0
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
                  {folder.isDefault && <Star size={12} aria-label="Default project" />}
                  {needsInput > 0 && <small className="board-needs-input" aria-label={`${needsInput} need input`} title={`${needsInput} need input`}>{needsInput}</small>}
                  <small>{count}</small>
                </button>
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger className="session-actions board-project-menu" aria-label={`Actions for project ${folder.name}`}>
                    <Ellipsis size={15} />
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content className="menu" align="end" sideOffset={4} collisionPadding={8}>
                      <DropdownMenu.Item onSelect={() => onAction({ kind: "Rename project", folder })}>
                        <Pencil size={15} />Rename project
                      </DropdownMenu.Item>
                      <DropdownMenu.Item disabled={changingDefault} onSelect={() => void changeDefault(folder)}>
                        <Star size={15} />{folder.isDefault ? "Unset default" : "Set as default"}
                      </DropdownMenu.Item>
                      <DropdownMenu.Item data-danger onSelect={() => onAction({ kind: "Delete project", folder })}>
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
    </div>
}

function KanbanCard({
  task,
  columns,
  harnesses,
  showProjectTag,
  layout,
  pending,
  dragging,
  onDragTask,
  onOpen,
  onSelectProject,
  onAction,
  onDelete,
  onMoveStage,
  onStart,
}: {
  task: KanbanTask
  columns: readonly KanbanColumnSpec[]
  harnesses: HarnessEntry[]
  showProjectTag: boolean
  layout: BoardLayout
  pending: boolean
  dragging: boolean
  onDragTask: (id: string | null) => void
  onOpen: (id: string) => void
  onSelectProject: (folderId: string) => void
  onAction: (action: OrganizationAction) => void
  onDelete: (session: Session) => void
  onMoveStage: (session: Session, stage: string) => void
  onStart: (session: Session) => void
}) {
  const { session, title, isSlack, folderName } = task
  const isChild = Boolean(session.parentSessionId)
  const isBotTask = Boolean(session.botId && !session.isBotChat)
  const SourceIcon = isChild ? GitBranch : isSlack ? Slack : isBotTask ? Bot : MessageSquare
  const agentName = harnessDisplayName(session.harnessId, harnesses)
  const working = isWorkingStatus(session.status)
  const statusLabel = working ? "Working" : session.status === "waiting_approval" ? "Approval" :
    session.status === "failed" ? "Failed" : session.status === "paused" ? "Paused" :
    session.status === "archived" ? "Archived" : "Idle"
  const statusTone = working ? "active" : session.status === "waiting_approval" ? "warning" :
    session.status === "failed" ? "danger" : "muted"
  const updated = new Date(session.updatedAt)
  const list = layout === "list"
  const columnLabel = columns.find(column => column.id === task.column)?.label ?? "Archived"
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [statusOpen, setStatusOpen] = React.useState(false)
  // Done has its own item. Each status keeps its number, so the current one is listed but not selectable.
  const statusOptions = columns.filter(column =>
    (column.custom || column.id === "backlog" || column.id === "in_review") && canMoveToStage(session, column.id))

  function pickStatus(stage: string) {
    setStatusOpen(false)
    setMenuOpen(false)
    if (stage !== task.column) onMoveStage(session, stage)
  }

  return (
    <article
      className={list ? "kanban-card kanban-list-row" : "kanban-card"}
      draggable={!pending && task.column !== "archived"}
      data-dragging={dragging || undefined}
      onDragStart={event => {
        onDragTask(session.id)
        event.dataTransfer.setData(DRAG_MIME, session.id)
        event.dataTransfer.setData("text/plain", session.id)
        event.dataTransfer.effectAllowed = "move"
      }}
      onDragEnd={() => onDragTask(null)}
    >
      <div className="kanban-card-meta">
        {list ? <span aria-label={columnLabel} title={columnLabel}><ColumnIcon id={task.column} /></span>
        : <span className="kanban-card-key">
          <SourceIcon size={11} aria-hidden />
          <span>{shortTaskKey(session.id)}</span>
        </span>}
        <div className="kanban-card-meta-right">
          {isStaleNeedsInput(task) && <span className="kanban-status-tag" data-tone="warning" title="Needs input for at least 24 hours">
            <Clock3 size={11} aria-hidden />24h+
          </span>}
          {!list && <span className="kanban-status-tag" data-tone={statusTone}>
            {working && <LoaderCircle size={11} className="spinning" aria-hidden />}
            {statusLabel}
          </span>}
        </div>
      </div>

      <div className="kanban-card-content">
        <button className="kanban-card-title" onClick={() => onOpen(session.id)} title={title}>
          {title}
        </button>
        {!!session.pullRequests?.length && <div className="kanban-prs">{session.pullRequests.map(pr => {
          const repositoryPath = pr.repository.split("/").map(encodeURIComponent).join("/")
          return <a className="kanban-pr" key={`${pr.repository}#${pr.prNumber}`}
            href={`https://github.com/${repositoryPath}/pull/${pr.prNumber}`}
            title={`Pull request · ${pr.status}`} target="_blank" rel="noopener noreferrer">
            <GitBranch size={12} aria-hidden />{pr.repository}#{pr.prNumber}
          </a>
        })}</div>}
      </div>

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
        <time className="kanban-card-time" dateTime={session.updatedAt} title={updated.toLocaleString()}>
          {formatRelativeTime(updated)}
        </time>
        {task.column === "backlog" && <Button size="sm" variant="secondary" disabled={pending} onClick={() => onStart(session)}>Start</Button>}
        <div className="kanban-task-actions">
          <DropdownMenu.Root open={menuOpen} onOpenChange={open => { setMenuOpen(open); if (!open) setStatusOpen(false) }}>
            <DropdownMenu.Trigger className="kanban-card-menu" aria-label={`Actions for ${title}`}>
              <Ellipsis size={14} />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="menu" align="end" sideOffset={4} collisionPadding={8}
                onKeyDown={event => {
                  // While the status list is open, a digit picks the status with that number.
                  if (!statusOpen || pending || event.metaKey || event.ctrlKey || event.altKey || !/^\d$/.test(event.key)) return
                  const option = statusOptions[Number(event.key)]
                  if (!option) return
                  event.preventDefault()
                  pickStatus(option.id)
                }}>
                <DropdownMenu.Item onSelect={() => onOpen(session.id)}>
                  <MessageSquare size={15} />Open session
                </DropdownMenu.Item>
                {task.column !== "done" && canMoveToStage(session, "done") && (
                  <DropdownMenu.Item disabled={pending} onSelect={() => onMoveStage(session, "done")}>
                    <CircleCheck size={15} />Mark done
                  </DropdownMenu.Item>
                )}
                {statusOptions.length > 0 && (
                  <DropdownMenu.Sub open={statusOpen} onOpenChange={setStatusOpen}>
                    <DropdownMenu.SubTrigger disabled={pending}>
                      <CircleDot size={15} />Change status<ChevronRight size={14} className="kanban-menu-end" aria-hidden />
                    </DropdownMenu.SubTrigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.SubContent className="menu kanban-status-menu" sideOffset={6} collisionPadding={8}>
                        {statusOptions.map((column, index) => (
                          <DropdownMenu.Item key={column.id} disabled={pending || column.id === task.column}
                            onSelect={() => pickStatus(column.id)}>
                            <ColumnIcon id={column.id} /><span>{column.label}</span>
                            {column.id === task.column && <Check size={13} aria-label="Current status" />}
                            {index < 10 && <kbd className="kanban-menu-end">{index}</kbd>}
                          </DropdownMenu.Item>
                        ))}
                      </DropdownMenu.SubContent>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Sub>
                )}
                <DropdownMenu.Item onSelect={() => onAction({ kind: "Rename session", session })}>
                  <Pencil size={15} />Rename session
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => onAction({ kind: "Move to project", session })}>
                  <FolderInput size={15} />Move to project
                </DropdownMenu.Item>
                <SlackSyncAction session={session} isSlack={isSlack} onAction={onAction} />
                <DropdownMenu.Item data-danger onSelect={() => onDelete(session)}>
                  <Trash2 size={15} />Delete session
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
  modelsLoading,
  personalDefaultStatus,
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
  personalDefaultStatus?: ReturnType<typeof draftPreferenceCatalogStatus>
  modelError: string
  signedIn: boolean
  onFolderCreated: (folder: SessionFolder) => void
  onCreated: (session: Session, folderCreated: boolean, backlog: boolean) => Promise<void>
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
    setDraftEffort(null)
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
  const [draftEffort, setDraftEffort] = React.useState<ReasoningEffort | null>(null)
  React.useEffect(() => setDraftEffort(null), [selectedModel])

  const folderOptions = React.useMemo(() => {
    if (!pendingFolder || folders.some(folder => folder.id === pendingFolder.id)) return folders
    return [...folders, pendingFolder]
  }, [folders, pendingFolder])

  const preferenceStatus = draftChoice ? undefined : personalDefaultStatus
  const catalogLoading = modelsLoading || preferenceStatus === "loading" || (harnesses.length === 0 && !modelError)
  const needsNewFolder = folderChoice === "__new__"
  const disabled = busy || catalogLoading || !prompt.trim() || (needsNewFolder && !newFolderName.trim())

  async function submit(backlog: boolean) {
    if (disabled) return
    setBusy(true)
    setError("")
    try {
      const options = draftSessionOptions(models, selectedModel, draftChoice, defaults, signedIn, modelError, preferenceStatus)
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
        ...(draftEffort ? { reasoningEffort: draftEffort } : {}),
        folderId,
        ...(backlog && { boardStage: "backlog" }),
        operationKey: `op-${crypto.randomUUID()}`,
      })
      await onCreated(created.session, folderCreated, backlog)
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
      description="Start work now or save the task to start later."
      footer={<>
        <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button variant="secondary" type="button" disabled={disabled} onClick={() => void submit(true)}>Add to backlog</Button>
        <Button form="kanban-new-task" type="submit" disabled={disabled}>
          {busy ? "Saving…" : "Start task"}
        </Button>
      </>}
    >
      <form id="kanban-new-task" className="management-form" onSubmit={event => { event.preventDefault(); void submit(false) }}>
        <Field label="Task prompt">
          <textarea
            autoFocus
            rows={4}
            placeholder="Describe what to build, fix, or investigate…"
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
          <span>Harness</span>
          <div className="kanban-harness-grid" role="group" aria-label="Harness">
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

        {selectedModel && (
          <EffortSelect modelId={selectedModel} value={draftEffort} disabled={busy}
            onChange={effort => setDraftEffort(effort)} />
        )}

        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>
  )
}

export function KanbanBoard({
  sessions,
  folders,
  boardColumns,
  harnesses,
  models,
  defaults,
  modelsLoading,
  personalDefaultStatus,
  modelError,
  signedIn,
  scope,
  search,
  harnessFilter,
  layout,
  sidebarCollapsed,
  onSelectScope,
  onSearchChange,
  onHarnessFilterChange,
  onLayoutChange,
  onClearFilters,
  onOpenSession,
  onOrganized,
  onFolderCreated,
  onAction,
  onDeleteSession,
}: {
  sessions: Session[]
  folders: SessionFolder[]
  boardColumns: BoardColumn[]
  harnesses: HarnessEntry[]
  models: ModelItem[]
  defaults?: SessionDefaults
  modelsLoading: boolean
  personalDefaultStatus?: ReturnType<typeof draftPreferenceCatalogStatus>
  modelError: string
  signedIn: boolean
  scope: BoardScope
  search: string
  harnessFilter: string | null
  layout: BoardLayout
  sidebarCollapsed: boolean
  onSelectScope: (scope: BoardScope) => void
  onSearchChange: (search: string) => void
  onHarnessFilterChange: (agent: string | null) => void
  onLayoutChange: (layout: BoardLayout) => void
  onClearFilters: () => void
  onOpenSession: (id: string) => void
  onOrganized: () => Promise<void>
  onFolderCreated: (folder: SessionFolder) => void
  onAction: (action: OrganizationAction) => void
  onDeleteSession: (session: Session) => void
}) {
  const slack = React.useContext(SlackSessions)
  const [filtersOpen, setFiltersOpen] = React.useState(false)
  const [showArchived, setShowArchived] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const [notice, setNotice] = React.useState<{ session: Session; backlog: boolean } | null>(null)
  const [moveError, setMoveError] = React.useState("")
  const [dropStage, setDropStage] = React.useState<string | null>(null)
  const [columnAction, setColumnAction] = React.useState<ColumnAction | null>(null)
  const [draggedTaskId, setDraggedTaskId] = React.useState<string | null>(null)
  const pendingEdits = React.useRef(new Set<string>())
  const [pending, setPending] = React.useState<ReadonlySet<string>>(new Set())

  async function changeTask(session: Session, apply: () => Promise<unknown>) {
    const edits = pendingEdits.current
    if (edits.has(session.id)) return
    edits.add(session.id)
    setPending(new Set(edits))
    setMoveError("")
    try {
      await apply()
      await onOrganized()
    } catch (err) {
      setMoveError(errorMessage(err))
    } finally {
      edits.delete(session.id)
      setPending(new Set(edits))
    }
  }

  function moveStage(session: Session, stage: string) {
    void changeTask(session, () => api.editSession(session.id, { boardStage: stage }))
  }

  async function moveColumn(column: BoardColumn, move: -1 | 1) {
    setMoveError("")
    try {
      await api.moveBoardColumn(column.id, move)
      await onOrganized()
    } catch (err) {
      setMoveError(errorMessage(err))
    }
  }

  function startTask(session: Session) {
    const draft = session.backlogDraft
    if (!draft) return onOpenSession(session.id)
    void changeTask(session, async () => {
      await startBacklogTask(session.id, draft)
      setNotice({ session, backlog: false })
    })
  }

  const resolvedScope = React.useMemo(() => resolveBoardScope(scope, folders), [scope, folders])
  const allTasks = React.useMemo(() => boardTasks(sessions, folders, slack, boardColumns), [sessions, folders, slack, boardColumns])
  const columnSpecs = React.useMemo(() => boardColumnSpecs(boardColumns), [boardColumns])
  const summary = React.useMemo(() => summarizeBoard(allTasks, folders), [allTasks, folders])
  const visibleTasks = React.useMemo(
    () => filterBoardTasks(allTasks, resolvedScope, search, harnessFilter, showArchived),
    [allTasks, resolvedScope, search, harnessFilter, showArchived],
  )
  const columns = React.useMemo(() => groupBoardColumns(visibleTasks, boardColumns), [visibleTasks, boardColumns])
  const projectGroups = React.useMemo(() => groupBoardByProject(visibleTasks, folders), [visibleTasks, folders])
  const draggedTask = draggedTaskId ? visibleTasks.find(task => task.session.id === draggedTaskId) : undefined

  const title = scopeHeading(resolvedScope, folders)
  const activeFolderId = defaultFolderForNewTask(resolvedScope, folders)
  const filterHarnessIds = React.useMemo(() => {
    const ids = new Set<string>(harnesses.map(h => h.id))
    for (const id of summary.presentHarnessIds) ids.add(id)
    return Array.from(ids)
  }, [harnesses, summary.presentHarnessIds])

  const hasFilters = Boolean(search.trim() || harnessFilter || showArchived)

  function scopeSelectValue(current: BoardScope): string {
    if (current.kind === "all") return "all"
    if (current.kind === "project") return `project:${current.folderId}`
    return "unassigned"
  }

  function handleScopeSelect(value: string) {
    if (value === "unassigned") return onSelectScope({ kind: "unassigned" })
    if (value.startsWith("project:")) return onSelectScope({ kind: "project", folderId: value.slice("project:".length) })
    onSelectScope({ kind: "all" })
  }

  function clearFilters() {
    onClearFilters()
    setShowArchived(false)
  }

  function renderTask(task: KanbanTask) {
    return <KanbanCard key={task.session.id} task={task} columns={columnSpecs} harnesses={harnesses} layout={layout}
      pending={pending.has(task.session.id)} showProjectTag={layout === "board" && resolvedScope.kind === "all"}
      dragging={draggedTaskId === task.session.id} onDragTask={id => { setDraggedTaskId(id); setDropStage(null) }}
      onOpen={onOpenSession} onSelectProject={folderId => onSelectScope({ kind: "project", folderId })}
      onAction={onAction} onDelete={onDeleteSession} onMoveStage={moveStage} onStart={startTask} />
  }

  return (
    <section className="kanban-panel" aria-label="Sessions">
      <header className="kanban-header">
        <div className="kanban-heading">
          {resolvedScope.kind === "project" ? <Folder size={15} aria-hidden /> : <Layers size={15} aria-hidden />}
          <h1>{title}</h1>
          <select
            aria-label="Filter by project"
            className={`kanban-scope-select ${sidebarCollapsed ? "visible" : ""}`}
            value={scopeSelectValue(resolvedScope)}
            onChange={event => handleScopeSelect(event.target.value)}
          >
            <option value="all">All projects ({summary.counts.all})</option>
            {folders.map(folder => (
              <option key={folder.id} value={`project:${folder.id}`}>
                {folder.name} ({summary.counts.byFolder[folder.id] ?? 0})
              </option>
            ))}
            <option value="unassigned">No project ({summary.counts.unassigned})</option>
          </select>
          <button
            type="button"
            className="kanban-filter-toggle"
            aria-label="Toggle filters"
            aria-expanded={filtersOpen}
            data-active={hasFilters || undefined}
            title="Filter sessions"
            onClick={() => setFiltersOpen(open => !open)}
          >
            <ListFilter size={14} aria-hidden />
          </button>
        </div>

        <div className="kanban-header-actions">
          <div className="kanban-layout" role="group" aria-label="Board layout">
            <button type="button" aria-pressed={layout === "board"} onClick={() => onLayoutChange("board")}>Board</button>
            <button type="button" aria-pressed={layout === "list"} onClick={() => onLayoutChange("list")}>List</button>
          </div>
          {summary.workingCount > 0 && (
            <span className="kanban-working-pill">
              <span className="kanban-working-logos" aria-hidden>
                {summary.workingHarnessIds.slice(0, 3).map(id => <HarnessLogo key={id} harnessId={id} size={12} />)}
              </span>
              <span>{summary.workingCount} {summary.workingCount === 1 ? "task" : "tasks"} working</span>
            </span>
          )}
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus size={14} />New task
          </Button>
        </div>
      </header>

      {filtersOpen && (
        <div className="kanban-toolbar">
          <SearchField value={search} onChange={onSearchChange} placeholder="Search sessions" />

          {filterHarnessIds.length > 0 && (
            <div className="kanban-harness-filters" role="group" aria-label="Filter by harness">
              <button type="button" aria-pressed={harnessFilter === null} onClick={() => onHarnessFilterChange(null)}>
                All harnesses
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
          <label className="kanban-archive-filter">
            <input type="checkbox" checked={showArchived} onChange={event => setShowArchived(event.target.checked)} />
            Show archived ({summary.counts.archived})
          </label>

          {hasFilters && (
            <button
              type="button"
              className="kanban-clear-filters"
              onClick={clearFilters}
            >
              <X size={13} aria-hidden />Clear
            </button>
          )}
        </div>
      )}

      {moveError && <ErrorNotice>{moveError}</ErrorNotice>}
      {notice && (
        <div className="kanban-banner" role="status">
          <span>{notice.backlog ? "Added to backlog:" : "Started"} “{notice.session.title}”.</span>
          <div className="kanban-banner-actions">
            <Button size="sm" variant="secondary" onClick={() => onOpenSession(notice.session.id)}>Open session</Button>
            <Button size="sm" variant="ghost" onClick={() => setNotice(null)}>Dismiss</Button>
          </div>
        </div>
      )}

      {visibleTasks.length === 0 ? (
        <div className="kanban-board-scroll">
          {hasFilters ? (
            <EmptyState
              icon={Layers}
              title="No matching sessions"
              description="Try a different search term or clear your harness filter."
            >
              <Button variant="secondary" onClick={clearFilters}>
                Clear filters
              </Button>
            </EmptyState>
          ) : (
            <EmptyState
              icon={resolvedScope.kind === "project" ? Folder : Layers}
              title={resolvedScope.kind === "project" ? `No sessions in ${title} yet` : "No sessions yet"}
              description={resolvedScope.kind === "project"
                ? "Start a new task in this project, or drag an existing session card onto it."
                : "Start a task now or save it to the backlog for later."}
            >
              <Button onClick={() => setCreating(true)}>
                <Plus size={15} />New task
              </Button>
            </EmptyState>
          )}
        </div>
      ) : layout === "list" ? (
        <div className="kanban-board-scroll kanban-list">
          {projectGroups.filter(group => group.tasks.length > 0).map(group => (
            <section className="kanban-list-group" key={group.folderId ?? "unassigned"} aria-label={group.name}>
              <header><h2>{group.name}</h2>
                <div className="kanban-stage-pills">{columnSpecs.map(column => (
                  <span key={column.id} className="kanban-status-tag" data-tone={column.tone}>
                    <ColumnIcon id={column.id} />{column.label} {group.counts[column.id] ?? 0}
                  </span>
                ))}</div>
              </header>
              {group.tasks.map(renderTask)}
            </section>
          ))}
        </div>
      ) : (
        <div className="kanban-board-scroll">
          <div className="kanban-columns">
            {columns.map(column => {
              const stage = column.custom || manualStages.has(column.id) ? column.id : undefined
              const custom = column.custom ? boardColumns.find(item => item.id === column.id) : undefined
              const customIndex = custom ? boardColumns.indexOf(custom) : -1
              return <section className="kanban-column" key={column.id} aria-label={column.label}
                data-drop-target={stage != null && dropStage === stage && draggedTask && canMoveToStage(draggedTask.session, stage) || undefined}
                onDragOver={!stage ? undefined : (event => {
                  if (!event.dataTransfer.types.includes(DRAG_MIME) || !draggedTask ||
                    draggedTask.column === stage || !canMoveToStage(draggedTask.session, stage)) return
                  event.preventDefault()
                  event.dataTransfer.dropEffect = "move"
                  setDropStage(stage)
                })}
                onDragLeave={!stage ? undefined : (event => {
                  if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                    setDropStage(current => current === stage ? null : current)
                  }
                })}
                onDrop={!stage ? undefined : (event => {
                  setDropStage(null)
                  const id = event.dataTransfer.getData(DRAG_MIME)
                  const task = visibleTasks.find(item => item.session.id === id)
                  if (!task || task.column === stage || !canMoveToStage(task.session, stage)) return
                  event.preventDefault()
                  moveStage(task.session, stage)
                })}>
                <header className="kanban-column-header">
                  <div className="kanban-column-title">
                    <ColumnIcon id={column.id} />
                    <h2>{column.label}</h2>
                    <span className="kanban-column-count">{column.tasks.length}</span>
                  </div>
                  {column.id === "backlog" && (
                    <button
                      className="kanban-column-add"
                      aria-label="New task"
                      title="New task"
                      onClick={() => setCreating(true)}
                    >
                      <Plus size={14} />
                    </button>
                  )}
                  {custom && (
                    <DropdownMenu.Root>
                      <DropdownMenu.Trigger className="kanban-column-add" aria-label={`Actions for column ${custom.name}`}>
                        <Ellipsis size={14} />
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content className="menu" align="end" sideOffset={4} collisionPadding={8}>
                          <DropdownMenu.Item onSelect={() => setColumnAction({ kind: "rename", column: custom })}>
                            <Pencil size={15} />Rename column
                          </DropdownMenu.Item>
                          <DropdownMenu.Item disabled={customIndex === 0} onSelect={() => void moveColumn(custom, -1)}>
                            <ArrowLeft size={15} />Move left
                          </DropdownMenu.Item>
                          <DropdownMenu.Item disabled={customIndex === boardColumns.length - 1} onSelect={() => void moveColumn(custom, 1)}>
                            <ArrowRight size={15} />Move right
                          </DropdownMenu.Item>
                          <DropdownMenu.Item data-danger onSelect={() => setColumnAction({ kind: "delete", column: custom })}>
                            <Trash2 size={15} />Delete column
                          </DropdownMenu.Item>
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                  )}
                </header>
                <div className="kanban-column-body">
                  {column.tasks.length === 0 ? (
                    <div className="kanban-column-empty">No sessions</div>
                  ) : (
                    column.tasks.map(renderTask)
                  )}
                </div>
              </section>
            })}
            <button type="button" className="kanban-add-column" onClick={() => setColumnAction({ kind: "add" })}>
              <Plus size={14} aria-hidden />Add column
            </button>
          </div>
        </div>
      )}

      <ColumnDialog action={columnAction} onClose={() => setColumnAction(null)} onSaved={onOrganized} />

      <NewTaskDialog
        open={creating}
        onOpenChange={setCreating}
        folders={folders}
        defaultFolderId={activeFolderId}
        harnesses={harnesses}
        models={models}
        defaults={defaults}
        modelsLoading={modelsLoading}
        personalDefaultStatus={personalDefaultStatus}
        modelError={modelError}
        signedIn={signedIn}
        onFolderCreated={onFolderCreated}
        onCreated={async (session, folderCreated, backlog) => {
          setNotice({ session, backlog })
          if (folderCreated && session.folderId) {
            onSelectScope({ kind: "project", folderId: session.folderId })
          }
          await onOrganized()
        }}
      />
    </section>
  )
}
