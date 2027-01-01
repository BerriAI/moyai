import React from "react"
import { useQuery } from "@tanstack/react-query"
import { Dialog, DropdownMenu, Tooltip } from "radix-ui"
import {
  Bot, CalendarClock, Check, Columns3, FolderPlus, House, LogOut, Maximize2, Moon, Search, Settings as SettingsIcon, SlidersHorizontal, SquarePen, Sun,
} from "lucide-react"
import type { Session, SessionFolder } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { MoyaiBrand, SidebarLogo } from "../brand"
import { api } from "../v2-api"
import { AccountAvatar } from "./AccountAvatar"
import type { GatewayAccount } from "./GatewaySignIn"
import { currentAppearance, setAppearance, subscribeAppearance } from "../appearance"
import { Field, ManagementDialog } from "./ManagementUI"
import { setSidebarOpen } from "../sidebarOpenState"
import { useSidebarScroll } from "../sidebarScrollState"
import { botSession, botSessions, filterableRows, filterHistoryRows, historyRows, holdClock, needsYou, personalSessions, PHONE_FIRST_ROWS, SessionHistory, sessionBotId, useMinuteClock, workingFamilies, type OrganizationAction } from "./SessionHistory"
import { shippedThisWeek } from "./pullRequestState"
import { useSessionFilter } from "./SessionFilter"
import { usePhone } from "../phone"
import { closeMobileMenu, useMobileMenu } from "../mobileMenu"
import { BotSidebar } from "./BotsPanel"
import { botState } from "./botWorkState"
import { SlackSessions } from "./SlackThread"
import { SlackSyncDialog } from "./SlackSyncDialog"
import type { NavTab } from "../appRoute"
import "./sidebar.css"

/* Holds the shared minute clock while the pointer is over the list, so rows don't relabel or regroup mid-click.
   The hold lives with the list itself: swapping the list out (bot pane, collapse) releases it even without a leave event. */
function SessionList({ scrollKey, children }: { scrollKey?: string; children: React.ReactNode }) {
  const release = React.useRef<(() => void) | null>(null)
  React.useEffect(() => () => { release.current?.(); release.current = null }, [])
  return <div className="session-list" ref={useSidebarScroll(scrollKey)}
    onPointerEnter={() => { release.current ??= holdClock() }}
    onPointerLeave={() => { release.current?.(); release.current = null }}>
    {children}
  </div>
}

/* A modal turns pointer events off on body, and every element inherits that, so opening the phone menu over a long
   transcript restyled all of it, and closing the menu did so again. The page keeps its own value while the menu is
   open. The scrim covers the page, so nothing behind the menu can be tapped. */
function PageBehindMenu() {
  React.useLayoutEffect(() => { document.getElementById("root")?.classList.add("behind-menu") }, [])
  // A passive cleanup runs after the dialog's own, which puts body back first, so the page does not inherit the change on the way out.
  React.useEffect(() => () => document.getElementById("root")?.classList.remove("behind-menu"), [])
  return null
}

/* The full-screen sessions view is the docked list expanded; its Dock button comes back. The docked list keeps a single labeled action (New session), so Expand is icon-only. */
function ExpandToggle({ onExpand }: { onExpand: () => void }) {
  return <button type="button" className="new-folder" onClick={onExpand}
    title="Expand sessions to full screen" aria-label="Expand sessions to full screen">
    <Maximize2 size={16} aria-hidden />
  </button>
}

const destinations = [
  ["bots", "Bots", Bot],
  ["automations", "Automations", CalendarClock],
] as const

interface SidebarProps {
  account?: GatewayAccount
  collapsed: boolean
  onToggle: () => void
  activeTab: NavTab
  onSelectTab: (tab: NavTab) => void
  onOpenSlackConnection: (workspace: boolean) => void
  folders: SessionFolder[]
  onOrganized(): Promise<void>
  sessions: Session[]
  activeSessionId: string | null
  onSelectSession: (id: string | null) => void
  onOpenBotSession: (id: string, draft?: string) => void
  onDeleteSession: (id: string) => Promise<void>
  onTogglePinSession: (session: Session) => Promise<void>
  onAcknowledgeSessions: (sessions: Session[]) => Promise<void>
  onMoveSessionToFolder: (sessionId: string, folderId: string | null) => Promise<void>
  externalAction?: OrganizationAction
  onExternalActionHandled?: () => void
  externalDeleting?: Session
  onExternalDeletingHandled?: () => void
}

