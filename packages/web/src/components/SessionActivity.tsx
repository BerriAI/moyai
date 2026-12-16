import { memo } from "react"
import { Check, ChevronRight, CircleAlert, FileCode, LoaderCircle, Minus, Terminal } from "lucide-react"
import type { ToolStep } from "./sessionTimeline"

const number = new Intl.NumberFormat()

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
      <pre tabIndex={0} aria-label={outputLabel}>{details.output}</pre>
    </div>}
    {details.stderr && <div className="tool-preview">
      <div className="tool-caption">Standard error</div>
      <pre tabIndex={0} aria-label="Standard error">{details.stderr}</pre>
    </div>}
    {details.edits?.map(edit => <EditPreview key={edit.path} {...edit} />)}
    {details.editsTruncated && <p>Additional edits truncated.</p>}
  </details>
})

export const SessionActivity = memo(function SessionActivity({ tools, omitted, notes, reasoningTokens, running }: {
  notes: string[]
  tools: ToolStep[]
  omitted: number
  reasoningTokens?: number
  running: boolean
}) {
  const pending = running && tools.find(step => step.state === "pending")
  const failed = tools.filter(step => step.state === "failed").length
  const total = tools.length + omitted
  const summary = pending ? `Using ${pending.name}` : total ? `${total} tool call${total === 1 ? "" : "s"}` : ""
  const tokens = reasoningTokens ? `${number.format(reasoningTokens)} reasoning token${reasoningTokens === 1 ? "" : "s"}` : ""
  if (!total && !notes.length) return tokens ? <p className="session-activity">{tokens}</p> : null
  return <details className="session-activity">
    <summary>
      {pending && <LoaderCircle className="spinning" size={14} aria-hidden />}
      <span>{[summary, failed ? `${failed} failed` : "", tokens].filter(Boolean).join(" · ")}</span>
      <ChevronRight size={14} aria-hidden />
    </summary>
    <div className="activity-body">
      {omitted > 0 && <p>{omitted} earlier tool {omitted === 1 ? "call" : "calls"} omitted.</p>}
      {tools.length > 0 && <ol>{tools.map(step =>
        <li key={step.id} data-state={step.state}><ToolCard step={step} running={running} /></li>
      )}</ol>}
      {notes.map((note, index) => <p key={index}>{note}</p>)}
    </div>
  </details>
})
