import React from "react"
import { ChevronRight, Target } from "lucide-react"
import type { SessionGoal as Goal } from "@moyai/shared"

const stateLabel: Record<Goal["state"], string> = {
  active: "Active",
  paused: "Paused",
  blocked: "Blocked",
  done: "Done",
  cancelled: "Cancelled",
  expired: "Expired",
}

/** The session's persistent goal: a quiet card above the transcript, collapsed to one line. */
export function SessionGoal({ goal }: { goal: Goal }) {
  if (goal.state === "cancelled") return null
  return (
    <div className="session-goal-wrap">
      <details className="session-goal" data-state={goal.state}>
        <summary>
          <Target size={14} className="goal-icon" aria-hidden />
          <span className="goal-objective" title={goal.objective}>{goal.objective}</span>
          <span className="goal-state"><span className="goal-dot" aria-hidden />{stateLabel[goal.state]}</span>
          <span className="goal-budget">{goal.maxTicks === null ? `${goal.ticks} turns` : `${goal.ticks}/${goal.maxTicks} turns`}</span>
          <ChevronRight size={14} className="goal-chevron" aria-hidden />
        </summary>
        <div className="goal-body">
          <ul className="goal-criteria" aria-label="Acceptance criteria">
            {goal.criteria.map(criterion => <li key={criterion}>{criterion}</li>)}
          </ul>
          {goal.note && <p className="goal-note">{goal.note}</p>}
        </div>
      </details>
    </div>
  )
}
