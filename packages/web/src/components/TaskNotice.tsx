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
  const state = kind === "task_started" ? "running" : String(payload.status ?? "completed")
  const outcome = kind === "task_started" ? "started" : OUTCOMES[state] ?? state
  const duration = kind === "task_result" ? taskDuration(startedAt, createdAt) : undefined
  const title = `“${String(payload.title ?? "Untitled")}”`
  return <p className="task-notice" data-state={state}>
    <span className="task-notice-dot" aria-hidden />
    <span>
      {payload.automationId ? "Automation" : "Agent"}{" "}
      {onOpen ? <button type="button" onClick={onOpen} title="Open session">{title}</button> : <strong>{title}</strong>}{" "}
      {outcome}{duration && <span className="task-notice-time"> · {duration}</span>}
    </span>
  </p>
}
