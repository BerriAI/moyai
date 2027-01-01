import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Check, ChevronRight, Circle, FileCode, LoaderCircle, Terminal } from "lucide-react"
import type { PlanEntry } from "@moyai/shared"
import type { ToolStep } from "./sessionTimeline"
import { workspaceRelativePath } from "./artifactTabs"

export type OpenFile = (file: string, opener: HTMLElement) => void

const number = new Intl.NumberFormat()

/**
 * A closed row that draws what is inside it when first opened, and keeps it after that so it stays as the reader left it.
 * A conversation is mostly steps nobody opens, and building every one of them is what made a long one slow to open.
 */
export function Disclosure({ className, summary, children }: { className: string; summary: ReactNode; children: () => ReactNode }) {
  const [drawn, setDrawn] = useState(false)
  // A click draws the content before the row opens, so both show in the same frame. The toggle covers every other way to open it.
  return <details className={className} onToggle={event => { if (event.currentTarget.open) setDrawn(true) }}>
    <summary onClick={() => setDrawn(true)}>{summary}</summary>
    {drawn && children()}
  </details>
}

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

function FileCaption({ path, onOpenFile }: { path: string; onOpenFile?: OpenFile }) {
  const file = onOpenFile && workspaceRelativePath(path)
  const content = <><FileCode size={14} aria-hidden /><code>{path}</code></>
  if (!file) return <div className="tool-caption">{content}</div>
  return <button type="button" className="tool-caption tool-file" title={`Open ${path}`}
    onClick={event => onOpenFile(file, event.currentTarget)}>{content}</button>
}

