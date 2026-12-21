import React from "react"
import { Dialog, DropdownMenu, Tooltip } from "radix-ui"
import {
  PanelsTopLeft, Bot, BookOpen, Clock3, Columns3, FolderPlus, House, LogOut, Moon, Plug, Search, Settings as SettingsIcon, SquarePen, Sun, Target, TrendingUp,
} from "lucide-react"
import type { Session, SessionFolder } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Initials, MoyaiBrand, SidebarToggle } from "../brand"
import { api } from "../v2-api"
import type { GatewayAccount } from "./GatewaySignIn"
import { currentAppearance, setAppearance, subscribeAppearance } from "../appearance"
import { Field, ManagementDialog } from "./ManagementUI"
import { filterHistoryRows, goalSessions, goalStateLabel, historyRows, SessionHistory, type OrganizationAction } from "./SessionHistory"
import { BoardSidebarContent } from "./KanbanBoard"
import { boardTasks, resolveBoardScope, summarizeBoard, type BoardScope } from "./kanbanState"
import { BotSidebar } from "./BotsPanel"
import { SlackSessions } from "./SlackThread"
import { SlackSyncDialog } from "./SlackSyncDialog"
import type { NavTab } from "../appRoute"
import "./sidebar.css"

const destinations = [
  ["sessions", "Home", House],
  ["board", "Board", Columns3],
  ["bots", "All Bots", Bot],
  ["outcomes", "Outcomes", TrendingUp],
  ["automations", "Automations", Clock3],
  ["skills", "Skills", BookOpen],
  ["artifacts", "Artifacts", PanelsTopLeft],
  ["integrations", "Integrations", Plug],
] as const

interface SidebarProps {
  account?: GatewayAccount
  collapsed: boolean
  onToggle: () => void
  mobileOpen: boolean
  onCloseMobile: () => void
  activeTab: NavTab
  onSelectTab: (tab: NavTab) => void
  onOpenBots: () => void
  folders: SessionFolder[]
  onOrganized(): Promise<void>
  sessions: Session[]
  activeSessionId: string | null
  onSelectSession: (id: string | null) => void
  onDeleteSession: (id: string) => Promise<void>
  onTogglePinSession: (session: Session) => Promise<void>
  boardScope: BoardScope
  onSelectBoardScope: (scope: BoardScope) => void
  onMoveSessionToFolder: (sessionId: string, folderId: string | null) => Promise<void>
  externalAction?: OrganizationAction
  onExternalActionHandled?: () => void
  externalDeleting?: Session
  onExternalDeletingHandled?: () => void
}

function AppearanceButton() {
  const theme = React.useSyncExternalStore(subscribeAppearance, currentAppearance)
  const dark = theme === "dark"
  return <RailButton label={dark ? "Light mode" : "Dark mode"} onClick={() => setAppearance(dark ? "light" : "dark")}>
    {dark ? <Sun size={18} /> : <Moon size={18} />}
  </RailButton>
}

function AccountMenu({ account }: { account: GatewayAccount }) {
  const [failed, setFailed] = React.useState(false)

  async function signOut() {
    try {
      await api.logout()
      location.replace("/?signin=signed_out")
    } catch { setFailed(true) }
  }
  return <>
    {failed && <p role="alert">Couldn’t sign out. Try again.</p>}
    <DropdownMenu.Root>
      <DropdownMenu.Trigger className="account-menu" aria-label={`Account, ${account.name}`}>
        <Initials name={account.name} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu account-actions" side="top" sideOffset={6} align="start" collisionPadding={10}>
          <DropdownMenu.Label className="account-name">
            {account.name}{account.teamId && <small>{account.teamAlias ?? account.teamId}</small>}
          </DropdownMenu.Label>
          {account.canSignOut && <DropdownMenu.Item onSelect={() => void signOut()}><LogOut size={16} />Sign out</DropdownMenu.Item>}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  </>
}

