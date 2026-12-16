import { memo, useLayoutEffect, useRef } from "react"
import { Check, ChevronRight, Circle, CircleAlert, FileCode, LoaderCircle, Minus, Terminal } from "lucide-react"
import type { PlanEntry } from "@moyai/shared"
import type { ToolStep } from "./sessionTimeline"

const number = new Intl.NumberFormat()

function LiveOutputPre({ output, live }: { output: string; live: boolean }) {
  const ref = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !live || !follow.current) return
    el.scrollTop = el.scrollHeight
  }, [output, live])
  return <pre
    ref={ref}
    tabIndex={0}
    aria-label="Output"
    onScroll={event => {
      const el = event.currentTarget
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    }}
  >{output}</pre>
}

function EditPreview({ path, oldText, newText }: NonNullable<NonNullable<ToolStep["details"]>["edits"]>[number]) {
  const before = oldText ? oldText.split("\n") : []
  const after = newText ? newText.split("\n") : []
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = 0
  while (end < before.length - start && end < after.length - start
    && before[before.length - end - 1] === after[after.length - end - 1]) end++
  const removed = before.slice(start, before.length - end)
  const added = after.slice(start, after.length - end)
  return <div className="tool-preview">
    <div className="tool-caption"><FileCode size={14} aria-hidden /><code>{path}</code></div>
    <pre className="approval-diff" tabIndex={0} aria-label={`Changes to ${path}`}>
      {start > 0 && `  ${before[start - 1]}\n`}
      {removed.length > 0 && <span data-change="-">{removed.map(line => "- " + line).join("\n")}{"\n"}</span>}
      {added.length > 0 && <span data-change="+">{added.map(line => "+ " + line).join("\n")}{"\n"}</span>}
      {end > 0 && `  ${before[before.length - end]}\n`}
      {!removed.length && !added.length && "No text changes"}
    </pre>
  </div>
}

const ToolCard = memo(function ToolCard({ step, running }: { step: ToolStep; running: boolean }) {
  const { name, state, details } = step
  const Icon = state === "failed" ? CircleAlert : state === "done" ? Check : running ? LoaderCircle : Minus
  const label = state === "failed" ? "Failed" : state === "done" ? "Completed" : running ? "Running" : "No result"
  const title = details?.kind === "execute" ? "Run command" : details?.kind === "edit" && name === "Tool" ? "Edit file" : name
  const header = <>
    <Icon size={14} className={state === "pending" && running ? "spinning" : undefined} aria-hidden />
    <span>{title}</span><span className="tool-status">{label}</span>
  </>
  if (!details?.command && !details?.output && !details?.edits?.length) {
    return <div className="tool-heading">{header}</div>
  }
  return <details className="tool-card">
    <summary>{header}<ChevronRight size={14} aria-hidden /></summary>
    {details.command && <div className="tool-preview">
      <div className="tool-caption"><Terminal size={14} aria-hidden />Command</div>
      <pre tabIndex={0} aria-label="Command">{details.command}</pre>
    </div>}
    {details.output && <div className="tool-preview">
      <div className="tool-caption">Output</div>
      <LiveOutputPre output={details.output} live={running && step.state === "pending"} />
    </div>}
    {details.edits?.map(edit => <EditPreview key={edit.path} {...edit} />)}
    {details.editsTruncated && <p>Additional edits truncated.</p>}
  </details>
})

function PlanList({ entries, running }: { entries: PlanEntry[]; running: boolean }) {
  return <ul className="plan-list" aria-label="Plan">
    {entries.map((entry, index) => {
      const Icon = entry.status === "completed" ? Check : entry.status === "in_progress" && running ? LoaderCircle : Circle
      return <li key={index} data-status={entry.status}>
        <Icon size={13} className={entry.status === "in_progress" && running ? "spinning" : undefined} aria-hidden />
        <span>{entry.content}</span>
      </li>
    })}
  </ul>
}

export const SessionActivity = memo(function SessionActivity({ tools, omitted, notes, thought, thinking, plan, reasoningTokens, running }: {
  notes: string[]
  tools: ToolStep[]
  omitted: number
  thought?: string
  thinking?: boolean
  plan?: PlanEntry[]
  reasoningTokens?: number
  running: boolean
}) {
  const pending = running && tools.find(step => step.state === "pending")
  const failed = tools.filter(step => step.state === "failed").length
  const total = tools.length + omitted
  const completedSteps = plan ? plan.filter(entry => entry.status === "completed").length : 0
  const planSummary = plan?.length ? `${completedSteps}/${plan.length} steps` : ""
  const summary = pending ? `Using ${pending.name}` : total ? `${total} tool call${total === 1 ? "" : "s"}` : planSummary ? "Plan" : ""
  const tokens = reasoningTokens ? `${number.format(reasoningTokens)} reasoning token${reasoningTokens === 1 ? "" : "s"}` : ""
  const streamingThought = running && thinking
  const thoughtNode = thought ? <details className="thought-disclosure">
    <summary>
      {streamingThought && <LoaderCircle className="spinning" size={13} aria-hidden />}
      <span>{[streamingThought ? "Thinking…" : "Thought", !total && !notes.length && !plan?.length ? tokens : ""].filter(Boolean).join(" · ")}</span>
      <ChevronRight size={13} aria-hidden />
    </summary>
    <pre className="thought-body">{thought}</pre>
  </details> : null
  if (!total && !notes.length && !plan?.length) {
    if (thoughtNode) return thoughtNode
    return tokens ? <p className="session-activity">{tokens}</p> : null
  }
  const liveDetails = pending && pending.details && (pending.details.command || pending.details.output || pending.details.edits?.length)
    ? pending.details
    : undefined
  return <>
    {thoughtNode}
    <details className="session-activity">
      <summary>
        {pending && <LoaderCircle className="spinning" size={14} aria-hidden />}
        <span>{[summary, planSummary && summary !== "Plan" ? planSummary : "", failed ? `${failed} failed` : "", tokens].filter(Boolean).join(" · ")}</span>
        <ChevronRight size={14} aria-hidden />
      </summary>
      <div className="activity-body">
        {plan && plan.length > 0 && <PlanList entries={plan} running={running} />}
        {omitted > 0 && <p>{omitted} earlier tool {omitted === 1 ? "call" : "calls"} omitted.</p>}
        {tools.length > 0 && <ol>{tools.map(step =>
          <li key={step.id} data-state={step.state}><ToolCard step={step} running={running} /></li>
        )}</ol>}
        {notes.map((note, index) => <p key={index}>{note}</p>)}
      </div>
    </details>
    {liveDetails && <div className="live-tool-preview" aria-live="polite">
      {liveDetails.command && <div className="tool-preview">
        <div className="tool-caption"><Terminal size={14} aria-hidden />{liveDetails.command}</div>
        {liveDetails.output && <LiveOutputPre output={liveDetails.output} live />}
      </div>}
      {!liveDetails.command && liveDetails.output && <div className="tool-preview">
        <div className="tool-caption">Output</div>
        <LiveOutputPre output={liveDetails.output} live />
      </div>}
      {liveDetails.edits?.map(edit => <EditPreview key={edit.path} {...edit} />)}
    </div>}
  </>
})
