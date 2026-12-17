import React from "react"
import { AlertCircle, CheckCircle2, Circle, Pause, Play, Target, X } from "lucide-react"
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

const GOAL_STATE_STYLE: Record<GoalState, React.CSSProperties> = {
  active: { background: "rgba(37, 99, 235, 0.12)", color: "#1d4ed8", borderColor: "rgba(37, 99, 235, 0.25)" },
  waiting: { background: "rgba(124, 58, 237, 0.12)", color: "#6d28d9", borderColor: "rgba(124, 58, 237, 0.25)" },
  blocked: { background: "rgba(217, 119, 6, 0.14)", color: "#b45309", borderColor: "rgba(217, 119, 6, 0.3)" },
  paused: { background: "rgba(100, 116, 139, 0.14)", color: "#475569", borderColor: "rgba(100, 116, 139, 0.25)" },
  done: { background: "rgba(22, 163, 74, 0.12)", color: "#15803d", borderColor: "rgba(22, 163, 74, 0.28)" },
  cancelled: { background: "rgba(100, 116, 139, 0.12)", color: "#64748b", borderColor: "rgba(100, 116, 139, 0.22)" },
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

  return (
    <section
      aria-label="Session goal"
      style={{
        borderBottom: "1px solid var(--border, #e5e7eb)",
        background: "var(--surface, #fafafa)",
        padding: "10px 16px",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        fontSize: "13px",
      }}
    >
      {composerOpen && (
        <form onSubmit={handleCreate} style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
            <strong style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
              <Target size={14} /> Set persistent goal
            </strong>
            <Button type="button" variant="ghost" size="sm" onClick={onCloseComposer}>
              <X size={14} /> Close
            </Button>
          </div>
          <input
            type="text"
            aria-label="Goal objective"
            placeholder="Objective (e.g. Ship PR with green CI and verified demo)"
            value={objective}
            onChange={e => setObjective(e.target.value)}
            required
            style={{
              padding: "7px 10px",
              borderRadius: "6px",
              border: "1px solid var(--border, #d1d5db)",
              background: "var(--bg, #fff)",
              fontSize: "13px",
            }}
          />
          <textarea
            aria-label="Acceptance criteria (optional, one per line)"
            placeholder="Optional acceptance criteria (one per line)…"
            value={criteriaText}
            onChange={e => setCriteriaText(e.target.value)}
            rows={2}
            style={{
              padding: "7px 10px",
              borderRadius: "6px",
              border: "1px solid var(--border, #d1d5db)",
              background: "var(--bg, #fff)",
              fontSize: "13px",
              resize: "vertical",
            }}
          />
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", color: "var(--muted, #6b7280)" }}>
              Max turns
              <input
                type="number"
                min={1}
                max={200}
                value={maxTurns}
                onChange={e => setMaxTurns(e.target.value)}
                style={{
                  width: "68px",
                  padding: "4px 6px",
                  borderRadius: "6px",
                  border: "1px solid var(--border, #d1d5db)",
                  background: "var(--bg, #fff)",
                }}
              />
            </label>
            <Button type="submit" size="sm" disabled={busy || !objective.trim()}>
              {busy ? "Starting…" : "Start goal"}
            </Button>
          </div>
        </form>
      )}

      {goal && (
        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0, flex: 1 }}>
              <Target size={15} />
              <span
                data-goal-state={goal.state}
                style={{
                  padding: "2px 8px",
                  borderRadius: "999px",
                  border: "1px solid",
                  fontSize: "11px",
                  fontWeight: 600,
                  ...GOAL_STATE_STYLE[goal.state],
                }}
              >
                {GOAL_STATE_LABEL[goal.state]}
              </span>
              <span style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={goal.objective}>
                {goal.objective}
              </span>
              <span style={{ color: "var(--muted, #6b7280)", fontSize: "12px", whiteSpace: "nowrap" }}>
                {passedCount}/{goal.criteria.length} criteria · {goal.budget.turnsUsed}/{goal.budget.maxTurns} turns
              </span>
            </div>
            {!isTerminal && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                {goal.state === "paused" || goal.state === "blocked" ? (
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void handleAction("resume")}>
                    <Play size={13} /> Resume
                  </Button>
                ) : (
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void handleAction("pause")}>
                    <Pause size={13} /> Pause
                  </Button>
                )}
                <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void handleAction("cancel")}>
                  <X size={13} /> Cancel
                </Button>
              </div>
            )}
          </div>

          {goal.criteria.length > 0 && (
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "4px" }}>
              {goal.criteria.map(criterion => (
                <li key={criterion.id} style={{ display: "flex", alignItems: "flex-start", gap: "6px", fontSize: "12px" }}>
                  {criterion.status === "passed" ? (
                    <CheckCircle2 size={14} style={{ color: "#16a34a", marginTop: "2px", flexShrink: 0 }} />
                  ) : criterion.status === "failed" ? (
                    <AlertCircle size={14} style={{ color: "#dc2626", marginTop: "2px", flexShrink: 0 }} />
                  ) : (
                    <Circle size={14} style={{ color: "#9ca3af", marginTop: "2px", flexShrink: 0 }} />
                  )}
                  <span>
                    <code style={{ fontSize: "11px", marginRight: "4px" }}>{criterion.id}</code>
                    {criterion.text}
                    {criterion.evidence && (
                      <span style={{ color: "var(--muted, #6b7280)" }}> — {criterion.evidence}</span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {goal.blocker && (
            <div role="alert" style={{ fontSize: "12px", color: "#b45309", display: "flex", alignItems: "center", gap: "6px" }}>
              <AlertCircle size={14} />
              <span>Blocker: {goal.blocker.reason}</span>
            </div>
          )}

          {goal.summary && (
            <div style={{ fontSize: "12px", color: "#15803d" }}>
              Summary: {goal.summary}
            </div>
          )}
        </div>
      )}

      {error && (
        <div role="alert" style={{ fontSize: "12px", color: "#dc2626" }}>{error}</div>
      )}
    </section>
  )
}