// Settings needs an account, so without one the rail keeps the only way to change the theme.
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
        <AccountAvatar name={account.name} />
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

function RailButton({ label, active, attention, onClick, children }: {
  label: string; active?: boolean; attention?: boolean; onClick: () => void; children: React.ReactNode
}) {
  return <Tooltip.Root>
    <Tooltip.Trigger asChild>
      <button className="rail-button" onClick={onClick} aria-label={attention ? `${label}, needs you` : label} aria-current={active ? "page" : undefined}>
        {children}<span>{label}</span>{attention && <i className="rail-attention" aria-hidden />}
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

export function SidebarPane({ title, className, style, header, children }: {
  title: string; className: string; style?: React.CSSProperties; header?: React.ReactNode; children: React.ReactNode
}) {
  return <nav aria-label={title} className={`sidebar-pane ${className}`} style={style}>
    {header && <header>{header}</header>}
    {children}
  </nav>
}

/** Bot sessions listed before "Show all". */
const botSessionsShown = 30

export function Sidebar({
  account, collapsed, onToggle, activeTab, onSelectTab, onOpenSlackConnection,
  folders, onOrganized, sessions, activeSessionId, onSelectSession, onOpenBotSession, onDeleteSession, onTogglePinSession, onAcknowledgeSessions,
  onMoveSessionToFolder,
  externalAction, onExternalActionHandled, externalDeleting, onExternalDeletingHandled,
}: SidebarProps) {
  const [search, setSearch] = React.useState("")
  const mobileScroll = React.useRef<HTMLDivElement>(null)
  const phone = usePhone()
  // The group is the one the phone menu scrolls to as it opens.
  const { open: mobileOpen, group: mobileGroup } = useMobileMenu()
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
  // Bots and their work live under Bots, never in this list.
  const personal = React.useMemo(() => personalSessions(sessions), [sessions])
  const botAsking = React.useMemo(() => [...new Set(sessions.flatMap(session => sessionBotId(session, sessions) ?? []))]
    .some(id => botState(id, sessions) === "Needs you"), [sessions])
  const [allBotSessions, setAllBotSessions] = React.useState(false)
  const rows = React.useMemo(() => historyRows(personal, slack), [personal, slack])
  // The minute clock rolls the week over on Monday without a reload.
  const shipped = shippedThisWeek(personal, new Date(useMinuteClock()))
  const results = filterHistoryRows(rows, term)
  // Shares the Automations page's cache, so a rename there shows here.
  const automations = useQuery({
    queryKey: ["automations"], queryFn: ({ signal }) => api.listAutomations(signal), enabled: rows.some(row => row.session.automationId),
  })
  const automationNames = React.useMemo(() => new Map(automations.data?.automations.map(item => [item.id, item.name])), [automations.data])
  const filterable = React.useMemo(() => filterableRows(rows, folders), [rows, folders])
  const filter = useSessionFilter(filterable, { id: account?.teamId ?? null, name: account?.teamAlias }, folders)

  // Home's links ask for a group by name, so an earlier search or filter must not hide it.
  const [wasOpen, setWasOpen] = React.useState(mobileOpen)
  // Running work can be pinned or in a closed project, so its link lists just those sessions.
  const [onlyWorking, setOnlyWorking] = React.useState(false)
  // An opening that asks for a group goes to that group and not to the place the menu was left at.
  const [atGroup, setAtGroup] = React.useState(false)
  if (mobileOpen !== wasOpen) {
    setWasOpen(mobileOpen)
    setAtGroup(mobileOpen && Boolean(mobileGroup))
    setOnlyWorking(mobileOpen && mobileGroup === "Working")
    if (mobileOpen && mobileGroup) { setSearch(""); filter?.onClear() }
  }
  const running = onlyWorking && !term ? workingFamilies(rows).flat() : undefined
  // A Home link asks for a group by name, so it opens even if it was closed by hand earlier.
  // The working link lists running work that is pinned under Pinned, so that opens with it.
  React.useEffect(() => {
    if (!mobileOpen || !mobileGroup) return
    for (const label of mobileGroup === "Working" ? ["Working", "Pinned"] : [mobileGroup]) setSidebarOpen(`group:${label}`, true)
  }, [mobileOpen, mobileGroup])

  function open(id: string | null) {
    setSearch("")
    onSelectSession(id)
  }

  // Setting or clearing the default project is a one-click toggle in each project's menu.
  const [folderError, setFolderError] = React.useState("")
  async function toggleDefaultFolder(folder: SessionFolder) {
    setFolderError("")
    try {
      await api.setDefaultFolder(folder.id, !folder.isDefault)
      await onOrganized()
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : "Couldn’t change the default project. Try again.")
    }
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
  const botChat = activeTab === "sessions" ? botSession(selected, personal) : null
  // On a phone the whole menu scrolls as one. It comes back where it was left, unless this opening asks for a group.
  // Search results (sessions or bots) and the running-only list are other lists, so they neither move that place nor start from it.
  const [botSearching, setBotSearching] = React.useState(false)
  // The group has been shown by the time a search starts, so clearing that search returns to where the menu was before it.
  // The running-only list never had a place of its own, so a search over it leaves Show all where it is.
  if (atGroup && !onlyWorking && (term || botSearching)) setAtGroup(false)
  const rememberMobileScroll = useSidebarScroll(term || onlyWorking || botSearching ? undefined : botChat ? "menu:bots" : "menu", !atGroup)
  const mobileScrollRef = React.useCallback((node: HTMLDivElement | null) => {
    mobileScroll.current = node
    const forget = rememberMobileScroll(node)
    return () => { mobileScroll.current = null; forget?.() }
  }, [rememberMobileScroll])
  const botId = botChat ? sessionBotId(botChat, sessions) : undefined
  const botRows = historyRows(botSessions(botId, sessions), slack).map(row => ({ ...row, title: row.title.replace(/^\[Auto\] /, "") })).sort((a, b) => b.session.lastActiveAt.localeCompare(a.session.lastActiveAt))
  const openRow = botRows.findIndex(row => row.session.id === activeSessionId)
  const showList = activeTab === "sessions" && !collapsed
  // The full-screen board has no side pane, so it offers nothing to collapse; its Dock button is the way back.
  const canTogglePane = activeTab === "sessions" || activeTab === "settings"
  const paneStyle = paneWidth ? { width: paneWidth } : undefined
  const place = (label: string, Icon: typeof Bot, active: boolean, onClick: () => void, attention = false) =>
    <button key={label} type="button" onClick={onClick} aria-label={attention ? `${label}, needs you` : undefined} aria-current={active ? "page" : undefined}><Icon size={20} aria-hidden />{label}{attention && <i className="rail-attention" aria-hidden />}</button>
  const searchRow = <div className="sidebar-search-row">
    <label className="sidebar-link sidebar-search">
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
    {!term && filter?.menu}
  </div>
  const sessionList = <>
    {folderError && <p role="alert">{folderError}</p>}
    {/* A quiet running total, drawn from the sessions already listed. It steps aside for a search or the running-only list. */}
    {!phone && !term && !running && shipped > 0 && <p className="sidebar-shipped" title="Merged pull requests from sessions you started since Monday">
      <Check size={12} aria-hidden />Shipped this week · {shipped} {shipped === 1 ? "PR" : "PRs"}</p>}
    <SessionList scrollKey={phone || term ? undefined : "sessions"}>
      {running && <p role="status">{running.length ? "Showing running sessions." : "Nothing is running now."}{" "}
        <button className="session-filter-clear" onClick={() => setOnlyWorking(false)}>Show all</button></p>}
      {!results.length && <p role="status">{term ? "No matching sessions" : "No sessions yet"}</p>}
      {/* The notice tracks what the list displays: the project facet narrows rows first (promoting children
          whose parent it removed), then matching family heads or a remaining pinned row count as shown. */}
      {!term && filter?.label && (() => {
        const visible = filter.inProject ? rows.filter(filter.inProject) : rows
        return !filterableRows(visible, filter.folders).some(filter.matches) && !visible.some(row => row.session.pinned && !needsYou(row.session))
      })() && <p role="status">Nothing matches this filter.{" "}
        <button className="session-filter-clear" onClick={filter.onClear}>Clear filter</button></p>}
      {/* The default "Anyone · Anywhere" choice has an empty label and narrows nothing, so it must not count as filtering. */}
      <SessionHistory folders={running ? [] : filter?.folders ?? folders} onAction={setAction} key={term ? "search" : "recent"} rows={running ?? results} flat={Boolean(term)} automationNames={automationNames}
        // A Home link scrolls to its group as the menu opens, so rows that arrived later above the group would move it.
        firstRows={mobileOpen && !atGroup ? PHONE_FIRST_ROWS : undefined}
        matches={filter?.label ? filter.matches : undefined}
        inProject={filter?.label ? filter.inProject : undefined} openFolder={filter?.label ? filter.projectId : undefined}
        selected={activeTab === "sessions" ? activeSessionId : null} onOpen={open} onDelete={setDeleting}
        onTogglePin={session => void onTogglePinSession(session)}
        onAcknowledge={sessions => void onAcknowledgeSessions(sessions)}
        onToggleDefault={folder => void toggleDefaultFolder(folder)} />
    </SessionList>
  </>
  const shownBotRows = allBotSessions ? botRows : botRows.slice(0, Math.max(botSessionsShown, openRow + 1))
  const botPane = botChat && <BotSidebar botId={botId} inChat={botChat.isBotChat === true} sessions={sessions} accountId={account?.id}
    toolsEnabled={account?.skillsEnabled} onOpenSession={onOpenBotSession} onSearching={setBotSearching}>
    {!botRows.length ? <p role="status">None yet. Work this bot starts shows up here.</p> : <SessionList scrollKey={phone ? undefined : `bot:${botId}`}>
      <SessionHistory flat unlabeled folders={folders} rows={shownBotRows} selected={activeSessionId} onAction={setAction} onOpen={open} onDelete={setDeleting}
        onTogglePin={session => void onTogglePinSession(session)} onAcknowledge={sessions => void onAcknowledgeSessions(sessions)}
        onToggleDefault={folder => void toggleDefaultFolder(folder)} />
      {shownBotRows.length < botRows.length && <button className="session-filter-clear" onClick={() => setAllBotSessions(true)}>Show all {botRows.length}</button>}
    </SessionList>}
  </BotSidebar>
  // Keyed, so a dialog that is open keeps what was typed in it when the window crosses between phone and desktop width.
  const dialogs = <React.Fragment key="dialogs">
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
  </React.Fragment>
  const navigation = <>
    <Tooltip.Provider delayDuration={260}>
      <div className="sidebar-rail">
        <div className="sidebar-brand-row">
          {canTogglePane ? <SidebarLogo compact expanded={!collapsed} onToggle={onToggle} />
            : <MoyaiBrand compact onClick={() => open(null)} />}
        </div>
        <nav aria-label="Main navigation">
          <RailButton label="Sessions" active={activeTab === "sessions" && !botChat} onClick={() => open(null)}>
            <House size={18} />
          </RailButton>
          {destinations.map(([id, label, Icon]) =>
            <RailButton key={id} label={label} attention={id === "bots" && botAsking} active={(botChat ? "bots" : activeTab) === id}
              onClick={() => onSelectTab(id)}>
              <Icon size={18} />
            </RailButton>)}
        </nav>
        <footer>
          {!account && <AppearanceButton />}
          <RailButton label="Customizations" active={activeTab === "customizations"} onClick={() => onSelectTab("customizations")}>
            <SlidersHorizontal size={18} />
          </RailButton>
          {account && <AccountMenu account={account} onOpenSettings={() => onSelectTab("settings")} />}
        </footer>
      </div>
    </Tooltip.Provider>
    {/* Full screen has no side pane: the board's own project select and filters cover scoping, so the width goes to cards. */}
    {showList && botChat && <SidebarPane title="Bots" className="bot-sidebar" style={paneStyle}>
      {botPane}
    </SidebarPane>}
    {showList && !botChat && <SidebarPane title="Sessions" className="recent-sessions" style={paneStyle}
      header={<div className="recent-sessions-toolbar">
      <button className="sidebar-link" onClick={() => open(null)}
        aria-current={activeTab === "sessions" && !activeSessionId ? "page" : undefined}>
        <SquarePen size={14} />New session
      </button>
      <button className="new-folder" title="New project" aria-label="New project" onClick={() => setAction({ kind: "New project" })}>
        <FolderPlus size={16} />
      </button>
      <ExpandToggle onExpand={() => onSelectTab("board")} /></div>}>
      {searchRow}
      {sessionList}
    </SidebarPane>}
    {showList && <PaneResizer width={paneWidth} onResize={resizePane} />}
    {dialogs}
  </>

  // The closed menu shows nothing on a phone, so it must not keep every session drawn behind the page.
  if (phone && !mobileOpen) return <aside className="sidebar" aria-label="Sidebar"><>{dialogs}</></aside>
  if (mobileOpen) return <Dialog.Root open onOpenChange={open => { if (!open) closeMobileMenu() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="sidebar-scrim" />
      <Dialog.Content className="sidebar mobile-sidebar" aria-describedby={undefined}
        onOpenAutoFocus={event => {
          // Focusing the search field would raise the keyboard over the menu.
          event.preventDefault()
          const scroll = mobileScroll.current
          scroll?.focus()
          const group = mobileGroup && scroll?.querySelector(onlyWorking ? ".recent-sessions" : `[data-group="${mobileGroup}"]`)
          if (scroll && group) scroll.scrollTop = group.getBoundingClientRect().top - scroll.getBoundingClientRect().top
        }}
        onEscapeKeyDown={event => { if (search) { event.preventDefault(); setSearch("") } }}>
        <PageBehindMenu />
        <Dialog.Title className="sr-only">Navigation</Dialog.Title>
        <div className="mobile-sidebar-head"><SidebarLogo expanded onToggle={closeMobileMenu} /></div>
        <div className="mobile-sidebar-scroll" tabIndex={-1} ref={mobileScrollRef}>
          {!botChat && searchRow}
          {!term && <nav aria-label="Main navigation" className="mobile-places">
            {place("New session", SquarePen, activeTab === "sessions" && !activeSessionId, () => open(null))}
            {place("Bots", Bot, (botChat ? "bots" : activeTab) === "bots", () => onSelectTab("bots"), botAsking)}
            {place("Automations", CalendarClock, activeTab === "automations", () => onSelectTab("automations"))}
            {place("Board", Columns3, activeTab === "board", () => onSelectTab("board"))}
            {place("Customizations", SlidersHorizontal, activeTab === "customizations", () => onSelectTab("customizations"))}
          </nav>}
          {botChat ? <div className="bot-sidebar">{botPane}</div> : <nav aria-label="Sessions" className="recent-sessions">{sessionList}</nav>}
        </div>
        <Tooltip.Provider><footer className="mobile-sidebar-foot">
          {account ? <>
            <AccountMenu account={account} onOpenSettings={() => onSelectTab("settings")} />
            <button type="button" aria-label="Settings" onClick={() => onSelectTab("settings")}><span>{account.name}</span><SettingsIcon size={20} aria-hidden /></button>
          </> : <AppearanceButton />}
        </footer></Tooltip.Provider>
        {dialogs}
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
