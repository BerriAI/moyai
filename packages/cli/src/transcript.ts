import type { SessionEvent } from "./client"
import { markdownLine, truncate, type Theme } from "./theme"

export type LineKind = "user" | "assistant" | "tool" | "info" | "error"
export interface Line { kind: LineKind; text: string }
export interface PendingApproval { id: string; toolName: string; summary: string }

const RESULT_LINES = 4
const DIFF_LINES = 12
// The record glyph has no text form in most Linux and Windows terminal fonts.
export const BULLET = process.platform === "darwin" ? "⏺" : "●"
const squash = (text: string) => text.replace(/\s+/g, "")
const text = (value: unknown) => typeof value === "string" ? value : ""

/** Events that end a run, as the web UI reads them. */
export function endsRun({ kind, payload }: SessionEvent): boolean {
  return kind === "assistant_message" || kind === "error"
    || (kind === "status" && ["idle", "error", "interrupted"].includes(String(payload.status)))
}

interface Details {
  command?: string
  path?: string
  output?: string
  stderr?: string
  edits?: { path: string; oldText: string | null; newText: string }[]
}

function toolTitle(name: unknown, details: Details | undefined): string {
  if (details?.command) return `Bash(${truncate(details.command.replace(/\s+/g, " "), 100)})`
  const label = truncate(text(name).replace(/^mcp__/, "").replace(/\s+/g, " ") || "Tool", 60)
  return details?.path ? `${label}(${details.path})` : label
}

/** Turns a session's events into terminal lines in the style of a coding agent's transcript. */
export class Transcript {
  /** The unfinished last line of a streaming reply. */
  pending = ""
  /** What the agent is doing now, for the spinner. */
  activity = "Working"
  readonly liveRuns = new Set<string>()
  readonly approvals = new Map<string, PendingApproval>()
  lastSeq = 0

  private open = false
  private started = false
  private buffer = ""
  private printed = ""
  private markdown = { fence: false }
  private lastCall = ""
  private readonly calls = new Map<string, string>()
  /** Messages already shown when they were typed. */
  private readonly echoed: string[] = []

  constructor(private readonly theme: Theme, private readonly styled = true) {}

  get busy(): boolean { return this.liveRuns.size > 0 }

  /** Shows a message as sent, so its event isn't shown a second time. */
  sent(message: string): Line[] {
    this.echoed.push(message)
    return this.user(message)
  }

  /** The message never reached the server, so no event will follow it. */
  unsent(message: string) {
    const at = this.echoed.indexOf(message)
    if (at >= 0) this.echoed.splice(at, 1)
  }

  private user(message: string): Line[] {
    return [...message.split("\n").map((line, index): Line => ({ kind: "user", text: this.theme.band(`${index ? " " : ">"} ${line} `) })), { kind: "user", text: "" }]
  }

  private assistantLine(line: string): Line {
    if (this.started && !line.trim()) return { kind: "assistant", text: "" }
    const lead = this.started ? "  " : `${this.theme.accent(BULLET)} `
    this.started = true
    return { kind: "assistant", text: lead + (this.styled ? markdownLine(line, this.theme, this.markdown) : line) }
  }

  private stream(chunk: string): Line[] {
    this.open = true
    this.printed += chunk
    this.buffer += chunk
    const lines = this.buffer.split("\n")
    this.buffer = lines.pop()!
    const out: Line[] = []
    // A reply's leading blank lines would separate the bullet from its text.
    for (const line of lines) if (this.started || line.trim()) out.push(this.assistantLine(line))
    this.pending = this.buffer ? (this.started ? "  " : `${this.theme.accent(BULLET)} `) + this.buffer : ""
    return out
  }

  private close(): Line[] {
    if (!this.open) return []
    const out = this.buffer.trim() ? [this.assistantLine(this.buffer)] : []
    const any = this.started
    this.open = this.started = false
    this.buffer = this.pending = ""
    this.markdown = { fence: false }
    return any ? [...out, { kind: "assistant", text: "" }] : out
  }

  private block(message: string): Line[] {
    if (!message.trim() || squash(this.printed).includes(squash(message))) return []
    return [...this.stream(message), ...this.close()]
  }

