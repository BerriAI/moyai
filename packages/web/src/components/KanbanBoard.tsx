import React from "react"
import { DropdownMenu } from "radix-ui"
import { MenuTrigger } from "./MenuTrigger"
import { PageBehind } from "./PageBehind"
import {
  Archive,
  Bot,
  Check,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Clock3,
  Ellipsis,
  Folder,
  FolderInput,
  FolderPlus,
  GitBranch,
  GitPullRequest,
  Layers,
  Minimize2,
  ListFilter,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Plus,
  Slack,
  SquarePen,
  Trash2,
  X,
} from "lucide-react"
import type { HarnessEntry, ManualBoardStage, ReasoningEffort, Session, SessionFolder } from "@moyai/shared"
import { archiveAfterDays, subscribeArchiveAfter } from "../archivePreference"
import { Button } from "@/components/ui/button"
import { api, startBacklogTask, type ModelItem, type SessionDefaults } from "../v2-api"
import { draftSessionOptions, modelLabel, modelsForHarness, selectDraftDefaults, selectDraftHarness, type draftPreferenceCatalogStatus } from "../modelSelection"
import { HarnessLogo } from "./HarnessLogo"
import { IncognitoIcon } from "./Incognito"
import { EffortSelect } from "./EffortSelect"
import { EmptyState, ErrorNotice, Field, ManagementDialog, SearchField, errorMessage } from "./ManagementUI"
import { prStates, SlackSyncAction, UnseenDot, useMinuteClock, type OrganizationAction } from "./SessionHistory"
import { SlackSessions } from "./SlackThread"
import { UnseenSessions } from "../desktop"
import { usePhone } from "../phone"
import {
  boardTasks,
  cardNote,
  canMoveToStage,
  defaultFolderForNewTask,
  filterBoardTasks,
  formatRelativeTime,
  groupBoardColumns,
  isStaleNeedsInput,
  isWorkingStatus,
  liveBoardTask,
  resolveBoardScope,
  sameBoardTask,
  scopeHeading,
  summarizeBoard,
  type BoardScope,
  type BoardSummary,
  type KanbanTask,
} from "./kanbanState"
import { MuteAction, MutedBell } from "./Notifications"
import "./kanban.css"

const DRAG_MIME = "text/x-moyai-session-id"
const FINISHED_PREVIEW = 6
/** A column draws this many cards at first, then this many more each time the reader comes within a few cards of the last one drawn. */
const FIRST_CARDS = 16
const MORE_CARDS = 32
const CARDS_AHEAD = 4
const stageActions = [
  { stage: "done", label: "Mark done", Icon: CircleCheck },
  { stage: "in_review", label: "Move to Open PRs", Icon: GitPullRequest },
] as const satisfies readonly { stage: ManualBoardStage; label: string; Icon: typeof CircleCheck }[]

function harnessDisplayName(harnessId: string, harnesses: HarnessEntry[]): string {
  const entry = harnesses.find(h => h.id === harnessId)
  if (entry) return entry.name
  return harnessId.split("-").map(part => part ? part[0].toUpperCase() + part.slice(1) : "").join(" ")
}

/** A pointer release that ends a text selection is a copy gesture, not an activation.
    A keyboard activation (click detail 0) always acts, whatever selection is left on the page. */
function selectionClick(event: React.MouseEvent): boolean {
  if (!event.detail) return false
  const selection = window.getSelection()
  return Boolean(selection && !selection.isCollapsed)
}

function ColumnIcon({ id }: { id: KanbanTask["column"] }) {
  switch (id) {
    case "in_progress":
      return <CircleDot size={14} className="kanban-col-icon" data-tone="active" aria-hidden />
    case "needs_input":
      return <CircleAlert size={14} className="kanban-col-icon" data-tone="warning" aria-hidden />
    case "in_review":
      return <GitPullRequest size={14} className="kanban-col-icon" data-tone="ready" aria-hidden />
    case "done":
      return <CircleCheck size={14} className="kanban-col-icon" data-tone="done" aria-hidden />
    case "archived":
      return <Archive size={14} className="kanban-col-icon" data-tone="muted" aria-hidden />
  }
}

