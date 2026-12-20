import React from "react"
import { FileCode, Terminal } from "lucide-react"
import type { Approval } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { ErrorNotice, errorMessage } from "./ManagementUI"

function Diff({ text }: { text: string }) {
  return <pre className="approval-diff">{text.split("\n").map((line, index) =>
    <span key={index} data-change={line[0]}>{line}{"\n"}</span>)}</pre>
}

// Render the agent's actual arguments as text. Never treat commands, paths or
// instructions in an approval as Markdown or executable links.
function Arguments({ value }: { value: unknown }) {
  if (Array.isArray(value) && value.length) {
    return <ol>{value.map((item, index) => <li key={index}><Arguments value={item} /></li>)}</ol>
  }
  if (!value || typeof value !== "object") return <pre>{value === "" ? '""' : String(value)}</pre>
  const entries = Object.entries(value)
  if (!entries.length) return <code>{Array.isArray(value) ? "[]" : "{}"}</code>
  return <div className="approval-fields">
    {entries.map(([key, field]) => {
      if (typeof field === "string" && field) {
        if (["file", "path", "file_path"].includes(key)) {
          return <code key={key} className="approval-path"><FileCode size={15} />{field}</code>
        }
        if (["change", "diff", "patch"].includes(key)) return <Diff key={key} text={field} />
        if (key === "command") return <pre key={key} className="approval-command"><Terminal size={15} />{field}</pre>
      }
      return <div key={key} className="approval-field">
        <span>{key.replace(/_/g, " ")}</span>
        <Arguments value={field} />
      </div>
    })}
  </div>
}

function ApprovalInput({ input }: { input: Approval["input"] }) {
  // ACP sends a tool envelope, while some requests carry direct arguments.
  if (!("toolCallId" in input)) return <Arguments value={input} />
  const { rawInput, content, locations } = input
  const blocks = Array.isArray(content) ? content : []
  const hasDiff = blocks.some(block => block?.type === "diff")
  return <>
    {blocks.map((block, index) => {
      if (block?.type === "diff" && typeof block.newText === "string") {
        const before = typeof block.oldText === "string" ? block.oldText.split("\n").map((line: string) => "- " + line) : []
        const after = block.newText.split("\n").map((line: string) => "+ " + line)
        return <Arguments key={index} value={{ path: block.path, change: [...before, ...after].join("\n") }} />
      }
      if (block?.content?.type === "text") return <pre key={index}>{block.content.text}</pre>
      return null
    })}
    {rawInput != null && (hasDiff
      ? <details><summary>Tool input</summary><Arguments value={rawInput} /></details>
      : <Arguments value={rawInput} />)}
    {!hasDiff && rawInput == null && Array.isArray(locations) && locations.length > 0 && <Arguments value={locations} />}
  </>
}

export function ApprovalRequest({ approval, onDecide, yoloAllowed = true }: {
  approval: Approval
  yoloAllowed?: boolean
  onDecide: (approvalId: string, approved: boolean, always?: boolean) => Promise<void>
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  async function decide(approved: boolean, always = false) {
    if (busy) return
    setBusy(true)
    setError("")
    try { await onDecide(approval.id, approved, always) }
    catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const { toolName, summary, input } = approval
  const title = /^edit( file)?$/i.test(toolName) ? "Apply this edit?"
    : /^(bash|shell|run command)$/i.test(toolName) ? "Run this command?" : toolName
  const description = summary !== input.kind && summary !== toolName && summary !== "Harness requested tool permission"
  return <section className="approval-request" id={`approval-${approval.id}`} tabIndex={-1} aria-label="Approval required">
    <div>
      <h2>{title}</h2>
      {description && <p>{summary}</p>}
    </div>
    {Object.keys(input).length > 0 && <div className="approval-preview">
      <ApprovalInput input={input} />
    </div>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <div className="management-actions">
      <Button disabled={busy} onClick={() => void decide(true)}>Allow once</Button>
      {yoloAllowed && <Button disabled={busy} variant="outline" title="Approve this and switch the session to YOLO mode, so it stops asking"
        onClick={() => void decide(true, true)}>Always allow (YOLO)</Button>}
      <Button disabled={busy} variant="outline" onClick={() => void decide(false)}>Deny</Button>
    </div>
  </section>
}
