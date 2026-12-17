import { CircleAlert, CirclePause, LoaderCircle, TriangleAlert } from "lucide-react"
import type { Session } from "@commit/shared"

export type DisplaySessionStatus = Session["status"] | "queued"

export const sessionStatus = {
  idle: "Ready",
  queued: "Queued",
  allocating: "Starting",
  running: "Running",
  waiting_approval: "Needs approval",
  checkpointing: "Saving checkpoint",
  paused: "Paused",
  failed: "Failed",
  archived: "Archived",
} satisfies Record<DisplaySessionStatus, string>

export function SessionStatus({ status, compact }: { status: DisplaySessionStatus; compact?: boolean }) {
  const label = sessionStatus[status]
  const Icon = status === "waiting_approval" ? CircleAlert
    : status === "failed" ? TriangleAlert
    : status === "paused" ? CirclePause
    : ["queued", "running", "allocating", "checkpointing"].includes(status) ? LoaderCircle : null
  return <span className="session-status" data-status={status} title={label}>
    {Icon && <Icon size={14} aria-hidden />}
    <span className={compact ? "sr-only" : undefined}>{label}</span>
  </span>
}
