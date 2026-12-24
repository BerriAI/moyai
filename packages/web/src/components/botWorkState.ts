import type { BotActivity, OutcomeMetric, OutcomeState, Session } from "@moyai/shared"

export type BotWork = BotActivity["work"][number]

export const workStatus = {
  not_started: "Not started", queued: "Queued", running: "Working", waiting_approval: "Needs approval",
  completed: "Done", failed: "Failed", interrupted: "Stopped",
} satisfies Record<BotWork["status"], string>

const finished = new Set<BotWork["status"]>(["completed", "failed", "interrupted"])

/** What is left for someone to look at, what is still going, and what is over. Each piece of work appears once. */
export function groupBotWork(work: BotWork[]) {
  const review: BotWork[] = [], working: BotWork[] = [], done: BotWork[] = []
  for (const item of work) {
    if (!finished.has(item.status)) working.push(item)
    else if (item.pullRequests?.some(pr => pr.status === "open")) review.push(item)
    else done.push(item)
  }
  return { review, working, done }
}

/** One line about a bot for the sidebar. */
export function botState(sessions: Pick<Session, "status">[]) {
  if (sessions.some(session => session.status === "waiting_approval")) return "Needs you"
  if (sessions.some(session => ["running", "allocating", "checkpointing"].includes(session.status))) return "Working"
}

export interface OutcomeProgress { label: string; tone: "good" | "bad" | "quiet" }

/**
 * Where a goal stands, read only from its recorded numbers. The side the metric started on
 * says which direction is better, so this never guesses when there is no target or trend.
 */
export function outcomeProgress(state: OutcomeState, metric?: Pick<OutcomeMetric, "target" | "points">): OutcomeProgress {
  if (state === "done") return { label: "Done", tone: "good" }
  if (state === "paused") return { label: "Paused", tone: "quiet" }
  const first = metric?.points[0], last = metric?.points.at(-1)
  if (!metric || !first || !last) return { label: "Not measured yet", tone: "quiet" }
  const { target } = metric
  if (target == null) return { label: "No target set", tone: "quiet" }
  if (last.value === target || (first.value < target && last.value > target) || (first.value > target && last.value < target)) {
    return { label: "Target reached", tone: "good" }
  }
  if (metric.points.length < 2) return { label: "Not at target yet", tone: "quiet" }
  const gained = Math.abs(target - first.value) - Math.abs(target - last.value)
  return gained > 0 ? { label: "Getting closer to target", tone: "good" }
    : gained < 0 ? { label: "Moving away from target", tone: "bad" }
    : { label: "No change yet", tone: "quiet" }
}
