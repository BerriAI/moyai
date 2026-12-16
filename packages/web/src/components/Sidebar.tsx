import React from "react"
import {
  Bot as BotIcon,
  BookOpen,
  Clock,
  Link2,
  LogOut,
  Home,
  Plus,
  Moon,
  Plug,
  Settings,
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

export type NavTab = "sessions" | "bots" | "automations" | "integrations" | "skills" | "admin"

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
  const sidebarRef = React.useRef<HTMLElement>(null)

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
              ["integrations", "Integrations", Plug],
              ...(account?.skillsEnabled ? [["skills", "Skills", BookOpen] as const] : []),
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
          {account?.canSignOut && <Button variant="ghost" size="icon" aria-label="Sign out" title="Sign out" onClick={async () => {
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
              {sessions.map((s) => (
                <div
                  key={s.id}
                  className={`sidebar-session ${
                    activeTab === "sessions" && activeSessionId === s.id ? "selected" : ""
                  }`}
                >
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
              ))}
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
