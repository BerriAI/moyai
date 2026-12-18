import React from "react"
import { AlertCircle, Check, ChevronDown, Circle, Pause, Play, Target, X } from "lucide-react"
import type { GoalState, Session, SessionGoal } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"

const GOAL_STATE_LABEL: Record<GoalState, string> = {
  active: "Active",
  waiting: "Waiting",
  blocked: "Blocked",
  paused: "Paused",
  done: "Done",
  cancelled: "Cancelled",
}

export function SessionGoalButton({
  hasGoal,
  open,
  onToggle,
}: {
  hasGoal: boolean
  open: boolean
  onToggle: () => void
}) {
  return (
    <Button type="button" variant={open ? "secondary" : "ghost"} size="sm" onClick={onToggle}>
      <Target size={15} />
      {hasGoal ? "New goal" : "Set goal"}
    </Button>
  )
}

export function SessionGoalBar({
  session,
  composerOpen,
  onCloseComposer,
}: {
  session: Session
  composerOpen: boolean
  onCloseComposer: () => void
}) {
  const [optimisticGoal, setOptimisticGoal] = React.useState<SessionGoal | null>(null)
  const [objective, setObjective] = React.useState("")
  const [criteriaText, setCriteriaText] = React.useState("")
  const [maxTurns, setMaxTurns] = React.useState("20")
  const [expanded, setExpanded] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    setOptimisticGoal(null)
    setError("")
  }, [session.id, session.goal?.updatedAt])

  const goal = optimisticGoal ?? session.goal ?? null

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault()
    const cleanObjective = objective.trim()
    if (!cleanObjective || busy) return
    setBusy(true)
    setError("")
    try {
      const criteria = criteriaText
        .split("\n")
        .map(line => line.trim())
        .filter(Boolean)
      const parsedMaxTurns = Number.parseInt(maxTurns, 10)
      const result = await api.setSessionGoal(session.id, {
        objective: cleanObjective,
        ...(criteria.length > 0 ? { criteria } : {}),
        ...(Number.isFinite(parsedMaxTurns) && parsedMaxTurns >= 1 ? { maxTurns: parsedMaxTurns } : {}),
        startTurn: true,
      })
      setOptimisticGoal(result.goal)
      setExpanded(true)
      setObjective("")
      setCriteriaText("")
      onCloseComposer()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleAction(action: "pause" | "resume" | "cancel") {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const result = await api.updateSessionGoal(session.id, action)
      setOptimisticGoal(result.goal)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  if (!goal && !composerOpen) return null

  const passedCount = goal ? goal.criteria.filter(c => c.status === "passed").length : 0
  const isTerminal = goal ? goal.state === "done" || goal.state === "cancelled" : false
  const hasDetails = Boolean(goal && (goal.criteria.length > 0 || goal.blocker || goal.summary))

  return (
    <section aria-label="Session goal" className="goal-dock">
      {composerOpen && (
        <form className="goal-composer" onSubmit={handleCreate}>
          <input
            type="text"
            className="goal-composer-input"
            aria-label="Goal objective"
            placeholder="What should this session get done?"
            value={objective}
            onChange={e => setObjective(e.target.value)}
            autoFocus
            required
          />
          <textarea
            className="goal-composer-criteria"
            aria-label="Acceptance criteria (optional, one per line)"
            placeholder="Acceptance criteria (optional, one per line)"
            value={criteriaText}
            onChange={e => setCriteriaText(e.target.value)}
            rows={2}
          />
          <div className="goal-composer-footer">
            <label className="goal-budget-field">
              <span>Max turns</span>
              <input
                type="number"
                min={1}
                max={200}
                value={maxTurns}
                onChange={e => setMaxTurns(e.target.value)}
              />
            </label>
            <div className="goal-composer-actions">
              <button type="button" className="goal-ghost-btn" onClick={onCloseComposer}>
                Close
              </button>
              <button type="submit" className="goal-submit-btn" disabled={busy || !objective.trim()}>
                {busy ? "Starting…" : "Start goal"}
              </button>
            </div>
          </div>
        </form>
      )}

      {goal && (
        <div className="goal-card">
          <div className="goal-card-header">
            <button
              type="button"
              className="goal-card-toggle"
              aria-expanded={hasDetails ? expanded : undefined}
              onClick={() => hasDetails && setExpanded(open => !open)}
            >
              <span className="goal-dot" data-goal-state={goal.state} aria-hidden />
              <span className="goal-state-label" data-goal-state={goal.state}>
                {GOAL_STATE_LABEL[goal.state]}
              </span>
              <span className="goal-objective" title={goal.objective}>
                {goal.objective}
              </span>
              <span className="goal-meta">
                {goal.criteria.length > 0 ? `${passedCount}/${goal.criteria.length} · ` : ""}
                {goal.budget.turnsUsed}/{goal.budget.maxTurns} turns
              </span>
              {hasDetails && (
                <ChevronDown size={14} className="goal-chevron" data-open={expanded} aria-hidden />
              )}
            </button>
            {!isTerminal && (
              <div className="goal-card-controls">
                {goal.state === "paused" || goal.state === "blocked" ? (
                  <button
                    type="button"
                    className="goal-ghost-btn"
                    disabled={busy}
                    onClick={() => void handleAction("resume")}
                  >
                    <Play size={12} /> Resume
                  </button>
                ) : (
                  <button
                    type="button"
                    className="goal-ghost-btn"
                    disabled={busy}
                    onClick={() => void handleAction("pause")}
                  >
                    <Pause size={12} /> Pause
                  </button>
                )}
                <button
                  type="button"
                  className="goal-ghost-btn"
                  disabled={busy}
                  aria-label="Cancel goal"
                  onClick={() => void handleAction("cancel")}
                >
                  <X size={13} /> Cancel
                </button>
              </div>
            )}
          </div>

          {hasDetails && expanded && (
            <div className="goal-card-body">
              {goal.criteria.length > 0 && (
                <ul className="goal-criteria">
                  {goal.criteria.map(criterion => (
                    <li key={criterion.id} className="goal-criterion" data-status={criterion.status}>
                      {criterion.status === "passed" ? (
                        <Check size={13} className="goal-criterion-icon" />
                      ) : criterion.status === "failed" ? (
                        <AlertCircle size={13} className="goal-criterion-icon" />
                      ) : (
                        <Circle size={12} className="goal-criterion-icon" />
                      )}
                      <div className="goal-criterion-copy">
                        <span>{criterion.text}</span>
                        {criterion.evidence && (
                          <span className="goal-criterion-evidence">{criterion.evidence}</span>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {goal.blocker && (
                <div role="alert" className="goal-blocker">
                  <AlertCircle size={13} />
                  <span>{goal.blocker.reason}</span>
                </div>
              )}

              {goal.summary && (
                <div className="goal-summary">{goal.summary}</div>
              )}
            </div>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="goal-error">{error}</div>
      )}
    </section>
  )
}
