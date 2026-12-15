import React from "react"
import {
  Bot as BotIcon,
  ChevronDown,
  ChevronRight,
  Clock,
  Link2,
  LogOut,
  Home,
  Plus,
  Moon,
  Plug,
  Settings,
  Sliders,
  Sun,
  Trash2,
} from "lucide-react"
import type { Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { MoyaiBrand, SidebarToggle } from "../brand"
import { api } from "../v2-api"
import type { GatewayAccount } from "./GatewaySignIn"
import { currentAppearance, setAppearance } from "../appearance"
import "./sidebar.css"

export type NavTab = "sessions" | "bots" | "automations" | "harnesses" | "integrations" | "admin"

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
  onDeleteSession: (id: string) => void
}

const STATUS_COLOR: Record<string, string> = {
  running: "bg-emerald-400 animate-pulse",
  allocating: "bg-amber-400 animate-pulse",
  waiting_approval: "bg-amber-500",
  checkpointing: "bg-sky-400 animate-pulse",
  paused: "bg-zinc-500",
  idle: "bg-emerald-500/70",
  failed: "bg-red-500",
}

const STATUS_LABEL: Record<Session["status"], string> = {
  idle: "Ready",
  allocating: "Starting",
  running: "Running",
  waiting_approval: "Needs approval",
  checkpointing: "Saving checkpoint",
  paused: "Paused",
  failed: "Failed",
  archived: "Archived",
}

