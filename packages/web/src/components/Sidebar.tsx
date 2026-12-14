import React from "react"
import {
  Bot as BotIcon,
  Clock,
  Link2,
  Moon,
  Plus,
  Plug,
  Sun,
  Terminal,
  Trash2,
} from "lucide-react"
import type { Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { MoyaiBrand, SidebarToggle } from "../brand"
import { currentAppearance, setAppearance } from "../appearance"
import "./sidebar.css"

export type NavTab = "sessions" | "bots" | "automations" | "integrations"

interface SidebarProps {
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
        <div className="sidebar-brand-row">
          <MoyaiBrand
            onClick={(e) => {
              e.preventDefault()
              onSelectTab("sessions")
              onSelectSession(null)
            }}
          />
          <SidebarToggle collapsed={collapsed} onToggle={onToggle} />
          <div className="mobile-sidebar-close">
            <SidebarToggle collapsed={false} onToggle={onCloseMobile} />
          </div>
        </div>

        <Button
          variant="ghost"
          className="new-chat"
          onClick={() => {
            onSelectTab("sessions")
            onSelectSession(null)
          }}
        >
          <Plus size={15} />
          New session
        </Button>

        <nav className="rail-destinations" aria-label="Main navigation">
          {(
            [
              ["sessions", "Sessions", Terminal],
              ["bots", "Bots", BotIcon],
              ["automations", "Automations", Clock],
              ["integrations", "Integrations", Plug],
            ] as const
          ).map(([id, label, Icon]) => (
            <Button
              key={id}
              variant="ghost"
              type="button"
              onClick={() => onSelectTab(id)}
              className="rail-button"
              aria-current={activeTab === id ? "page" : undefined}
            >
              <Icon size={14} />
              <span>{label}</span>
            </Button>
          ))}
        </nav>

        <div className="rail-caption" id="recent-sessions-heading">Recent sessions</div>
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

        <div className="account">
          <span className="muted">Moyai</span>
          <Button variant="ghost" size="icon-sm" onClick={toggleTheme} aria-label="Toggle theme">
            {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
          </Button>
        </div>
      </aside>
    </>
  )
}
