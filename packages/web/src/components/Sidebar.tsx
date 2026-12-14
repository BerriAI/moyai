import React from "react"
import {
  Bot as BotIcon,
  Clock,
  Cpu,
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
import { Badge } from "@/components/ui/badge"
import { MoyaiBrand, SidebarToggle } from "../brand"
import { currentAppearance, setAppearance } from "../appearance"

export type NavTab = "sessions" | "bots" | "automations" | "integrations" | "runtime"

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
    <aside className="flex h-screen w-68 shrink-0 flex-col border-r border-border bg-sidebar/95 backdrop-blur-md">
      <div className="flex items-center justify-between px-3 py-3">
        <MoyaiBrand
          onClick={(e) => {
            e.preventDefault()
            onSelectTab("sessions")
            onSelectSession(null)
          }}
        />
        <SidebarToggle collapsed={collapsed} onToggle={onToggle} />
      </div>

      <div className="px-3 pb-2">
        <Button
          className="w-full justify-start gap-2"
          size="sm"
          onClick={() => {
            onSelectTab("sessions")
            onSelectSession(null)
          }}
        >
          <Plus size={15} />
          New Session
        </Button>
      </div>

      <nav className="flex flex-col gap-0.5 px-2 pb-2 text-xs">
        {(
          [
            ["sessions", "Sessions", Terminal],
            ["bots", "Bots", BotIcon],
            ["automations", "Automations", Clock],
            ["integrations", "Integrations", Plug],
            ["runtime", "Runtime & Pool", Cpu],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => onSelectTab(id)}
            className={`flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition ${
              activeTab === id
                ? "bg-accent text-accent-foreground font-medium"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
            }`}
          >
            <Icon size={14} />
            {label}
          </button>
        ))}
      </nav>

      <div className="mx-3 my-1 border-t border-border/60" />

      <div className="flex-1 overflow-y-auto px-2 py-1">
        <div className="px-2 pb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          Recent Sessions
        </div>
        {sessions.length === 0 ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">No sessions yet.</p>
        ) : (
          <div className="flex flex-col gap-0.5">
            {sessions.map((s) => (
              <div
                key={s.id}
                onClick={() => {
                  onSelectTab("sessions")
                  onSelectSession(s.id)
                }}
                className={`group flex cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-xs transition ${
                  activeTab === "sessions" && activeSessionId === s.id
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${STATUS_COLOR[s.status] ?? "bg-zinc-400"}`}
                  />
                  <span className="truncate">{s.title}</span>
                  {s.linkedFromSessionId && <Link2 size={11} className="shrink-0 opacity-60" />}
                </div>
                <div className="flex items-center gap-1">
                  <Badge variant="outline" className="px-1 py-0 text-[10px]">
                    {s.harnessId}
                  </Badge>
                  <button
                    type="button"
                    aria-label="Delete session"
                    onClick={(e) => {
                      e.stopPropagation()
                      onDeleteSession(s.id)
                    }}
                    className="hidden rounded p-0.5 text-muted-foreground hover:text-destructive group-hover:block"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-border/60 px-3 py-2 text-xs text-muted-foreground">
        <span>Moyai v2</span>
        <Button variant="ghost" size="icon-sm" onClick={toggleTheme} aria-label="Toggle theme">
          {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
        </Button>
      </div>
    </aside>
  )
}
