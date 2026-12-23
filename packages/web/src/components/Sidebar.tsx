import React from "react"
import { Link } from "react-router"
import { Dialog, DropdownMenu, Tooltip } from "radix-ui"
import {
  PanelsTopLeft, Bot, Columns3, FolderPlus, House, LogOut, Moon, Search, Server, Settings as SettingsIcon, SlidersHorizontal, SquarePen, Sun,
} from "lucide-react"
import type { Session, SessionFolder } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Initials, MoyaiBrand, SidebarLogo } from "../brand"
import { api } from "../v2-api"
import type { GatewayAccount } from "./GatewaySignIn"
import { currentAppearance, setAppearance, subscribeAppearance } from "../appearance"
import { Field, ManagementDialog } from "./ManagementUI"
import { filterableRows, filterHistoryRows, historyRows, SessionHistory, useMinuteClock, type OrganizationAction } from "./SessionHistory"
import { useSessionFilter } from "./SessionFilter"
import { UnopenedSessions } from "../desktop"
import { BoardSidebarContent } from "./KanbanBoard"
import { boardTasks, resolveBoardScope, summarizeBoard, type BoardScope } from "./kanbanState"
import { BotSidebar } from "./BotsPanel"
import { SlackSessions } from "./SlackThread"
import { SlackSyncDialog } from "./SlackSyncDialog"
import { appRouteUrl, type NavTab } from "../appRoute"
import { ConnectorIcon } from "./Mention"
import { useMcpCatalog } from "./useMcpCatalog"
import "./sidebar.css"

const destinations = [
  ["sessions", "Sessions", House],
  ["board", "Board", Columns3],
  ["bots", "All Bots", Bot],
  ["artifacts", "Artifacts", PanelsTopLeft],
] as const

