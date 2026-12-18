import React from "react"
import { Dialog, DropdownMenu, Tooltip } from "radix-ui"
import {
  Bot, BookOpen, Clock3, House, LogOut, Moon, Plug, Search, Settings as SettingsIcon, SquarePen, Sun, Target, Trash2,
} from "lucide-react"
import type { Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Initials, MoyaiBrand, SidebarToggle } from "../brand"
import { api } from "../v2-api"
import type { GatewayAccount } from "./GatewaySignIn"
import { currentAppearance, setAppearance, subscribeAppearance } from "../appearance"
import { ManagementDialog } from "./ManagementUI"
import { filterHistoryRows, goalSessions, goalStateLabel, historyRows, SessionHistory } from "./SessionHistory"
import { BotSidebar } from "./BotsPanel"
import { SlackSessions } from "./SlackThread"
import "./sidebar.css"

const destinations = [
  ["sessions", "Home", House],
  ["bots", "Bots", Bot],
  ["automations", "Automations", Clock3],
  ["skills", "Skills", BookOpen],
  ["integrations", "Integrations", Plug],
] as const

export type NavTab = "sessions" | "settings" | typeof destinations[number][0]

interface SidebarProps {
  account?: GatewayAccount
  collapsed: boolean
  onToggle: () => void
  mobileOpen: boolean
  onCloseMobile: () => void
  activeTab: NavTab
  onSelectTab: (tab: NavTab) => void
  sessions: Session[]
  activeSessionId: string | null
  onSelectSession: (id: string | null) => void
  onDeleteSession: (id: string) => Promise<void>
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

export function SidebarPane({ title, className, onCollapse, header, children }: {
  title: string; className: string; onCollapse?: () => void; header?: React.ReactNode; children: React.ReactNode
}) {
  return <nav aria-label={title} className={`sidebar-pane ${className}`}>
    {(header || onCollapse) && <header>
      {header || <h2>{title}</h2>}
      {onCollapse && <SidebarToggle collapsed={false} onToggle={onCollapse} />}
    </header>}
    {children}
  </nav>
}

export function Sidebar({
  account, collapsed, onToggle, mobileOpen, onCloseMobile, activeTab, onSelectTab,
  sessions, activeSessionId, onSelectSession, onDeleteSession,
}: SidebarProps) {
  const [search, setSearch] = React.useState("")
  const slack = React.useContext(SlackSessions)
  const [deleting, setDeleting] = React.useState<Session>()
  const [busy, setBusy] = React.useState(false)
  const term = search.trim().toLowerCase()
  const rows = React.useMemo(() => historyRows(sessions, slack), [sessions, slack])
  const results = filterHistoryRows(rows, term)
  const goals = React.useMemo(() => goalSessions(sessions), [sessions])

  function open(id: string | null) {
    setSearch("")
    onSelectSession(id)
    onSelectTab("sessions")
  }

  async function remove() {
    if (!deleting || busy) return
    setBusy(true)
    try { await onDeleteSession(deleting.id) }
    finally { setBusy(false); setDeleting(undefined) }
  }

  const selected = sessions.find(item => item.id === activeSessionId)
  const botChat = activeTab === "sessions" && selected?.botId && (selected.isBotChat || selected.taskKey) ? selected : null
  const showList = mobileOpen || (activeTab === "sessions" && !collapsed)
  const navigation = <>
    <Tooltip.Provider delayDuration={260}>
      <div className="sidebar-rail">
        <div className="sidebar-brand-row">
          <MoyaiBrand compact={!mobileOpen} onClick={() => open(null)} />
          {mobileOpen && <SidebarToggle collapsed={false} onToggle={onCloseMobile} />}
        </div>
        <nav aria-label="Main navigation">
          {destinations.map(([id, label, Icon]) => (id !== "skills" || account?.skillsEnabled) &&
            <RailButton key={id} label={label} active={(botChat ? "bots" : activeTab) === id}
              onClick={() => {
                if (id === "sessions") return open(null)
                const recent = id === "bots" && sessions.find(session => session.isBotChat)
                if (recent) {
                  if (collapsed) onToggle()
                  return open(recent.id)
                }
                onSelectTab(id)
              }}>
              <Icon size={18} />
            </RailButton>)}
          {!mobileOpen && collapsed && (activeTab === "sessions" || activeTab === "settings") && <SidebarToggle collapsed onToggle={onToggle} />}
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
    {showList && botChat && <SidebarPane title="Bots" className="bot-sidebar">
      <BotSidebar current={botChat} sessions={sessions} onOpenSession={open} onManage={() => onSelectTab("bots")}
        collapse={!mobileOpen && <SidebarToggle collapsed={false} onToggle={onToggle} />} />
    </SidebarPane>}
    {showList && !botChat && <SidebarPane title="Sessions" className="recent-sessions" onCollapse={mobileOpen ? undefined : onToggle}
      header={<div className="recent-sessions-toolbar"><button className="sidebar-link" onClick={() => open(null)}
        aria-current={activeTab === "sessions" && !activeSessionId ? "page" : undefined}>
        <SquarePen size={14} />New session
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
            title={`${session.goal.objective} · ${goalStateLabel[state]} · ${session.goal.ticks}/${session.goal.maxTicks} turns`}>
            <Target size={13} aria-hidden />
            <span className="sidebar-goal-objective">{session.goal.objective}</span>
            <span className="sidebar-goal-meta">
              <span className="sidebar-goal-dot" aria-hidden />
              {state === "active" ? `${session.goal.ticks}/${session.goal.maxTicks}` : goalStateLabel[state]}
            </span>
          </button>
        })}
      </div>}
      <div className="session-list">
        {!results.length && <p role="status">{term ? "No matching sessions" : "No sessions yet"}</p>}
        <SessionHistory key={term ? "search" : "recent"} rows={results} flat={Boolean(term)}
          selected={activeTab === "sessions" ? activeSessionId : null} onOpen={open} onDelete={setDeleting} />
      </div>
    </SidebarPane>}
    <ManagementDialog open={!!deleting} onOpenChange={next => { if (!next && !busy) setDeleting(undefined) }}
      title="Delete session?" footer={<>
        <Button autoFocus variant="ghost" onClick={() => setDeleting(undefined)} disabled={busy}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>{busy ? "Deleting…" : "Delete session"}</Button>
      </>}>
      <p>“{deleting?.title}” will be removed from your sessions.</p>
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
