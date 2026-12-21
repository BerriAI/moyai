import React from "react"
import { ChevronRight, Target } from "lucide-react"
import type { SessionGoal as Goal } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"

const stateLabel: Record<Goal["state"], string> = {
  active: "Working",
  verifying: "Verifying",
  paused: "Paused",
  blocked: "Needs attention",
  done: "Done",
  cancelled: "Cancelled",
  expired: "Budget reached",
}

type GoalOp = "pause" | "resume" | "cancel"

/** Owner controls mirroring the Slack !goal commands; the live session stream refreshes the card. */
function controls(state: Goal["state"]): GoalOp[] {
  if (state === "active" || state === "verifying") return ["pause", "cancel"]
  if (state === "paused" || state === "blocked") return ["resume", "cancel"]
  return []
}

/** The session's persistent goal: a quiet card above the transcript, collapsed to one line. */
export function SessionGoal({ goal, sessionId, onChange }: { goal: Goal; sessionId?: string; onChange?: (goal: Goal | null) => void }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string>()
  if (goal.state === "cancelled") return null
  const act = (op: GoalOp) => {
    setBusy(true)
    setError(undefined)
    api.controlGoal(sessionId!, op)
      .then(res => onChange?.(res.goal))
      .catch(failure => setError(failure instanceof Error ? failure.message : "The goal could not be changed."))
      .finally(() => setBusy(false))
  }
  return (
    <div className="session-goal-wrap">
      <details className="session-goal" data-state={goal.state}>
        <summary>
          <Target size={14} className="goal-icon" aria-hidden />
          <span className="goal-objective" title={goal.objective}>{goal.objective}</span>
          <span className="goal-state"><span className="goal-dot" aria-hidden />{stateLabel[goal.state]}</span>
          <span className="goal-progress" title="Criteria verified with evidence">
            {goal.criteria.filter(criterion => criterion.status === "passed").length}/{goal.criteria.length} verified
          </span>
          <span className="goal-budget">{goal.maxTicks === null ? `${goal.ticks} turns` : `${goal.ticks}/${goal.maxTicks} turns`}</span>
          <ChevronRight size={14} className="goal-chevron" aria-hidden />
        </summary>
        <div className="goal-body">
          <ul className="goal-criteria" aria-label="Acceptance criteria">
            {goal.criteria.map((criterion, index) =>
              <li key={index} data-status={criterion.status}>
                <span className="goal-criterion-mark" aria-label={criterion.status}>
                  {criterion.status === "passed" ? "✓" : criterion.status === "failed" ? "✗" : "·"}
                </span>
                {criterion.text}
                {criterion.evidence && <span className="goal-criterion-evidence">{criterion.evidence}</span>}
              </li>)}
          </ul>
          {goal.note && <p className="goal-note">{goal.note}</p>}
          {sessionId && controls(goal.state).length > 0 && <div className="goal-actions">
            {controls(goal.state).map(op =>
              <Button key={op} type="button" variant="ghost" size="sm" disabled={busy} onClick={() => act(op)}>
                {op[0].toUpperCase() + op.slice(1)}
              </Button>)}
            {error && <span className="goal-error" role="alert">{error}</span>}
          </div>}
        </div>
      </details>
    </div>
  )
}
