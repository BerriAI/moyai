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

export type NavTab = "sessions" | "bots" | "automations" | "integrations"

interface SidebarProps {
  collapsed: boolean
  onToggle: () => void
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

export function Sidebar({
  collapsed,
  onToggle,
  activeTab,
  onSelectTab,
  sessions,
  activeSessionId,
  onSelectSession,
  onDeleteSession,
}: SidebarProps) {
  const [theme, setTheme] = React.useState(currentAppearance())

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark"
    setAppearance(next)
    setTheme(next)
  }

  if (collapsed) {
    return (
      <div className="fixed left-3 top-3 z-30">
        <SidebarToggle collapsed={collapsed} onToggle={onToggle} />
      </div>
    )
  }

  return (
    <aside className="sidebar">
      <div className="flex items-center justify-between">
        <MoyaiBrand
          onClick={(e) => {
            e.preventDefault()
            onSelectTab("sessions")
            onSelectSession(null)
          }}
        />
        <SidebarToggle collapsed={collapsed} onToggle={onToggle} />
      </div>

      <Button
        variant="outline"
        className="new-chat w-full gap-2"
        onClick={() => {
          onSelectTab("sessions")
          onSelectSession(null)
        }}
      >
        <Plus size={15} />
        New session
      </Button>

      <nav className="flex flex-col gap-0.5 text-xs">
        {(
          [
            ["sessions", "Sessions", Terminal],
            ["bots", "Bots", BotIcon],
            ["automations", "Automations", Clock],
            ["integrations", "Integrations", Plug],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => onSelectTab(id)}
            className={`session-row flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition ${
              activeTab === id ? "selected font-medium" : "muted"
            }`}
          >
            <Icon size={14} />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mb-1.5 px-2 text-[11px] font-medium muted">Recent sessions</div>
        {sessions.length === 0 ? (
          <div className="empty-rail muted">No sessions yet</div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {sessions.map((s) => (
              <div
                key={s.id}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    onSelectTab("sessions")
                    onSelectSession(s.id)
                  }
                }}
                onClick={() => {
                  onSelectTab("sessions")
                  onSelectSession(s.id)
                }}
                className={`session-row group flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs transition ${
                  activeTab === "sessions" && activeSessionId === s.id ? "selected" : "muted"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_COLOR[s.status] ?? "bg-zinc-400"}`}
                  />
                  <span className="truncate">{s.title}</span>
                  {s.linkedFromSessionId && <Link2 size={11} className="shrink-0 opacity-60" />}
                </div>
                <button
                  type="button"
                  aria-label="Delete session"
                  onClick={(e) => {
                    e.stopPropagation()
                    onDeleteSession(s.id)
                  }}
                  className="hidden shrink-0 rounded p-0.5 muted hover:text-destructive group-hover:block"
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
  )
}