export function Sidebar({
  account,
  collapsed,
  onToggle,
  mobileOpen,
  onCloseMobile,
  activeTab,
  onSelectTab,
  sessions,
  activeSessionId,
  onSelectSession,
  onDeleteSession,
}: SidebarProps) {
  const [logoutFailed, setLogoutFailed] = React.useState(false)
  const [theme, setTheme] = React.useState(currentAppearance())
  const [collapsedNodes, setCollapsedNodes] = React.useState<Record<string, boolean>>({})
  const sidebarRef = React.useRef<HTMLElement>(null)

  const sessionIds = React.useMemo(() => new Set(sessions.map((s) => s.id)), [sessions])
  const childrenByParent = React.useMemo(() => {
    const map = new Map<string, Session[]>()
    for (const s of sessions) {
      if (s.parentSessionId && sessionIds.has(s.parentSessionId)) {
        const list = map.get(s.parentSessionId) ?? []
        list.push(s)
        map.set(s.parentSessionId, list)
      }
    }
    return map
  }, [sessions, sessionIds])
  const rootSessions = React.useMemo(
    () => sessions.filter((s) => !s.parentSessionId || !sessionIds.has(s.parentSessionId)),
    [sessions, sessionIds],
  )

  const renderSessionNode = (s: Session, depth: number): React.ReactNode => {
    const kids = childrenByParent.get(s.id) ?? []
    const isCollapsed = Boolean(collapsedNodes[s.id])
    return (
      <React.Fragment key={s.id}>
        <div
          className={`sidebar-session ${
            activeTab === "sessions" && activeSessionId === s.id ? "selected" : ""
          }`}
          style={{ paddingLeft: depth > 0 ? `${depth * 20 + 18}px` : undefined }}
        >
          {kids.length > 0 && (
            <button
              type="button"
              aria-label={isCollapsed ? `Expand children of ${s.title}` : `Collapse children of ${s.title}`}
              onClick={(e) => {
                e.stopPropagation()
                setCollapsedNodes((prev) => ({ ...prev, [s.id]: !prev[s.id] }))
              }}
              style={{
                position: "relative",
                zIndex: 2,
                flexShrink: 0,
                background: "none",
                border: "none",
                padding: "2px",
                cursor: "pointer",
                color: "inherit",
                display: "inline-flex",
                alignItems: "center",
              }}
            >
              {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            </button>
          )}
          <button
            type="button"
            className="sidebar-session-link"
            aria-current={activeTab === "sessions" && activeSessionId === s.id ? "page" : undefined}
            title={s.title}
            onClick={() => {
              onSelectTab("sessions")
              onSelectSession(s.id)
            }}
          >
            <span
              aria-hidden="true"
              className={`sidebar-status-dot ${STATUS_COLOR[s.status] ?? "bg-zinc-400"}`}
            />
            <span className="sidebar-session-copy">
              <span className="session-title">{s.title}</span>
              <span className="sidebar-session-status">{STATUS_LABEL[s.status]}</span>
            </span>
            {s.linkedFromSessionId && <Link2 size={11} aria-label="Linked session" />}
          </button>
          <button
            type="button"
            aria-label={`Delete session: ${s.title}`}
            onClick={() => onDeleteSession(s.id)}
            className="sidebar-session-delete"
          >
            <Trash2 size={12} />
          </button>
        </div>
        {!isCollapsed && kids.map((child) => renderSessionNode(child, depth + 1))}
      </React.Fragment>
    )
  }

  React.useEffect(() => {
    if (!mobileOpen) return
    const previousFocus = document.activeElement as HTMLElement | null
    const sidebar = sidebarRef.current
    const controls = () => Array.from(sidebar?.querySelectorAll<HTMLElement>("a[href], button:not(:disabled)") ?? [])
      .filter((element) => element.getClientRects().length > 0)
    controls()[0]?.focus()
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        onCloseMobile()
      }
      if (event.key === "Tab") {
        const items = controls()
        const first = items[0]
        const last = items.at(-1)
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last?.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first?.focus()
        }
      }
    }
    document.addEventListener("keydown", handleKeyDown)
    return () => {
      document.removeEventListener("keydown", handleKeyDown)
      previousFocus?.focus()
    }
  }, [mobileOpen, onCloseMobile])

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark"
    setAppearance(next)
    setTheme(next)
  }

  return (
    <>
      {mobileOpen && <button className="sidebar-scrim" aria-label="Close navigation" onClick={onCloseMobile} tabIndex={-1} />}
      <aside ref={sidebarRef} className={`sidebar${mobileOpen ? " open" : ""}`} aria-label="Sidebar" role={mobileOpen ? "dialog" : undefined} aria-modal={mobileOpen || undefined}>
        <div className="sidebar-rail">
        <div className="sidebar-brand-row">
          <MoyaiBrand compact
            onClick={(e) => {
              e.preventDefault()
              onSelectTab("sessions")
              onSelectSession(null)
            }}
          />

        </div>

        <nav className="rail-destinations" aria-label="Main navigation">
          {(
            [
              ["sessions", "Home", Home],
              ["bots", "Bots", BotIcon],
              ["automations", "Automations", Clock],
              ["harnesses", "Harnesses & Setup", Sliders],
              ["integrations", "Integrations", Plug],
              ...(account?.role === "admin" ? [["admin", "Admin", Settings] as const] : []),
            ] as const
          ).map(([id, label, Icon]) => (
            <Button
              key={id}
              variant="ghost"
              type="button"
              onClick={() => { onSelectTab(id); if (id === "sessions") onSelectSession(null) }}
              aria-label={label}
              title={label}
              className="rail-button"
              aria-current={activeTab === id ? "page" : undefined}
            >
              <Icon size={18} />
            </Button>
          ))}
        </nav>

        <div className="sidebar-rail-footer">
          {account?.gatewaySignIn && <Button variant="ghost" size="icon" aria-label="Sign out" title="Sign out" onClick={async () => {
            try {
              await api.logout()
              location.replace("/?signin=signed_out")
            } catch {
              setLogoutFailed(true)
            }
          }}><LogOut size={18} /></Button>}
          {logoutFailed && <div className="action-toast" role="alert">Could not sign out. Please retry.</div>}
          <div className="rail-expand"><SidebarToggle collapsed onToggle={() => { onSelectTab("sessions"); if (collapsed) onToggle() }} /></div>
          <Button variant="ghost" size="icon" onClick={toggleTheme} aria-label="Toggle theme" title="Toggle theme">
            {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
          </Button>
        </div>
        </div>
        <div className="sidebar-pane">
          <header className="sidebar-pane-header"><h2 id="recent-sessions-heading">Sessions</h2>
            <div className="desktop-sidebar-close"><SidebarToggle collapsed={false} onToggle={onToggle} /></div>
            <div className="mobile-sidebar-close"><SidebarToggle collapsed={false} onToggle={onCloseMobile} /></div>
          </header>
          <Button className="sidebar-new-session" variant="ghost" onClick={() => { onSelectTab("sessions"); onSelectSession(null) }}><Plus size={16} />New session</Button>
        <div className="session-list" aria-labelledby="recent-sessions-heading">
          {sessions.length === 0 ? (
            <div className="empty-rail muted">No sessions yet</div>
          ) : (
            <div>
              {rootSessions.map((s) => renderSessionNode(s, 0))}
            </div>
          )}
        </div>
        {account && <div className="account">
          <div className="min-w-0">
            <div className="truncate" title={account.name}>{account.name}</div>
            {account.teamId && <div className="truncate muted" title={account.teamId}>{account.teamId}</div>}
          </div>
        </div>}
        </div>
      </aside>
    </>
  )
}
