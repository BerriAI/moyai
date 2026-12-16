import { memo, useLayoutEffect, useRef } from "react"
import { Check, ChevronRight, Circle, CircleAlert, FileCode, LoaderCircle, Minus, Terminal } from "lucide-react"
import type { PlanEntry } from "@moyai/shared"
import type { ToolStep } from "./sessionTimeline"

const number = new Intl.NumberFormat()

function LiveOutputPre({ output, live, label = "Output" }: { output: string; live: boolean; label?: string }) {
  const ref = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !live) return
    const snap = () => {
      if (follow.current && el.clientHeight > 0) el.scrollTop = el.scrollHeight
    }
    snap()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(snap)
    observer.observe(el)
    return () => observer.disconnect()
  }, [output, live])
  return <pre
    ref={ref}
    tabIndex={0}
    aria-label={label}
    onScroll={event => {
      const el = event.currentTarget
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    }}
  >{output}</pre>
}

function EditPreview({ path, oldText, newText, truncated }: NonNullable<NonNullable<ToolStep["details"]>["edits"]>[number]) {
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
      {before.slice(Math.max(start - 2, 0), start).map(line => `  ${line}\n`).join("")}
      {removed.length > 0 && <span data-change="-">{removed.map(line => "- " + line).join("\n")}{"\n"}</span>}
      {added.length > 0 && <span data-change="+">{added.map(line => "+ " + line).join("\n")}{"\n"}</span>}
      {before.slice(before.length - end, before.length - Math.max(end - 2, 0)).map(line => `  ${line}\n`).join("")}
      {!truncated && !removed.length && !added.length && "No text changes"}
    </pre>
    {truncated && <p>Edit preview truncated.</p>}
  </div>
}

const ToolCard = memo(function ToolCard({ step, running }: { step: ToolStep; running: boolean }) {
  const { name, state, details } = step
  const path = details?.command ? undefined : details?.path
  const Icon = state === "failed" ? CircleAlert : state === "done" ? Check : running ? LoaderCircle : Minus
  const label = state === "failed" ? "Failed" : state === "done" ? "Completed" : running ? "Running" : "No result"
  const header = <>
    <Icon size={14} className={state === "pending" && running ? "spinning" : undefined} aria-hidden />
    <span>{name}</span><span className="tool-status">{label}</span>
  </>
  if (!details || (!details.command && !path && !details.output && !details.stderr && details.exitCode === undefined && !details.edits?.length)) {
    return <div className="tool-heading">{header}</div>
  }
  const outputLabel = state === "failed" && !details.stderr ? "Error output" : "Output"
  return <details className="tool-card">
    <summary>{header}<ChevronRight size={14} aria-hidden /></summary>
    {details.command && <div className="tool-preview">
      <div className="tool-caption"><Terminal size={14} aria-hidden />Command</div>
      <pre tabIndex={0} aria-label="Command">{details.command}</pre>
    </div>}
    {path && <div className="tool-preview">
      <div className="tool-caption"><FileCode size={14} aria-hidden />File path</div>
      <pre tabIndex={0} aria-label="File path">{path}</pre>
    </div>}
    {details.exitCode !== undefined && <div className="tool-preview">
      <div className="tool-caption" aria-label="Exit code">Exit code: {details.exitCode}</div>
    </div>}
    {details.output && details.output !== details.stderr && <div className="tool-preview">
      <div className="tool-caption">{outputLabel}</div>
      <LiveOutputPre output={details.output} live={running && state === "pending"} label={outputLabel} />
    </div>}
    {details.stderr && <div className="tool-preview">
      <div className="tool-caption">Standard error</div>
      <pre tabIndex={0} aria-label="Standard error">{details.stderr}</pre>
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
  const summary = pending ? `Using ${pending.name}` : total ? `${total} tool call${total === 1 ? "" : "s"}` : planSummary ? "Plan" : notes.length ? "Progress" : ""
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
  const liveTools = tools.filter(
    tool =>
      tool.state === "pending" &&
      tool.details &&
      (tool.details.command || tool.details.output || tool.details.stderr || tool.details.edits?.length),
  )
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
    {liveTools.length > 0 && <div className="live-tool-preview">
      {liveTools.map(tool => {
        const liveDetails = tool.details!
        return <div key={tool.id} className="live-tool-item">
          {liveDetails.command && <div className="tool-preview">
            <div className="tool-caption"><Terminal size={14} aria-hidden />{liveDetails.command}</div>
            {liveDetails.output && <LiveOutputPre key={`${tool.id}:output`} output={liveDetails.output} live />}
            {liveDetails.stderr && <LiveOutputPre key={`${tool.id}:stderr`} output={liveDetails.stderr} live label="Error output" />}
          </div>}
          {!liveDetails.command && liveDetails.output && <div className="tool-preview">
            <div className="tool-caption">Output</div>
            <LiveOutputPre key={`${tool.id}:output`} output={liveDetails.output} live />
          </div>}
          {!liveDetails.command && liveDetails.stderr && <div className="tool-preview">
            <div className="tool-caption">Error</div>
            <LiveOutputPre key={`${tool.id}:stderr`} output={liveDetails.stderr} live label="Error output" />
          </div>}
          {liveDetails.edits?.map(edit => <EditPreview key={`${tool.id}:${edit.path}`} {...edit} />)}
        </div>
      })}
    </div>}
  </>
})