function RailButton({ label, active, onClick, children }: {
  label: string; active?: boolean; onClick: () => void; children: React.ReactNode
}) {
  return <Tooltip.Root>
    <Tooltip.Trigger asChild>
      <button className="rail-button" onClick={onClick} aria-label={label} aria-current={active ? "page" : undefined}>
        {children}<span>{label}</span>
      </button>
    </Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content className="rail-tooltip" side="right" sideOffset={8}>{label}</Tooltip.Content></Tooltip.Portal>
  </Tooltip.Root>
}

const paneWidthKey = "moyai.sidebar-pane-width"
const paneMinWidth = 200
const paneMaxWidth = 480

function clampPaneWidth(width: number) {
  return Math.round(Math.min(Math.max(width, paneMinWidth), paneMaxWidth))
}

function savedPaneWidth(): number | null {
  try {
    const width = Number(localStorage.getItem(paneWidthKey))
    return width > 0 ? clampPaneWidth(width) : null
  } catch { return null }
}

function PaneResizer({ width, onResize }: { width: number | null; onResize: (width: number | null) => void }) {
  const drag = React.useRef<{ pointerId: number; startX: number; startWidth: number }>(null)
  const [dragging, setDragging] = React.useState(false)

  React.useEffect(() => {
    if (!dragging) return
    const { cursor, userSelect } = document.body.style
    document.body.style.cursor = "col-resize"
    document.body.style.userSelect = "none"
    return () => {
      document.body.style.cursor = cursor
      document.body.style.userSelect = userSelect
    }
  }, [dragging])

  function currentWidth(handle: HTMLElement) {
    if (width) return width
    const pane = handle.previousElementSibling
    return pane instanceof HTMLElement ? pane.getBoundingClientRect().width : paneMinWidth
  }
  function release(event: React.PointerEvent) {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = null
    setDragging(false)
  }
  return <div className="sidebar-resizer" role="separator" aria-orientation="vertical" aria-label="Resize sidebar"
    aria-valuemin={paneMinWidth} aria-valuemax={paneMaxWidth} aria-valuenow={width ?? undefined}
    tabIndex={0} data-dragging={dragging || undefined} title="Drag to resize. Double-click to reset."
    onPointerDown={event => {
      if (event.button !== 0) return
      drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: currentWidth(event.currentTarget) }
      event.currentTarget.setPointerCapture(event.pointerId)
      setDragging(true)
    }}
    onPointerMove={event => {
      if (drag.current?.pointerId !== event.pointerId) return
      onResize(clampPaneWidth(drag.current.startWidth + event.clientX - drag.current.startX))
    }}
    onPointerUp={release}
    onPointerCancel={release}
    onDoubleClick={() => onResize(null)}
    onKeyDown={event => {
      switch (event.key) {
        case "ArrowLeft": onResize(clampPaneWidth(currentWidth(event.currentTarget) - 16)); break
        case "ArrowRight": onResize(clampPaneWidth(currentWidth(event.currentTarget) + 16)); break
        case "Home": onResize(paneMinWidth); break
        case "End": onResize(paneMaxWidth); break
        case "Enter": onResize(null); break
        default: return
      }
      event.preventDefault()
    }} />
}

export function SidebarPane({ title, className, style, onCollapse, header, children }: {
  title: string; className: string; style?: React.CSSProperties; onCollapse?: () => void; header?: React.ReactNode; children: React.ReactNode
}) {
  return <nav aria-label={title} className={`sidebar-pane ${className}`} style={style}>
    {(header || onCollapse) && <header>
      {header || <h2>{title}</h2>}
      {onCollapse && <SidebarToggle collapsed={false} onToggle={onCollapse} />}
    </header>}
    {children}
  </nav>
}

