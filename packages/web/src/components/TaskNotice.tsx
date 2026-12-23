import { ChevronRight, LoaderCircle } from "lucide-react"
import type { SessionEvent } from "@moyai/shared"

const OUTCOMES: Record<string, string> = { completed: "finished", failed: "failed", interrupted: "stopped" }

export function taskDuration(startedAt: string | undefined, endedAt: string) {
  const seconds = Math.round((Date.parse(endedAt) - Date.parse(startedAt ?? "")) / 1000)
  if (!Number.isFinite(seconds) || seconds < 0) return undefined
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60)
  if (hours) return `${hours}h ${minutes}m`
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`
}

// A child session's start or finish, as one line. Its report stays in the child session.
export function TaskNotice({ event, startedAt, onOpen }: { event: SessionEvent; startedAt?: string; onOpen?: () => void }) {
  const { kind, payload, createdAt } = event
  const running = kind === "task_started"
  const state = running ? "running" : String(payload.status ?? "completed")
  const duration = running ? undefined : taskDuration(startedAt, createdAt)
  const name = String(payload.title ?? "Untitled")
  const label = <>
    {running && <LoaderCircle size={14} className="spinning" aria-hidden />}
    <span>{payload.automationId ? "Automation" : "Agent"}</span>
    <strong title={name}>“{name}”</strong>
    <span className={state === "failed" ? "tool-failure" : undefined}>{running ? "started" : OUTCOMES[state] ?? state}</span>
    {duration && <span>· {duration}</span>}
  </>
  if (!onOpen) return <div className="task-notice">{label}</div>
  return <button type="button" className="task-notice" onClick={onOpen}>
    {label}<ChevronRight size={14} aria-hidden />
  </button>
}
