import React from "react"
import { ChevronRight, Target } from "lucide-react"
import type { Session, SessionGoal as Goal } from "@moyai/shared"

const stateLabel: Record<Goal["state"], string> = {
  active: "Active",
  paused: "Paused",
  blocked: "Blocked",
  done: "Done",
  cancelled: "Cancelled",
  expired: "Expired",
}

const LIVE_GOAL_STATES = new Set<Goal["state"]>(["active", "blocked", "paused"])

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

/** Active, blocked, or paused goals surfaced at the top of the sessions sidebar. */
export function SidebarGoals({ sessions, selected, onOpen }: {
  sessions: Session[]
  selected: string | null
  onOpen: (id: string) => void
}) {
  const active = sessions.filter(s => s.goal && LIVE_GOAL_STATES.has(s.goal.state))
  if (!active.length) return null
  return (
    <section className="sidebar-goals" aria-label="Goals">
      <h3 className="sidebar-goals-heading">Goals</h3>
      {active.map(session => {
        const goal = session.goal!
        const meta = goal.state === "active" ? `${goal.ticks}/${goal.maxTicks}` : stateLabel[goal.state]
        return (
          <button key={session.id} type="button" className="sidebar-link sidebar-goal-link"
            aria-current={selected === session.id ? "page" : undefined}
            onClick={() => onOpen(session.id)} title={goal.objective}>
            <Target size={13} className="goal-icon" aria-hidden />
            <span className="sidebar-goal-objective">{goal.objective}</span>
            <span className="sidebar-goal-meta" data-state={goal.state}>
              <span className="goal-dot" aria-hidden />{meta}
            </span>
          </button>
        )
      })}
    </section>
  )
}