interface SidebarProps {
  account?: GatewayAccount
  collapsed: boolean
  onToggle: () => void
  mobileOpen: boolean
  onCloseMobile: () => void
  activeTab: NavTab
  onSelectTab: (tab: NavTab) => void
  onOpenSlackConnection: (workspace: boolean) => void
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

function AccountMenu({ account, onOpenSettings }: { account: GatewayAccount; onOpenSettings: () => void }) {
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
          <DropdownMenu.Item onSelect={onOpenSettings}><SettingsIcon size={16} />Settings</DropdownMenu.Item>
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

function McpMenuItems() {
  const { data, error, refresh } = useMcpCatalog(api.listGatewayMcps, undefined)
  const mcpUrl = (q = "") => appRouteUrl({ tab: "customizations", section: "mcp", q })
  return <>
    <DropdownMenu.Label className="filter-menu-label">Your MCPs</DropdownMenu.Label>
    {error ? <>
      <p role="alert">Couldn’t load MCPs.</p>
      <DropdownMenu.Item onSelect={event => { event.preventDefault(); refresh() }}>Retry</DropdownMenu.Item>
    </> : !data ? <p role="status">Loading MCPs…</p>
      : !data.mcps.length ? <p role="status">No MCPs available to this account.</p>
      : data.mcps.map(server => <DropdownMenu.Item key={server.id} asChild textValue={server.name}>
        <Link to={mcpUrl(server.name)}>
          <span aria-hidden><ConnectorIcon name={server.name} logoUrl={server.logoUrl} icon={server.icon} /></span>
          <span className="mcp-name" title={server.name}>{server.name}</span>
          {server.needsOAuthClient ? <small>Setup needed</small>
            : server.authStatus === "expired" ? <small>Reconnect</small>
            : (server.userConnection === "needed" || server.authStatus === "needs_auth") && <small>Connect</small>}
        </Link>
      </DropdownMenu.Item>)}
    <DropdownMenu.Separator className="filter-menu-separator" />
    <DropdownMenu.Item asChild><Link to={mcpUrl()}><SlidersHorizontal size={16} />Manage MCPs</Link></DropdownMenu.Item>
  </>
}

function McpMenu() {
  const [open, setOpen] = React.useState(false)
  return <DropdownMenu.Root open={open} onOpenChange={setOpen}>
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <DropdownMenu.Trigger className="rail-button" aria-label="MCPs"><Server size={18} /></DropdownMenu.Trigger>
      </Tooltip.Trigger>
      {!open && <Tooltip.Portal><Tooltip.Content className="rail-tooltip" side="right" sideOffset={8}>MCPs</Tooltip.Content></Tooltip.Portal>}
    </Tooltip.Root>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="menu mcp-menu" side="right" align="start" sideOffset={8} collisionPadding={8}>
        <McpMenuItems />
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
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

export function SidebarPane({ title, className, style, header, children }: {
  title: string; className: string; style?: React.CSSProperties; header?: React.ReactNode; children: React.ReactNode
}) {
  return <nav aria-label={title} className={`sidebar-pane ${className}`} style={style}>
    {header && <header>{header}</header>}
    {children}
  </nav>
}

// A session whose sidebar is its bot's pane instead of the general session list:
// bot chats, bot tasks, and parentless bot-attributed sessions (e.g. Slack threads).
export function showsBotPane(session: Session): boolean {
  return Boolean(session.botId && (session.isBotChat || session.taskKey || !session.parentSessionId))
}

export function Sidebar({
  account, collapsed, onToggle, mobileOpen, onCloseMobile, activeTab, onSelectTab, onOpenSlackConnection,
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
  const unopened = React.useContext(UnopenedSessions)
  // The minute is a dependency because a result ages out of Active, and out of the filter, as time passes.
  const minute = useMinuteClock()
  const filterable = React.useMemo(() => filterableRows(rows, folders, unopened), [rows, folders, unopened, minute])
  const filter = useSessionFilter(filterable, { id: account?.teamId ?? null, name: account?.teamAlias })
  const boardSummary = React.useMemo(
    () => summarizeBoard(boardTasks(sessions, folders, slack), folders),
    [sessions, folders, slack],
  )
  const resolvedBoardScope = React.useMemo(() => resolveBoardScope(boardScope, folders), [boardScope, folders])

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
  const botChat = activeTab === "sessions" && selected && showsBotPane(selected) ? selected : null
  const showList = (mobileOpen && activeTab !== "board") || (activeTab === "sessions" && !collapsed)
  const showBoardPane = activeTab === "board" && (mobileOpen || !collapsed)
  const canTogglePane = activeTab === "sessions" || activeTab === "board" || activeTab === "settings"
  // The mobile sidebar stretches panes to full width; the saved width only applies to the desktop layout.
  const paneStyle = !mobileOpen && paneWidth ? { width: paneWidth } : undefined
  const navigation = <>
    <Tooltip.Provider delayDuration={260}>
      <div className="sidebar-rail">
        <div className="sidebar-brand-row">
          {mobileOpen ? <SidebarLogo expanded onToggle={onCloseMobile} />
            : canTogglePane ? <SidebarLogo compact expanded={!collapsed} onToggle={onToggle} />
            : <MoyaiBrand compact onClick={() => open(null)} />}
        </div>
        <nav aria-label="Main navigation">
          {destinations.map(([id, label, Icon]) => (id !== "artifacts" || account?.personalGateway || (account?.mode === "accounts" && account.gatewaySignIn)) &&
            <RailButton key={id} label={label} active={(botChat ? "bots" : activeTab) === id}
              onClick={() => {
                if (id === "sessions") return open(null)
                onSelectTab(id)
              }}>
              <Icon size={18} />
            </RailButton>)}
          {!mobileOpen && <McpMenu key={account?.id} />}
        </nav>
        <footer>
          <AppearanceButton />
          <RailButton label="Customizations" active={activeTab === "customizations"} onClick={() => onSelectTab("customizations")}>
            <SlidersHorizontal size={18} />
          </RailButton>
          {account && <RailButton label="Settings" active={activeTab === "settings"} onClick={() => onSelectTab("settings")}>
            <SettingsIcon size={18} />
          </RailButton>}
          {account && <AccountMenu account={account} onOpenSettings={() => onSelectTab("settings")} />}
        </footer>
      </div>
    </Tooltip.Provider>
    {showBoardPane && <SidebarPane title="Board" className="board-sidebar" style={paneStyle} header={!mobileOpen && <h2>Board</h2>}>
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
      <BotSidebar current={botChat} sessions={sessions} accountId={account?.id} toolsEnabled={account?.skillsEnabled} onOpenSession={open} onManage={() => onSelectTab("bots")} />
    </SidebarPane>}
    {showList && !botChat && <SidebarPane title="Sessions" className="recent-sessions" style={paneStyle}
      header={<div className="recent-sessions-toolbar"><button className="sidebar-link" onClick={() => open(null)}
        aria-current={activeTab === "sessions" && !activeSessionId ? "page" : undefined}>
        <SquarePen size={14} />New session
      </button>
      <button className="new-folder" title="New project" aria-label="New project" onClick={() => setAction({ kind: "New project" })}>
        <FolderPlus size={16} />
      </button></div>}>
      <div className="sidebar-search-row"><label className="sidebar-link sidebar-search">
        <Search size={14} />
        <input type="search" aria-label="Search sessions" placeholder="Search sessions" value={search}
          onChange={event => setSearch(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === "Enter" && results.length) open(results[0].session.id)
          }} />
      </label>
      {/* Search looks through everything, so the filter steps aside while it is in use. */}
      {!term && filter?.label && <span className="session-filter-label">{filter.label}</span>}
      {!term && filter?.menu}</div>
      <div className="session-list">
        {!results.length && <p role="status">{term ? "No matching sessions" : "No sessions yet"}</p>}
        {!term && filter?.label && !filterable.some(filter.matches) && <p role="status">Nothing in Active or Recent matches this filter.{" "}
          <button className="session-filter-clear" onClick={filter.onClear}>Clear filter</button></p>}
        <SessionHistory folders={folders} onAction={setAction} key={term ? "search" : "recent"} rows={results} flat={Boolean(term)} matches={filter?.matches}
          selected={activeTab === "sessions" ? activeSessionId : null} onOpen={open} onDelete={setDeleting}
          onTogglePin={session => void onTogglePinSession(session)} />
      </div>
    </SidebarPane>}
    {(showList || showBoardPane) && !mobileOpen && <PaneResizer width={paneWidth} onResize={resizePane} />}
    {activeAction?.kind === "Sync with Slack"
      ? <SlackSyncDialog key={activeAction.session.id} sessionId={activeAction.session.id} onClose={clearAction}
        onSetup={workspace => { clearAction(); onOpenSlackConnection(workspace) }} />
      : activeAction && <OrganizeDialog action={activeAction} folders={folders} onClose={clearAction}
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

function OrganizeDialog({ action, folders, onClose, onSaved }: {
  action: OrganizationAction; folders: SessionFolder[]; onClose(): void; onSaved(): Promise<void>
}) {
  const [name, setName] = React.useState("folder" in action ? action.folder.name :
    action.kind === "Rename session" ? action.session.title : "")
  const current = action.kind === "Move to project" ? action.session.folderId : null
  const [destination, setDestination] = React.useState(current ?? (folders.length ? "" : "new"))
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const deleting = action.kind === "Delete project"
  const moving = action.kind === "Move to project"
  const needsName = !deleting && (!moving || destination === "new")
  const disabled = busy || (needsName ? !name.trim() : moving && destination === (current ?? ""))

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (disabled) return
    setBusy(true)
    setError("")
    try {
      switch (action.kind) {
        case "New project":
        case "Rename project":
          await api.saveFolder(name.trim(), "folder" in action ? action.folder.id : undefined)
          break
        case "Delete project":
          await api.deleteFolder(action.folder.id)
          break
        case "Rename session":
          await api.editSession(action.session.id, { title: name.trim() })
          break
        case "Move to project": {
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

  return <ManagementDialog open title={action.kind} onOpenChange={open => { if (!open && !busy) onClose() }}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button form="organize-session" type="submit" variant={deleting ? "destructive" : "default"} disabled={disabled}>
        {busy ? "Saving…" : deleting ? "Delete project" : moving ? "Move" : action.kind === "New project" ? "Create" : "Save"}
      </Button>
    </>}>
    <form id="organize-session" className="management-form" onSubmit={save}>
      {deleting && <p>Delete “{action.folder.name}”? Its sessions won’t be deleted.</p>}
      {moving && <Field label="Project">
        <select className="management-input" value={destination} disabled={busy} onChange={event => setDestination(event.target.value)}>
          <option value="">No project</option>
          {folders.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
          <option value="new">New project…</option>
        </select>
      </Field>}
      {needsName && <Field label={action.kind === "Rename session" ? "Session name" : "Project name"}>
        <input autoFocus onFocus={event => event.target.select()} value={name} disabled={busy}
          maxLength={action.kind === "Rename session" ? 200 : 80} onChange={event => setName(event.target.value)} />
      </Field>}
      {error && <p role="alert">{error}</p>}
    </form>
  </ManagementDialog>
}
