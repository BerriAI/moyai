import React from "react"
import { Check, ChevronDown, FileCode, Terminal, Wrench, Zap } from "lucide-react"
import { DropdownMenu } from "radix-ui"
import { MenuTrigger } from "./MenuTrigger"
import { PageBehind } from "./PageBehind"
import { approvalReference, TEST_PASSWORD_TOOL, type Approval } from "@moyai/shared"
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
        if (key === "command") return <pre key={key} className="approval-command"><span aria-hidden>$</span>{field}</pre>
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

// ACP tool kinds. A summary equal to one of these adds nothing to the title.
const TOOL_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"])

function approvalTitle({ toolName, input }: Approval): { title: string; Icon: typeof Terminal } {
  const kind = "kind" in input && typeof input.kind === "string" ? input.kind : ""
  if (kind === "execute" || /^(bash|shell|run command|execute)$/i.test(toolName)) return { title: "Run command", Icon: Terminal }
  if (kind === "edit" || /^edit( file)?$/i.test(toolName)) return { title: "Edit file", Icon: FileCode }
  return { title: toolName, Icon: Wrench }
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

  const { summary, input } = approval
  const { title, Icon } = approvalTitle(approval)
  const testPassword = approval.toolName === TEST_PASSWORD_TOOL
  const description = !TOOL_KINDS.has(summary) && summary !== approval.toolName && summary !== title
    && summary !== "Harness requested tool permission"
  // Enter allows and Escape denies while the card itself has focus, as in terminal harnesses.
  function onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.target !== event.currentTarget) return
    if (event.key === "Enter") { event.preventDefault(); void decide(true) }
    if (event.key === "Escape") { event.preventDefault(); void decide(false) }
  }
  return <section className="approval-request" id={`approval-${approval.id}`} tabIndex={-1} aria-label="Approval required"
    onKeyDown={onKeyDown} aria-busy={busy || undefined}>
    <header className="approval-header">
      <Icon size={16} aria-hidden />
      <h2>{title}</h2>
      <small className="management-muted">{approvalReference(approval.id)}</small>
      <span className="approval-status">Needs approval</span>
    </header>
    {description && <p className="approval-summary">{summary}</p>}
    {Object.keys(input).length > 0 && <div className="approval-preview">
      <ApprovalInput input={input} />
    </div>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <footer className="approval-actions">
      <Button size="sm" variant="ghost" disabled={busy} aria-keyshortcuts="Escape" onClick={() => void decide(false)}>
        Deny<kbd aria-hidden>Esc</kbd>
      </Button>
      <div className="approval-allow" role="group" aria-label="Allow">
        <Button size="sm" disabled={busy} aria-keyshortcuts="Enter" onClick={() => void decide(true)}>{testPassword ? "Approve" : "Allow once"}<kbd aria-hidden>⏎</kbd></Button>
        {yoloAllowed && !testPassword && <DropdownMenu.Root>
          <MenuTrigger asChild>
            <Button size="icon-sm" disabled={busy} aria-label="More allow options"><ChevronDown size={15} /></Button>
          </MenuTrigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="menu approval-menu" align="end" sideOffset={6} collisionPadding={8}>
              <DropdownMenu.Item onSelect={() => void decide(true)}>
                <Check size={15} /><span><strong>Allow once</strong><small>Ask again next time</small></span>
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => void decide(true, true)}>
                <Zap size={15} /><span><strong>Always allow</strong><small>Switch this session to YOLO and stop asking</small></span>
              </DropdownMenu.Item>
              <PageBehind scrim />
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>}
      </div>
    </footer>
  </section>
}
