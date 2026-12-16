import { Check, ChevronRight, CircleAlert, LoaderCircle, Minus } from "lucide-react"
import type { ToolStep } from "./sessionTimeline"

const number = new Intl.NumberFormat()

export function SessionActivity({ tools, notes, reasoningTokens, running }: {
  notes: string[]
  tools: ToolStep[]
  reasoningTokens?: number
  running: boolean
}) {
  const pending = running && tools.find(step => step.state === "pending")
  const groups = new Map<string, ToolStep & { count: number }>()
  for (const step of tools) {
    const key = `${step.state}:${step.name}`
    const group = groups.get(key)
    if (group) group.count++
    else groups.set(key, { ...step, count: 1 })
  }
  const failed = tools.filter(step => step.state === "failed").length
  const summary = pending ? `Using ${pending.name}` : tools.length ? `${tools.length} tool call${tools.length === 1 ? "" : "s"}` : ""
  const tokens = reasoningTokens ? `${number.format(reasoningTokens)} reasoning token${reasoningTokens === 1 ? "" : "s"}` : ""
  if (!tools.length && !notes.length) return tokens ? <p className="session-activity">{tokens}</p> : null
  return <details className="session-activity">
    <summary>
      {pending && <LoaderCircle className="spinning" size={14} aria-hidden />}
      <span>{[summary, failed ? `${failed} failed` : "", tokens].filter(Boolean).join(" · ")}</span>
      <ChevronRight size={14} aria-hidden />
    </summary>
    <div className="activity-body">
      {tools.length > 0 && <ol>{[...groups.values()].map(({ name, state, count }) => {
        const Icon = state === "failed" ? CircleAlert : state === "done" ? Check : running ? LoaderCircle : Minus
        const label = state === "failed" ? "Failed" : state === "done" ? "Completed" : running ? "Running" : "No result"
        return <li key={`${state}:${name}`} data-state={state}>
          <Icon size={14} className={state === "pending" && running ? "spinning" : undefined} aria-hidden />
          {name}{count > 1 && ` × ${count}`}<span className={state === "done" ? "sr-only" : undefined}>{label}</span>
        </li>
      })}</ol>}
      {notes.map((note, index) => <p key={index}>{note}</p>)}
    </div>
  </details>
}
