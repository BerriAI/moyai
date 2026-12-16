import React from "react"
import { Dialog, DropdownMenu, Tooltip } from "radix-ui"
import {
  Bot, BookOpen, ChevronDown, ChevronRight, Clock3, House, Link2, LogOut, Moon, Plug, Search, Settings as SettingsIcon, Slack, SquarePen, Sun, Trash2, Wrench,
} from "lucide-react"
import type { Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { Initials, MoyaiBrand, SidebarToggle } from "../brand"
import { api } from "../v2-api"
import type { GatewayAccount } from "./GatewaySignIn"
import { currentAppearance, setAppearance, subscribeAppearance } from "../appearance"
import { ManagementDialog } from "./ManagementUI"
import { SessionStatus, sessionStatus } from "./SessionStatus"
import { SlackSessions } from "./SlackThread"
import "./sidebar.css"

const destinations = [
  ["sessions", "Home", House],
  ["bots", "Bots", Bot],
  ["automations", "Automations", Clock3],
  ["skills", "Skills", BookOpen],
  ["harnesses", "Harnesses", Wrench],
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
            {account.name}{account.teamId && <small>{account.teamId}</small>}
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
  const [collapsedNodes, setCollapsedNodes] = React.useState<Record<string, boolean>>({})
  const slack = React.useContext(SlackSessions)
  const [deleting, setDeleting] = React.useState<Session>()
  const [busy, setBusy] = React.useState(false)
  const term = search.trim().toLowerCase()
  const results = sessions.filter(session => session.title.toLowerCase().includes(term))

  const treeRows = React.useMemo(() => {
    if (term) return results.map(session => ({ session, depth: 0, hasChildren: false }))
    const byId = new Map(results.map(s => [s.id, s]))
    const childrenMap = new Map<string, Session[]>()
    const roots: Session[] = []
    for (const s of results) {
      if (s.parentSessionId && byId.has(s.parentSessionId)) {
        const list = childrenMap.get(s.parentSessionId) ?? []
        list.push(s)
        childrenMap.set(s.parentSessionId, list)
      } else {
        roots.push(s)
      }
    }
    const out: Array<{ session: Session; depth: number; hasChildren: boolean }> = []
    const visit = (node: Session, depth: number) => {
      const kids = childrenMap.get(node.id) ?? []
      out.push({ session: node, depth, hasChildren: kids.length > 0 })
      if (!collapsedNodes[node.id]) {
        for (const kid of kids) visit(kid, depth + 1)
      }
    }
    for (const root of roots) visit(root, 0)
    return out
  }, [results, term, collapsedNodes])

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
            <RailButton key={id} label={label} active={activeTab === id}
              onClick={() => id === "sessions" ? open(null) : onSelectTab(id)}>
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
    {showList && <SidebarPane title="Sessions" className="recent-sessions" onCollapse={mobileOpen ? undefined : onToggle}
      header={<div className="recent-sessions-toolbar"><button className="sidebar-link" onClick={() => open(null)}
        aria-current={activeTab === "sessions" && !activeSessionId ? "page" : undefined}>
        <SquarePen size={16} />New session
      </button></div>}>
      <label className="sidebar-link sidebar-search">
        <Search size={17} />
        <input type="search" aria-label="Search sessions" placeholder="Search" value={search}
          onChange={event => setSearch(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === "Enter" && results.length) open(results[0].id)
          }} />
      </label>
      <div className="session-list">
        {!results.length && <p role="status">{term ? "No matching sessions" : "No sessions yet"}</p>}
        {treeRows.map(({ session, depth, hasChildren }) => (
          <div key={session.id} className="sidebar-session" style={depth > 0 ? { paddingLeft: `${Math.min(depth, 4) * 14}px` } : undefined}>
            {hasChildren && (
              <button
                type="button"
                className="sidebar-tree-toggle"
                aria-label={collapsedNodes[session.id] ? `Expand ${session.title}` : `Collapse ${session.title}`}
                onClick={() => setCollapsedNodes(prev => ({ ...prev, [session.id]: !prev[session.id] }))}
                style={{ background: "none", border: "none", padding: "0 2px", cursor: "pointer", display: "inline-flex", alignItems: "center", color: "inherit", opacity: 0.7 }}
              >
                {collapsedNodes[session.id] ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              </button>
            )}
            <button className="sidebar-session-link" onClick={() => open(session.id)}
              aria-current={activeTab === "sessions" && activeSessionId === session.id ? "page" : undefined}
              title={`${session.title} · ${sessionStatus[session.status]}`}>
              {slack.has(session.id) && <Slack size={15} aria-label="Slack" />}
              <span className="session-title">{slack.has(session.id) ? session.title.replace(/^Slack · /, "") : session.title}</span>
              {session.linkedFromSessionId && <Link2 size={13} aria-label="Linked session" />}
              <SessionStatus status={session.status} compact />
            </button>
            <button className="sidebar-session-delete" aria-label={`Delete session: ${session.title}`}
              onClick={() => setDeleting(session)}><Trash2 size={14} /></button>
          </div>
        ))}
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