  private result(payload: SessionEvent["payload"]): Line[] {
    const { theme } = this
    const details = payload.details as Details | undefined
    const failed = payload.isError === true
    const callId = text(payload.callId)
    const out: Line[] = []
    // Results of parallel calls can arrive out of order.
    if (callId !== this.lastCall && this.calls.has(callId)) out.push({ kind: "tool", text: `${theme.muted(BULLET)} ${theme.muted(this.calls.get(callId)!)}` })
    this.calls.delete(callId)
    const rows: string[] = []
    for (const edit of details?.edits ?? []) {
      const removed = edit.oldText ? edit.oldText.split("\n") : [], added = edit.newText ? edit.newText.split("\n") : []
      rows.push(`${edit.oldText === null ? "Wrote" : "Updated"} ${theme.bold(edit.path)} with ${added.length} addition${added.length === 1 ? "" : "s"} and ${removed.length} removal${removed.length === 1 ? "" : "s"}`)
      const diff = [...removed.map(line => theme.danger(`- ${line}`)), ...added.map(line => theme.success(`+ ${line}`))]
      rows.push(...diff.slice(0, DIFF_LINES))
      if (diff.length > DIFF_LINES) rows.push(theme.muted(`… +${diff.length - DIFF_LINES} lines`))
    }
    if (!rows.length) {
      const output = (details?.output ?? text(payload.output)).trimEnd() || details?.stderr?.trimEnd() || ""
      const lines = output ? output.split("\n") : [failed ? "Failed" : "Done"]
      rows.push(...lines.slice(0, RESULT_LINES).map(line => failed ? theme.danger(truncate(line, 200)) : theme.muted(truncate(line, 200))))
      if (lines.length > RESULT_LINES) rows.push(theme.muted(`… +${lines.length - RESULT_LINES} lines`))
    }
    out.push(...rows.map((row, index): Line => ({ kind: "tool", text: `${index ? "     " : `  ${theme.muted("⎿")}  `}${row}` })), { kind: "tool", text: "" })
    return out
  }

  /** The lines an event adds to the transcript. */
  push(event: SessionEvent): Line[] {
    const { theme } = this
    const { kind, payload, runId } = event
    this.lastSeq = Math.max(this.lastSeq, event.seq)
    const terminal = endsRun(event)
    if (runId && !terminal) this.liveRuns.add(runId)
    const out: Line[] = []
    const info = (message: string) => out.push({ kind: "info", text: theme.muted(message) }, { kind: "info", text: "" })

    if (kind === "assistant_delta") {
      this.activity = "Writing"
      out.push(...this.stream(text(payload.text)))
    } else if (kind === "thought_delta") {
      this.activity = "Thinking"
    } else {
      // Anything else ends the paragraph being streamed.
      const streamed = this.open
      out.push(...this.close())
      if (kind === "assistant_segment") {
        if (!streamed) out.push(...this.block(text(payload.text)))
      } else if (kind === "assistant_message") {
        out.push(...this.block(text(payload.text)))
      } else if (kind === "user_message") {
        const message = text(payload.text)
        const at = this.echoed.indexOf(message)
        if (at >= 0) this.echoed.splice(at, 1)
        else if (payload.automatic !== true && message) out.push(...this.user(message))
        this.printed = ""
      } else if (kind === "tool_call") {
        const callId = text(payload.callId)
        if (callId && !this.calls.has(callId)) {
          const title = toolTitle(payload.name, payload.details as Details | undefined)
          this.calls.set(callId, title)
          this.lastCall = callId
          this.activity = "Running tools"
          out.push({ kind: "tool", text: `${theme.accent(BULLET)} ${theme.bold(title)}` })
        }
      } else if (kind === "tool_result") {
        out.push(...this.result(payload))
        this.activity = "Working"
      } else if (kind === "plan" && Array.isArray(payload.entries) && payload.entries.length) {
        out.push({ kind: "tool", text: `${theme.accent(BULLET)} ${theme.bold("Update Todos")}` })
        out.push(...(payload.entries as { content?: unknown; status?: unknown }[]).map((entry, index): Line => {
          const done = entry.status === "completed", active = entry.status === "in_progress"
          const label = text(entry.content)
          return { kind: "tool", text: `${index ? "     " : `  ${theme.muted("⎿")}  `}${done ? theme.success("☒") : "☐"} ${done ? theme.muted(label) : active ? theme.bold(label) : label}` }
        }), { kind: "tool", text: "" })
      } else if (kind === "approval_request" && typeof payload.approvalId === "string") {
        this.approvals.set(payload.approvalId, { id: payload.approvalId, toolName: text(payload.toolName) || "Tool", summary: text(payload.summary) })
      } else if (kind === "approval_decision" || kind === "approval_expired") {
        this.approvals.delete(text(payload.approvalId))
      } else if (kind === "error") {
        out.push({ kind: "error", text: `${theme.danger(BULLET)} ${theme.danger(text(payload.message) || "The turn failed.")}` }, { kind: "error", text: "" })
      } else if (kind === "status") {
        if (payload.status === "interrupted") out.push({ kind: "info", text: `  ${theme.muted("⎿")}  ${theme.danger("Interrupted")}` }, { kind: "info", text: "" })
        else if (payload.status === "queued") this.activity = "Queued"
        else if (text(payload.message).trim()) info(text(payload.message))
      } else if (kind === "sandbox_allocated" || kind === "sandbox_resumed") {
        this.activity = "Starting sandbox"
      } else if (kind === "harness_switched") {
        info(`Switched to ${text(payload.harnessId) || "another harness"}`)
      } else if (kind === "artifact_published" || kind === "preview_published" || kind === "shared_file" || kind === "generated_image") {
        const label = kind === "artifact_published" ? "Published" : kind === "preview_published" ? "Preview" : kind === "shared_file" ? "Shared" : "Image"
        info(`${label}: ${text(payload.url) || text(payload.title) || text(payload.name)}`)
      }
    }

    if (terminal && runId) {
      this.liveRuns.delete(runId)
      this.printed = ""
      this.activity = "Working"
      if (!this.liveRuns.size) this.approvals.clear()
    }
    return out
  }
}