export function Sidebar({
  account, collapsed, onToggle, mobileOpen, onCloseMobile, activeTab, onSelectTab, onOpenBots,
  folders, onOrganized, sessions, activeSessionId, onSelectSession, onDeleteSession, onTogglePinSession,
  boardScope, onSelectBoardScope, onMoveSessionToFolder,
  externalAction, onExternalActionHandled, externalDeleting, onExternalDeletingHandled,
}: SidebarProps) {
  const [search, setSearch] = React.useState("")
  const [paneWidth, setPaneWidth] = React.useState(savedPaneWidth)
  const slack = React.useContext(SlackSessions)
  const [action, setAction] = React.useState<OrganizationAction>()
  const [deleting, setDeleting] = React.useState<Session>()
  const [busy, setBusy] = React.useState(false)
  const activeAction = action ?? externalAction
  const activeDeleting = deleting ?? externalDeleting
  const clearAction = () => { setAction(undefined); onExternalActionHandled?.() }
  const clearDeleting = () => { setDeleting(undefined); onExternalDeletingHandled?.() }
  const term = search.trim().toLowerCase()
  const rows = React.useMemo(() => historyRows(sessions, slack), [sessions, slack])
  const results = filterHistoryRows(rows, term)
  const boardSummary = React.useMemo(
    () => summarizeBoard(boardTasks(sessions, folders, slack), folders),
    [sessions, folders, slack],
  )
  const resolvedBoardScope = React.useMemo(() => resolveBoardScope(boardScope, folders), [boardScope, folders])
  const goals = React.useMemo(() => goalSessions(sessions), [sessions])

  function open(id: string | null) {
    setSearch("")
    onSelectSession(id)
  }

  async function remove() {
    if (!activeDeleting || busy) return
    setBusy(true)
    try { await onDeleteSession(activeDeleting.id) }
    finally { setBusy(false); clearDeleting() }
  }

  function resizePane(width: number | null) {
    setPaneWidth(width)
    try {
      if (width === null) localStorage.removeItem(paneWidthKey)
      else localStorage.setItem(paneWidthKey, String(width))
    } catch { /* Keep the width for this page when storage is unavailable. */ }
  }

  const selected = sessions.find(item => item.id === activeSessionId)
  const botChat = activeTab === "sessions" && selected?.botId && (selected.isBotChat || selected.taskKey) ? selected : null
  const showList = (mobileOpen && activeTab !== "board") || (activeTab === "sessions" && !collapsed)
  const showBoardPane = activeTab === "board" && (mobileOpen || !collapsed)
  // The mobile sidebar stretches panes to full width; the saved width only applies to the desktop layout.
  const paneStyle = !mobileOpen && paneWidth ? { width: paneWidth } : undefined
  const navigation = <>
    <Tooltip.Provider delayDuration={260}>
      <div className="sidebar-rail">
        <div className="sidebar-brand-row">
          <MoyaiBrand compact={!mobileOpen} onClick={() => open(null)} />
          {mobileOpen && <SidebarToggle collapsed={false} onToggle={onCloseMobile} />}
        </div>
        <nav aria-label="Main navigation">
          {destinations.map(([id, label, Icon]) => (id !== "skills" || account?.skillsEnabled) && (id !== "artifacts" || account?.personalGateway || (account?.mode === "accounts" && account.gatewaySignIn)) &&
            <RailButton key={id} label={label} active={(botChat ? "bots" : activeTab) === id}
              onClick={() => {
                if (id === "sessions") return open(null)
                if (id === "bots") { setSearch(""); return onOpenBots() }
                onSelectTab(id)
              }}>
              <Icon size={18} />
            </RailButton>)}
          {!mobileOpen && collapsed && (activeTab === "sessions" || activeTab === "board" || activeTab === "settings") && <SidebarToggle collapsed onToggle={onToggle} />}
        </nav>
        <footer>
          <AppearanceButton />
          {account && <RailButton label="Settings" active={activeTab === "settings"} onClick={() => onSelectTab("settings")}>
            <SettingsIcon size={18} />
          </RailButton>}
          {account && <AccountMenu account={account} />}
        </footer>
      </div>
    </Tooltip.Provider>
    {showBoardPane && <SidebarPane title="Board" className="board-sidebar" style={paneStyle} onCollapse={mobileOpen ? undefined : onToggle}>
      <BoardSidebarContent
        folders={folders}
        summary={boardSummary}
        scope={resolvedBoardScope}
        onSelectScope={next => { onSelectBoardScope(next); if (mobileOpen) onCloseMobile() }}
        onAction={setAction}
        onMoveToFolder={onMoveSessionToFolder}
        onOrganized={onOrganized}
      />
    </SidebarPane>}
    {showList && botChat && <SidebarPane title="All Bots" className="bot-sidebar" style={paneStyle}>
      <BotSidebar current={botChat} sessions={sessions} accountId={account?.id} toolsEnabled={account?.skillsEnabled} onOpenSession={open} onManage={() => onSelectTab("bots")}
        collapse={!mobileOpen && <SidebarToggle collapsed={false} onToggle={onToggle} />} />
    </SidebarPane>}
    {showList && !botChat && <SidebarPane title="Sessions" className="recent-sessions" style={paneStyle} onCollapse={mobileOpen ? undefined : onToggle}
      header={<div className="recent-sessions-toolbar"><button className="sidebar-link" onClick={() => open(null)}
        aria-current={activeTab === "sessions" && !activeSessionId ? "page" : undefined}>
        <SquarePen size={14} />New session
      </button>
      <button className="new-folder" title="New folder" aria-label="New folder" onClick={() => setAction({ kind: "New folder" })}>
        <FolderPlus size={16} />
      </button></div>}>
      <label className="sidebar-link sidebar-search">
        <Search size={14} />
        <input type="search" aria-label="Search sessions" placeholder="Search sessions" value={search}
          onChange={event => setSearch(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === "Enter" && results.length) open(results[0].session.id)
          }} />
      </label>
      {!term && goals.length > 0 && <div className="sidebar-goals" role="group" aria-label="Active goals">
        <h3>Goals</h3>
        {goals.map(session => {
          const state = session.goal.state as keyof typeof goalStateLabel
          return <button key={session.id} className="sidebar-goal" data-state={state}
            onClick={() => open(session.id)}
            aria-current={activeTab === "sessions" && activeSessionId === session.id ? "page" : undefined}
            title={`${session.goal.objective} · ${goalStateLabel[state]} · ${session.goal.maxTicks === null ? session.goal.ticks : `${session.goal.ticks}/${session.goal.maxTicks}`} turns`}>
            <Target size={13} aria-hidden />
            <span className="sidebar-goal-objective">{session.goal.objective}</span>
            <span className="sidebar-goal-meta">
              <span className="sidebar-goal-dot" aria-hidden />
              {state !== "active" ? goalStateLabel[state]
                : session.goal.maxTicks === null ? `${session.goal.ticks}` : `${session.goal.ticks}/${session.goal.maxTicks}`}
            </span>
          </button>
        })}
      </div>}
      <div className="session-list">
        {!results.length && <p role="status">{term ? "No matching sessions" : "No sessions yet"}</p>}
        <SessionHistory folders={folders} onAction={setAction} key={term ? "search" : "recent"} rows={results} flat={Boolean(term)}
          selected={activeTab === "sessions" ? activeSessionId : null} onOpen={open} onDelete={setDeleting}
          onTogglePin={session => void onTogglePinSession(session)} />
      </div>
    </SidebarPane>}
    {(showList || showBoardPane) && !mobileOpen && <PaneResizer width={paneWidth} onResize={resizePane} />}
    {activeAction?.kind === "Sync with Slack"
      ? <SlackSyncDialog key={activeAction.session.id} sessionId={activeAction.session.id} onClose={clearAction}
        onSetup={() => { clearAction(); onSelectTab("integrations") }} />
      : activeAction && <OrganizeDialog action={activeAction} folders={folders} entity={activeTab === "board" ? "project" : "folder"} onClose={clearAction}
        onSaved={async () => { setSearch(""); await onOrganized() }} />}
    <ManagementDialog open={!!activeDeleting} onOpenChange={next => { if (!next && !busy) clearDeleting() }}
      title="Delete session?" footer={<>
        <Button autoFocus variant="ghost" onClick={clearDeleting} disabled={busy}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>{busy ? "Deleting…" : "Delete session"}</Button>
      </>}>
      <p>“{activeDeleting?.title}” will be removed from your sessions.</p>
    </ManagementDialog>
  </>

  if (mobileOpen) return <Dialog.Root open onOpenChange={open => { if (!open) onCloseMobile() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="sidebar-scrim" />
      <Dialog.Content className="sidebar mobile-sidebar" aria-describedby={undefined}
        onEscapeKeyDown={event => { if (search) { event.preventDefault(); setSearch("") } }}>
        <Dialog.Title className="sr-only">Navigation</Dialog.Title>
        {navigation}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
  return <aside className="sidebar" aria-label="Sidebar">
    {navigation}
  </aside>
}

function OrganizeDialog({ action, folders, entity = "folder", onClose, onSaved }: {
  action: OrganizationAction; folders: SessionFolder[]; entity?: "folder" | "project"; onClose(): void; onSaved(): Promise<void>
}) {
  const [name, setName] = React.useState("folder" in action ? action.folder.name :
    action.kind === "Rename session" ? action.session.title : "")
  const current = action.kind === "Move to folder" ? action.session.folderId : null
  const [destination, setDestination] = React.useState(current ?? (folders.length ? "" : "new"))
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const deleting = action.kind === "Delete folder"
  const moving = action.kind === "Move to folder"
  const needsName = !deleting && (!moving || destination === "new")
  const disabled = busy || (needsName ? !name.trim() : moving && destination === (current ?? ""))
  const label = entity === "project" ? "project" : "folder"
  const Label = entity === "project" ? "Project" : "Folder"
  const dialogTitle = action.kind === "Rename session"
    ? (entity === "project" ? "Rename task" : "Rename session")
    : action.kind.replace("folder", label)

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (disabled) return
    setBusy(true)
    setError("")
    try {
      switch (action.kind) {
        case "New folder":
        case "Rename folder":
          await api.saveFolder(name.trim(), "folder" in action ? action.folder.id : undefined)
          break
        case "Delete folder":
          await api.deleteFolder(action.folder.id)
          break
        case "Rename session":
          await api.editSession(action.session.id, { title: name.trim() })
          break
        case "Move to folder": {
          let folderId = destination || null
          if (destination === "new") {
            folderId = (await api.saveFolder(name.trim())).folder.id
            setDestination(folderId)
            await onSaved()
          }
          await api.editSession(action.session.id, { folderId })
          break
        }
      }
      await onSaved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t save changes. Try again.")
      setBusy(false)
    }
  }

  return <ManagementDialog open title={dialogTitle} onOpenChange={open => { if (!open && !busy) onClose() }}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button form="organize-session" type="submit" variant={deleting ? "destructive" : "default"} disabled={disabled}>
        {busy ? "Saving…" : deleting ? `Delete ${label}` : moving ? "Move" : action.kind === "New folder" ? "Create" : "Save"}
      </Button>
    </>}>
    <form id="organize-session" onSubmit={save}>
      {deleting && <p>Delete “{action.folder.name}”? Its tasks will remain in your board and session list.</p>}
      {moving && <Field label="Destination">
        <select className="management-input" value={destination} disabled={busy} onChange={event => setDestination(event.target.value)}>
          <option value="">No {label}</option>
          {folders.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
          <option value="new">New {label}…</option>
        </select>
      </Field>}
      {needsName && <Field label={action.kind === "Rename session" ? (entity === "project" ? "Task name" : "Session name") : `${Label} name`}>
        <input autoFocus onFocus={event => event.target.select()} value={name} disabled={busy}
          maxLength={action.kind === "Rename session" ? 200 : 80} onChange={event => setName(event.target.value)} />
      </Field>}
      {error && <p role="alert">{error}</p>}
    </form>
  </ManagementDialog>
}