export function EditPreview({ path, oldText, newText, truncated, onOpenFile }: NonNullable<NonNullable<ToolStep["details"]>["edits"]>[number] & { onOpenFile?: OpenFile }) {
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
    <FileCaption path={path} onOpenFile={onOpenFile} />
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

function toolType({ name, details }: ToolStep) {
  if (details?.command || name === "Run command") return "command"
  if (details?.kind === "edit" || details?.edits?.length || /^Edit( file)?$/i.test(name)) return "edit"
  if (/^Read( file)?$/i.test(name)) return "read"
  if (/^Search( files)?$/i.test(name)) return "search"
  return "tool"
}

function groupTitle(tools: ToolStep[], omitted: number) {
  const counts = new Map<string, number>()
  for (const tool of tools) {
    const type = toolType(tool)
    counts.set(type, (counts.get(type) ?? 0) + 1)
  }
  if (omitted) counts.set("tool", omitted + (counts.get("tool") ?? 0))
  return [...counts].map(([type, n]) => `${n} ${type}${n === 1 ? "" : type === "search" ? "es" : "s"}`).join(", ")
}

function ToolTitle({ step, running }: { step: ToolStep; running: boolean }) {
  const { name, state, details } = step
  const live = running && state === "pending"
  const path = details?.edits?.[0]?.path ?? details?.path
  const file = path?.split("/").at(-1)
  const type = toolType(step)
  const label = type === "command" ? live ? "Running" : "Ran"
    : type === "edit" ? live ? "Editing" : state === "done" ? "Edited" : "Edit"
    : type === "read" ? live ? "Reading" : "Read"
    : type === "search" ? live ? "Searching" : "Searched"
    : name
  const subject = type === "command" ? details?.command?.split("\n", 1)[0] || "command"
    : details?.edits && details.edits.length > 1 ? `${details.edits.length} files`
    : file || (type === "edit" || type === "read" ? "file" : "")
  return <>
    <span className="tool-title">{label}{subject && <> <code>{subject}</code></>}</span>
    {state === "failed" && <span className="tool-failure">Failed</span>}
    {state === "pending" && !running && <span className="tool-incomplete">No result</span>}
  </>
}

function hasDetails({ details }: ToolStep) {
  return Boolean(details && (details.command || details.path || details.output || details.stderr ||
    details.exitCode !== undefined || details.edits?.length || details.editsTruncated))
}

const ToolContent = memo(function ToolContent({ step, running, onOpenFile }: { step: ToolStep; running: boolean; onOpenFile?: OpenFile }) {
  const { state, details } = step
  if (!details) return null
  const live = running && state === "pending"
  const outputLabel = state === "failed" && !details.stderr ? "Error output" : "Output"
  return <>
    {details.command && <div className="tool-preview">
      <div className="tool-caption"><Terminal size={14} aria-hidden />Command
        {details.exitCode !== undefined && <span>Exit code {details.exitCode}</span>}
      </div>
      <pre tabIndex={0} aria-label="Command">{details.command}</pre>
    </div>}
    {details.path && !details.command && !details.edits?.length &&
      // A search or an unnamed tool can point at a folder, which has no preview.
      <FileCaption path={details.path} onOpenFile={["read", "edit"].includes(toolType(step)) ? onOpenFile : undefined} />}
    {!details.command && details.exitCode !== undefined && <div className="tool-caption">Exit code {details.exitCode}</div>}
    {details.output && details.output !== details.stderr && <div className="tool-preview">
      <LiveOutputPre output={details.output} live={live} label={outputLabel} />
    </div>}
    {details.stderr && <div className="tool-preview">
      <LiveOutputPre output={details.stderr} live={live} label="Standard error" />
    </div>}
    {details.edits?.map((edit, i) => <EditPreview key={i} {...edit} onOpenFile={onOpenFile} />)}
    {details.editsTruncated && <p>Additional edits truncated.</p>}
  </>
})

const ToolCard = memo(function ToolCard({ step, running, onOpenFile }: { step: ToolStep; running: boolean; onOpenFile?: OpenFile }) {
  const title = <ToolTitle step={step} running={running} />
  if (!hasDetails(step)) return <div className="tool-heading">{title}</div>
  return <Disclosure className="tool-card" summary={<>{title}<ChevronRight size={14} aria-hidden /></>}>
    {() => <ToolContent step={step} running={running} onOpenFile={onOpenFile} />}
  </Disclosure>
})

function PlanList({ entries }: { entries: PlanEntry[] }) {
  return <ul className="plan-list" aria-label="Plan">
    {entries.map((entry, index) => {
      const Icon = entry.status === "completed" ? Check : Circle
      return <li key={index} data-status={entry.status}>
        <Icon size={13} fill={entry.status === "in_progress" ? "currentColor" : "none"} aria-hidden />
        <span>{entry.content}</span>
      </li>
    })}
  </ul>
}

export const SessionActivity = memo(function SessionActivity({ tools, omitted, thought, plan, reasoningTokens, running, active, thinking, onOpenFile }: {
  tools: ToolStep[]
  omitted: number
  thought?: string
  plan?: PlanEntry[]
  reasoningTokens?: number
  running: boolean
  active?: boolean
  thinking?: boolean
  onOpenFile?: OpenFile
}) {
  const total = tools.length + omitted
  const single = total === 1 && tools.length === 1 ? tools[0] : undefined
  const pending = active && tools.find(step => step.state === "pending")
  const failed = tools.filter(step => step.state === "failed").length
  const planSummary = plan?.length ? `Plan · ${plan.filter(entry => entry.status === "completed").length}/${plan.length} steps` : ""
  const focus = pending || (!(active && thinking) && single)
  const title = focus
    ? <ToolTitle step={focus} running={running} />
    : <span>{active && thinking ? "Thinking…" : total ? groupTitle(tools, omitted) : planSummary || "Reasoning"}</span>
  const summary = <>
    {active && <LoaderCircle size={14} className="spinning" aria-hidden />}
    {title}
    {!single && failed > 0 && <span className="tool-failure">{failed} failed</span>}
  </>
  if (single && !hasDetails(single) && !plan && !thought && !reasoningTokens) {
    return <div className="session-activity tool-heading" role={active ? "status" : undefined}>{summary}</div>
  }
  if (!total && !plan && !thought && !reasoningTokens) return null
  return <Disclosure className="session-activity"
    summary={<><span className="activity-label" role={active ? "status" : undefined}>{summary}</span><ChevronRight size={14} aria-hidden /></>}>
    {() => <div className="activity-body">
      {plan && <PlanList entries={plan} />}
      {thought && <pre className="thought-body" tabIndex={0} aria-label="Reasoning">{thought}</pre>}
      {omitted > 0 && <p>{omitted} earlier tool {omitted === 1 ? "call" : "calls"} omitted.</p>}
      {single ? <ToolContent step={single} running={running} onOpenFile={onOpenFile} /> : tools.length > 0 &&
        <ol>{tools.map(step => <li key={step.id}><ToolCard step={step} running={running} onOpenFile={onOpenFile} /></li>)}</ol>}
      {reasoningTokens && <p>{number.format(reasoningTokens)} reasoning token{reasoningTokens === 1 ? "" : "s"}</p>}
    </div>}
  </Disclosure>
})
