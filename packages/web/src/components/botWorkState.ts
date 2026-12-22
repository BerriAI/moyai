import type { BotActivity } from "@moyai/shared"

export type WorkFilter = "all" | "working" | "done"

export const workStatus = {
  not_started: "Not started", queued: "Queued", running: "Working", waiting_approval: "Needs approval",
  completed: "Done", failed: "Failed", interrupted: "Stopped",
} satisfies Record<BotActivity["work"][number]["status"], string>

export function filterBotWork(work: BotActivity["work"], filter: WorkFilter) {
  if (filter === "all") return work
  return work.filter(item => {
    const done = item.status === "completed" || item.status === "failed" || item.status === "interrupted"
    return filter === "done" ? done : !done && item.status !== "not_started"
  })
}
