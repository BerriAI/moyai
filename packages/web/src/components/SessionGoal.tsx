import React from "react"
import { Check, ChevronRight, ChevronUp, Circle, Pause, Play, Target, X } from "lucide-react"
import type { SessionGoal as Goal } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"

const stateLabel: Record<Goal["state"], string> = {
  active: "Working on goal",
  verifying: "Checking the result",
  paused: "Goal paused",
  blocked: "Goal needs you",
  done: "Goal done",
  cancelled: "Goal cancelled",
  expired: "Goal budget reached",
}

const markIcon = { passed: Check, failed: X, pending: Circle }

type GoalOp = "pause" | "resume" | "cancel"

/** Owner controls mirroring the Slack !goal commands; the live session stream refreshes the card. */
function controls(state: Goal["state"]): GoalOp[] {
  if (state === "active" || state === "verifying") return ["pause", "cancel"]
  if (state === "paused" || state === "blocked") return ["resume", "cancel"]
  return []
}

/** The session's persistent goal: one line joined to the top of the composer. Its checklist opens upward. */
export function SessionGoal({ goal, sessionId, onChange }: { goal: Goal; sessionId?: string; onChange?: (goal: Goal | null) => void }) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string>()
  const [open, setOpen] = React.useState(false)
  const panelId = React.useId()
  if (goal.state === "cancelled") return null
  const act = (op: GoalOp) => {
    setBusy(true)
    setError(undefined)
    api.controlGoal(sessionId!, op)
      .then(res => onChange?.(res.goal))
      .catch(failure => setError(failure instanceof Error ? failure.message : "The goal could not be changed."))
      .finally(() => setBusy(false))
  }
  const passed = goal.criteria.filter(criterion => criterion.status === "passed").length
  const ops = sessionId ? controls(goal.state) : []
  const toggle = ops.find(op => op !== "cancel")
  return (
    <section className="session-goal" data-state={goal.state} data-open={open || undefined} aria-label="Session goal">
      <div className="goal-body" id={panelId} hidden={!open}>
        <p className="goal-full">{goal.objective}</p>
        <ul className="goal-criteria" aria-label="Acceptance criteria">
          {goal.criteria.map((criterion, index) => {
            const Mark = markIcon[criterion.status]
            return <li key={index} data-status={criterion.status}>
              <details>
                <summary>
                  <Mark size={14} className="goal-mark" role="img" aria-label={criterion.status} />
                  <span className="goal-criterion">{criterion.text}</span>
                </summary>
                {criterion.evidence && <p className="goal-evidence">{criterion.evidence}</p>}
              </details>
            </li>
          })}
        </ul>
        <div className="goal-footer">
          {goal.note && goal.state !== "blocked" && <details className="goal-notes">
            <summary><ChevronRight size={13} aria-hidden />Agent notes</summary>
            <p>{goal.note}</p>
          </details>}
          {ops.includes("cancel") && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => act("cancel")}>Cancel goal</Button>}
        </div>
      </div>
      {error && <p className="goal-error" role="alert">{error}</p>}
      <div className="goal-bar">
        <button type="button" className="goal-toggle" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
          <Target size={14} className="goal-icon" aria-hidden />
          <span className="goal-state">{stateLabel[goal.state]}</span>
          <span className="goal-objective">{goal.objective}</span>
          <span className="goal-progress" title={`${goal.ticks}${goal.maxTicks === null ? "" : ` of ${goal.maxTicks}`} turns so far`}>{passed} of {goal.criteria.length} done</span>
          <ChevronUp size={14} className="goal-chevron" aria-hidden />
        </button>
        {toggle && <Button type="button" variant="ghost" size="icon-sm" disabled={busy} aria-label={toggle === "pause" ? "Pause goal" : "Resume goal"}
          title={toggle === "pause" ? "Pause goal" : "Resume goal"} onClick={() => act(toggle)}>
          {toggle === "pause" ? <Pause size={14} /> : <Play size={14} />}
        </Button>}
      </div>
      {goal.state === "blocked" && goal.note && <p className="goal-needs">{goal.note}</p>}
    </section>
  )
}