/** Every card has a menu and few are ever opened, so a card starts with only the button. The menu itself is built on first use. */
function CardMenu({ title, items }: { title: string; items: () => React.ReactNode }) {
  const [used, setUsed] = React.useState<"pointer" | "keyboard">()
  const trigger = React.useRef<HTMLButtonElement>(null)
  // The menu puts focus on its first item only when it saw the key that opened it, and it was not built yet to see
  // this one. So a keyboard press builds it closed and is then handed to its own button.
  React.useEffect(() => {
    const button = trigger.current
    if (used !== "keyboard" || !button) return
    button.focus()
    button.dispatchEvent(new button.ownerDocument.defaultView!.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
  }, [used])
  if (!used) return <button type="button" className="kanban-card-menu" aria-haspopup="menu" aria-expanded={false} aria-label={`Actions for ${title}`}
    // A click without a pointer comes from Enter, Space or assistive technology.
    onClick={event => setUsed(event.detail ? "pointer" : "keyboard")}
    onKeyDown={event => {
      if (event.key !== "ArrowDown") return
      event.preventDefault()
      setUsed("keyboard")
    }}><Ellipsis size={14} /></button>
  return <DropdownMenu.Root defaultOpen={used === "pointer"}>
    <MenuTrigger ref={trigger} className="kanban-card-menu" aria-label={`Actions for ${title}`}>
      <Ellipsis size={14} />
    </MenuTrigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="menu" align="end" sideOffset={4} collisionPadding={8}>
        {items()}
        <PageBehind scrim />
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}

type CardActions = {
  onDragTask: (id: string | null) => void
  onOpen: (id: string) => void
  onSelectProject: (folderId: string) => void
  onAction: (action: OrganizationAction) => void
  onDelete: (session: Session) => void
  onMoveStage: (session: Session, stage: ManualBoardStage) => void
  onAcknowledge: (session: Session) => void
  onStart: (session: Session) => void
}

type CardProps = {
  task: KanbanTask
  harnesses: HarnessEntry[]
  showProjectTag: boolean
  pending: boolean
  dragging: boolean
  /** The shared minute clock, so the relative time and the 24h tag stay current on a card that is otherwise unchanged. */
  minute: number
  ref?: React.Ref<HTMLElement>
} & CardActions

// The board redraws on every list update, keystroke and column swipe. A card whose own task did not change skips that.
const KanbanCard = React.memo(function KanbanCard({
  task,
  harnesses,
  showProjectTag,
  pending,
  dragging,
  ref,
  onDragTask,
  onOpen,
  onSelectProject,
  onAction,
  onDelete,
  onMoveStage,
  onAcknowledge,
  onStart,
}: CardProps) {
  const { session, title, isSlack, folderName } = task
  const isChild = Boolean(session.parentSessionId)
  const isBotTask = Boolean(session.botId && !session.isBotChat)
  const SourceIcon = isChild ? GitBranch : session.incognito ? IncognitoIcon : isSlack ? Slack : isBotTask ? Bot : MessageSquare
  const agentName = harnessDisplayName(session.harnessId, harnesses)
  // A card reads as live exactly when its placement says so: a goal or an awaited child holds it in
  // Working between turns, while hand stages, approval, failure and the archive keep their own labels.
  const working = liveBoardTask(task)
  const updated = new Date(session.updatedAt)
  const note = cardNote(task)
  const time = <time className="kanban-card-time" dateTime={session.updatedAt} title={updated.toLocaleString()}>
    {formatRelativeTime(updated)}
  </time>
  const agent = <span className="kanban-card-agent" title={agentName}>
    <HarnessLogo harnessId={session.harnessId} size={13} />
  </span>
  const project = showProjectTag && folderName && session.folderId && (
    <button className="kanban-project-link" onClick={() => onSelectProject(session.folderId!)} title={`Project: ${folderName}`}>
      <span>·</span>
      <span>{folderName}</span>
    </button>
  )
  // A disabled button loses pointer events, so the wrapper keeps a click during a start from reaching the card's onOpen.
  // A session archived by hand doesn't offer its draft, matching the session view; one merely tucked away by age still does.
  const start = !!session.backlogDraft && session.status !== "archived" && <span data-press-none="" onClick={event => event.stopPropagation()}>
    <Button size="sm" variant="secondary" disabled={pending} onClick={() => onStart(session)}>Start</Button>
  </span>
  const menu = <CardMenu title={title} items={() => <>
    <DropdownMenu.Item onSelect={() => onOpen(session.id)}>
      <MessageSquare size={15} />Open session
    </DropdownMenu.Item>
    {stageActions.filter(({ stage }) => stage !== task.column && canMoveToStage(session, stage)).map(({ stage, label, Icon }) => (
      <DropdownMenu.Item key={stage} disabled={pending} onSelect={() => onMoveStage(session, stage)}>
        <Icon size={15} />{label}
      </DropdownMenu.Item>
    ))}
    <DropdownMenu.Item onSelect={() => onAction({ kind: "Rename session", session })}>
      <Pencil size={15} />Rename session
    </DropdownMenu.Item>
    <DropdownMenu.Item onSelect={() => onAction({ kind: "Move to project", session })}>
      <FolderInput size={15} />Move to project
    </DropdownMenu.Item>
    <SlackSyncAction session={session} isSlack={isSlack} onAction={onAction} />
    {!isChild && <MuteAction kind="session" id={session.id} />}
    <DropdownMenu.Item data-danger onSelect={() => onDelete(session)}>
      <Trash2 size={15} />Delete session
    </DropdownMenu.Item>
  </>} />
  // A press starting on card text disarms dragging for that gesture, so the text stays selectable and copyable.
  const [dragArmed, setDragArmed] = React.useState(true)

  return (
    <article
      ref={ref}
      className="kanban-card"
      data-pressable=""
      draggable={dragArmed && !pending && task.column !== "archived"}
      data-dragging={dragging || undefined}
      onPointerDown={event => setDragArmed(
        !(event.target as HTMLElement).closest(".kanban-card-title, .kanban-pr, .kanban-card-agent, .kanban-card-reason"),
      )}
      // The whole card opens the session (and the view returns to the list); inner controls keep their own actions.
      onClick={event => {
        if ((event.target as HTMLElement).closest("button, a, [role='menu'], input")) return
        if (selectionClick(event)) return
        onOpen(session.id)
      }}
      onDragStart={event => {
        onDragTask(session.id)
        event.dataTransfer.setData(DRAG_MIME, session.id)
        event.dataTransfer.setData("text/plain", session.id)
        event.dataTransfer.effectAllowed = "move"
      }}
      onDragEnd={() => onDragTask(null)}
    >
      <div className="kanban-card-meta">
        <span className="kanban-card-footer-left"><SourceIcon size={12} aria-hidden />{agent}{project}</span>
        <div className="kanban-card-meta-right">
          {isStaleNeedsInput(task) && <span className="kanban-status-tag" data-tone="warning" title="Waiting on you for at least 24 hours">
            <Clock3 size={11} aria-hidden />24h+
          </span>}
          {working ? <span className="kanban-status-tag" data-tone="active">
            <LoaderCircle size={11} className="spinning" aria-hidden />
            {!isWorkingStatus(session.status) && session.goal?.state === "verifying" ? "Verifying" : "Working"}
          </span> : time}
          {menu}
        </div>
      </div>

      <div className="kanban-card-content">
        <button className="kanban-card-title" data-press-parent="" onClick={event => { if (!selectionClick(event)) onOpen(session.id) }} title={title}>
          <span>{title}</span><MutedBell kind="session" id={session.id} /><UnseenDot id={session.id} />
        </button>
        {note && <p className="kanban-card-reason">{note}</p>}
        {!!session.pullRequests?.length && <div className="kanban-prs">{session.pullRequests.map(pr => {
          const repositoryPath = pr.repository.split("/").map(encodeURIComponent).join("/")
          const { Icon } = prStates[pr.status as keyof typeof prStates] ?? prStates.open
          return <a className="kanban-pr" data-state={pr.status} key={`${pr.repository}#${pr.prNumber}`}
            href={`https://github.com/${repositoryPath}/pull/${pr.prNumber}`}
            onClick={event => { if (selectionClick(event)) event.preventDefault() }}
            title={`Pull request · ${pr.status}`} target="_blank" rel="noopener noreferrer">
            <Icon size={12} aria-hidden />{pr.repository}#{pr.prNumber}{pr.status !== "open" && ` ${pr.status}`}
          </a>
        })}</div>}
      </div>

      {(task.column === "needs_input" || start) && <div className="kanban-card-footer">
        {start || <Button size="sm" variant="secondary" aria-label={`Open ${title}`} onClick={() => onOpen(session.id)}>Open</Button>}
        {task.column === "needs_input"
          ? <button className="kanban-card-menu" aria-label={`Acknowledge: ${title}`} title="Acknowledge"
            disabled={pending} onClick={() => onAcknowledge(session)}><Check size={15} aria-hidden /></button>
          : canMoveToStage(session, "done") && <button className="kanban-card-menu" aria-label={`Mark done: ${title}`} title="Mark done"
            disabled={pending} onClick={() => onMoveStage(session, "done")}><Check size={15} aria-hidden /></button>}
      </div>}
    </article>
  )
}, (before, after) => {
  const keys = Object.keys(after) as (keyof CardProps)[]
  return keys.length === Object.keys(before).length
    && keys.every(key => key === "task" ? sameBoardTask(before.task, after.task) : before[key] === after[key])
})

/** A column can hold hundreds of cards and a phone shows about eight, so it draws the first of them and adds
    the rest as the reader scrolls toward the last one drawn. Without IntersectionObserver every card is drawn. */
function ColumnCards({ tasks, filters, renderTask }: {
  tasks: KanbanTask[]
  /** Names the filters in force. Other filters make another list, which starts from its first cards again. */
  filters: string
  renderTask: (task: KanbanTask, ref?: React.Ref<HTMLElement>) => React.ReactNode
}) {
  const [drawn, setDrawn] = React.useState({ filters, cards: FIRST_CARDS })
  if (drawn.filters !== filters) setDrawn({ filters, cards: FIRST_CARDS })
  const count = typeof IntersectionObserver === "undefined" ? tasks.length : Math.min(drawn.cards, tasks.length)
  const watched = count < tasks.length ? tasks[Math.max(0, count - 1 - CARDS_AHEAD)].session.id : null
  const lastDrawn = watched && tasks[count - 1].session.id
  const watch = React.useRef<HTMLElement>(null)
  const last = React.useRef<HTMLElement>(null)
  React.useEffect(() => {
    if (!watched) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setDrawn({ filters, cards: count + MORE_CARDS })
    })
    // The card a few before the last has more drawn before the reader runs out. The last one catches a jump
    // straight to the bottom, and a list that grew or was cut back under a reader already there.
    for (const target of [watch.current, last.current]) if (target) observer.observe(target)
    return () => observer.disconnect()
    // Either card can be replaced by another while the count stays the same, and the new one has to be watched.
  }, [watched, lastDrawn, count, filters])
  return <>
    {tasks.slice(0, count).map(task => renderTask(task, task.session.id === watched ? watch : task.session.id === lastDrawn ? last : undefined))}
    {/* Nothing on screen says the column goes on, so a screen reader is told. */}
    {count < tasks.length && <p className="sr-only">{tasks.length - count} more below</p>}
  </>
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
    setDraftEffort(defaultEffort)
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
  // A task on the Settings default's model starts at the effort saved with that default.
  const defaultEffort = selectedModel === defaults?.modelId ? defaults.reasoningEffort ?? null : null
  React.useEffect(() => setDraftEffort(defaultEffort), [selectedModel, defaultEffort])

  const folderOptions = React.useMemo(() => {
    if (!pendingFolder || folders.some(folder => folder.id === pendingFolder.id)) return folders
    return [...folders, pendingFolder]
  }, [folders, pendingFolder])

  const preferenceStatus = draftChoice ? undefined : personalDefaultStatus
  const catalogLoading = modelsLoading || preferenceStatus === "loading" || (harnesses.length === 0 && !modelError)
  const needsNewFolder = folderChoice === "__new__"
  const disabled = busy || catalogLoading || !prompt.trim() || (needsNewFolder && !newFolderName.trim())

  async function submit() {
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
      description="Describe the task and start it right away."
      footer={<>
        <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button form="kanban-new-task" type="submit" disabled={disabled}>
          {busy ? "Saving…" : "Start task"}
        </Button>
      </>}
    >
      <form id="kanban-new-task" className="management-form" onSubmit={event => { event.preventDefault(); void submit() }}>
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
              {modelsForHarness(models, harnessId).map(item => <option key={item.id} value={item.id}>{modelLabel(item.id)}</option>)}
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
  onDock,
  onNewSession,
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
  personalDefaultStatus?: ReturnType<typeof draftPreferenceCatalogStatus>
  modelError: string
  signedIn: boolean
  scope: BoardScope
  search: string
  harnessFilter: string | null
  /** Returns to the docked sessions list, restoring the session that was open. */
  onDock?: () => void
  /** Opens the home composer, the same place the list's New session goes. */
  onNewSession?: () => void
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
  const [showArchived, setShowArchived] = React.useState(false)
  const [showFinished, setShowFinished] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  // A phone shows one column at a time, with tabs that follow the swipe.
  const phone = usePhone()
  const boardScroll = React.useRef<HTMLDivElement>(null)
  const [shownColumn, setShownColumn] = React.useState(0)
  const [notice, setNotice] = React.useState<{ session: Session } | null>(null)
  const [moveError, setMoveError] = React.useState("")
  const [dropStage, setDropStage] = React.useState<ManualBoardStage | null>(null)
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

  function moveStage(session: Session, stage: ManualBoardStage) {
    void changeTask(session, () => api.editSession(session.id, { boardStage: stage }))
  }

  function acknowledge(session: Session) {
    void changeTask(session, () => api.editSession(session.id, { acknowledge: session.needsYou! }))
  }

  function startTask(session: Session) {
    const draft = session.backlogDraft
    if (!draft) return onOpenSession(session.id)
    void changeTask(session, async () => {
      await startBacklogTask(session.id, draft)
      setNotice({ session })
    })
  }

  const resolvedScope = React.useMemo(() => resolveBoardScope(scope, folders), [scope, folders])
  // The configured auto-archive window moves tasks in and out of the archived column,
  // the shared minute clock ages quiet sessions across the deadline even when no new data arrives,
  // and an unread update keeps a session visible, like the sidebar keeping unseen families out of its Archive.
  const archiveAfter = React.useSyncExternalStore(subscribeArchiveAfter, archiveAfterDays, archiveAfterDays)
  const clock = useMinuteClock()
  const unseen = React.useContext(UnseenSessions)
  const allTasks = React.useMemo(() => boardTasks(sessions, folders, slack, clock, unseen), [sessions, folders, slack, archiveAfter, clock, unseen])
  const summary = React.useMemo(() => summarizeBoard(allTasks, folders), [allTasks, folders])
  const visibleTasks = React.useMemo(
    () => filterBoardTasks(allTasks, resolvedScope, search, harnessFilter, showArchived),
    [allTasks, resolvedScope, search, harnessFilter, showArchived],
  )
  const columns = React.useMemo(() => groupBoardColumns(visibleTasks), [visibleTasks])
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

  // The card's handlers keep one identity for the life of the board and call the latest ones, so a redraw of the board leaves unchanged cards alone.
  const latestActions = React.useRef<CardActions>(undefined)
  latestActions.current = {
    onDragTask: id => { setDraggedTaskId(id); setDropStage(null) },
    onOpen: onOpenSession,
    onSelectProject: folderId => onSelectScope({ kind: "project", folderId }),
    onAction,
    onDelete: onDeleteSession,
    onMoveStage: moveStage,
    onAcknowledge: acknowledge,
    onStart: startTask,
  }
  const cardActions = React.useMemo<CardActions>(() => ({
    onDragTask: id => latestActions.current!.onDragTask(id),
    onOpen: id => latestActions.current!.onOpen(id),
    onSelectProject: folderId => latestActions.current!.onSelectProject(folderId),
    onAction: action => latestActions.current!.onAction(action),
    onDelete: session => latestActions.current!.onDelete(session),
    onMoveStage: (session, stage) => latestActions.current!.onMoveStage(session, stage),
    onAcknowledge: session => latestActions.current!.onAcknowledge(session),
    onStart: session => latestActions.current!.onStart(session),
  }), [])

  function renderTask(task: KanbanTask, ref?: React.Ref<HTMLElement>) {
    return <KanbanCard key={task.session.id} ref={ref} task={task} harnesses={harnesses}
      pending={pending.has(task.session.id)} showProjectTag={resolvedScope.kind === "all"}
      dragging={draggedTaskId === task.session.id} minute={clock} {...cardActions} />
  }

  return (
    <section className="kanban-panel" aria-label="Sessions">
      <header className="kanban-header">
        <div className="kanban-heading">
          {/* Same corner as the list's Expand control, so full screen and docked toggle in one spot. */}
          {onDock && <Button size="sm" variant="secondary" onClick={onDock} title="Back to the docked list">
            <Minimize2 size={13} aria-hidden />Dock
          </Button>}
          {/* The project picker already shows the name, so the heading is for screen readers. */}
          <h1 className="sr-only">{title}</h1>
          <select
            aria-label="Filter by project"
            className="kanban-scope-select visible"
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
          <button type="button" className="kanban-filter-toggle" title="New project" aria-label="New project"
            onClick={() => onAction({ kind: "New project" })}>
            <FolderPlus size={14} aria-hidden />
          </button>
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
          {summary.workingCount > 0 && (
            <span className="kanban-working-pill">
              <span className="kanban-working-logos" aria-hidden>
                {summary.workingHarnessIds.slice(0, 3).map(id => <HarnessLogo key={id} harnessId={id} size={12} />)}
              </span>
              <span>{summary.workingCount} {summary.workingCount === 1 ? "task" : "tasks"} working</span>
            </span>
          )}
          {onNewSession && <Button size="sm" variant="secondary" onClick={onNewSession}>
            <SquarePen size={14} />New session
          </Button>}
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
          <span>Started “{notice.session.title}”.</span>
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
                : "Start a task to see it on the board."}
            >
              <Button onClick={() => setCreating(true)}>
                <Plus size={15} />New task
              </Button>
            </EmptyState>
          )}
        </div>
      ) : (
        <>
        {phone && <div className="kanban-tabs" role="group" aria-label="Board columns">
          {columns.map((column, index) => <button key={column.id} type="button" aria-pressed={index === Math.min(shownColumn, columns.length - 1)}
            onClick={() => { const board = boardScroll.current; board?.scrollTo({ left: index * board.clientWidth, behavior: "smooth" }) }}>
            {column.label}<small>{column.tasks.length}</small>
          </button>)}
        </div>}
        <div className="kanban-board-scroll" ref={boardScroll}
          onScroll={phone ? event => setShownColumn(Math.round(event.currentTarget.scrollLeft / event.currentTarget.clientWidth)) : undefined}>
          <div className="kanban-columns">
            {columns.map(column => {
              const stage = stageActions.find(action => action.stage === column.id)?.stage
              return <section className="kanban-column" key={column.id} aria-label={column.label}
                data-drop-target={stage != null && dropStage === stage && draggedTask && canMoveToStage(draggedTask.session, stage) || undefined}
                onDragOver={stage && (event => {
                  if (!event.dataTransfer.types.includes(DRAG_MIME) || !draggedTask ||
                    draggedTask.column === stage || !canMoveToStage(draggedTask.session, stage)) return
                  event.preventDefault()
                  event.dataTransfer.dropEffect = "move"
                  setDropStage(stage)
                })}
                onDragLeave={stage && (event => {
                  if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                    setDropStage(current => current === stage ? null : current)
                  }
                })}
                onDrop={stage && (event => {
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
                  {column.hint && <p>{column.hint}</p>}
                </header>
                <div className="kanban-column-body">
                  {column.tasks.length === 0 ? (
                    <div className="kanban-column-empty">No sessions</div>
                  ) : (
                    <ColumnCards renderTask={renderTask}
                      filters={JSON.stringify([resolvedScope, search, harnessFilter, showArchived, column.id === "done" && showFinished])}
                      tasks={column.id === "done" && !showFinished && !hasFilters ? column.tasks.slice(0, FINISHED_PREVIEW) : column.tasks} />
                  )}
                  {column.id === "done" && !hasFilters && column.tasks.length > FINISHED_PREVIEW && (
                    <button type="button" className="kanban-show-more" aria-expanded={showFinished} onClick={() => setShowFinished(shown => !shown)}>
                      {showFinished ? "Show fewer" : `Show ${column.tasks.length - FINISHED_PREVIEW} more`}
                    </button>
                  )}
                </div>
              </section>
            })}
          </div>
        </div>
        </>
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
        personalDefaultStatus={personalDefaultStatus}
        modelError={modelError}
        signedIn={signedIn}
        onFolderCreated={onFolderCreated}
        onCreated={async (session, folderCreated) => {
          setNotice({ session })
          if (folderCreated && session.folderId) {
            onSelectScope({ kind: "project", folderId: session.folderId })
          }
          await onOrganized()
        }}
      />
    </section>
  )
}
