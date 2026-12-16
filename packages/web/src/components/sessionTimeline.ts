import { GeneratedImageName, type SessionEvent } from "@moyai/shared"

export interface ToolStep {
  name: string
  state: "pending" | "done" | "failed"
}

interface Activity {
  kind: "activity"
  id: string
  runId: string | null
  tools: ToolStep[]
  notes: string[]
  reasoningTokens?: number
  finished: boolean
}

type Message = { kind: "message"; event: SessionEvent; text: string }
type Entry = Activity | Message | { kind: "image"; id: string; sessionId: string; name: string }
interface Turn {
  activity?: Activity
  streaming?: Message
  tools: Map<string, ToolStep>
}

// ACP titles may contain commands or arguments. Only display short tool identifiers.
export function toolLabel(title: unknown): string {
  if (typeof title !== "string") return "Tool"
  const name = title.replace(/^(?:mcp__)?(?:litellm|skills|images|moyai)(?::\s*|__|\.|\s+)/i, "")
  if (/^Computer · (browser|desktop|capture|request_handoff)$/.test(name)) return name.replace("_", " ")
  if (/^(run|exec|bash|shell|terminal)\b/i.test(name)) return "Run command"
  if (/^[a-z][a-z0-9]*(?:[_ -]{1,2}[a-z][a-z0-9]*){0,6}$/i.test(name) && name.length <= 52 && !/[a-z0-9]{20}/i.test(name)) {
    const label = name.replace(/[_-]+/g, " ")
    return label.charAt(0).toUpperCase() + label.slice(1)
  }
  if (/^(read|opened)\b/i.test(name)) return "Read file"
  if (/^(edit|write|patch)\b/i.test(name)) return "Edit file"
  if (/^(search|find|grep)\b/i.test(name)) return "Search"
  return "Tool"
}

function reasoningTokens(usage: unknown) {
  if (!usage || typeof usage !== "object" || !("thoughtTokens" in usage)) return
  const n = usage.thoughtTokens
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined
}

// One disclosure per run. A result updates its call in place, including when calls overlap.
export function sessionTimeline(events: SessionEvent[]) {
  const items: Entry[] = []
  const turns = new Map<string | null, Turn>()
  const replaced = new Set<Message>()
  const finishedTasks = new Set(events.filter(e => e.kind === "task_result").map(e => e.payload.taskId))

  function activity(turn: Turn, event: SessionEvent): Activity {
    if (turn.activity) return turn.activity
    const entry: Activity = { kind: "activity", id: event.id, runId: event.runId, tools: [], notes: [], finished: event.runId === null }
    turn.activity = entry
    items.push(entry)
    return entry
  }

  for (const event of events) {
    const { kind, payload, runId } = event
    // Switching agents copies the transcript without run IDs. Each copied
    // prompt starts another historical turn, even if tool IDs are reused.
    let turn = turns.get(runId)
    if (!turn || (runId === null && kind === "user_message")) {
      turn = { tools: new Map() }
      turns.set(runId, turn)
    }
    if (kind === "generated_image") {
      const name = GeneratedImageName.safeParse(payload.name)
      const sessionId = typeof payload.sourceSession === "string" ? payload.sourceSession : event.sessionId
      if (name.success) items.push({ kind: "image", id: event.id, sessionId, name: name.data })
      continue
    }
    if (kind === "tool_call" || kind === "tool_result") {
      const key = String(payload.callId)
      const step = turn.tools.get(key)
      if (kind === "tool_result") {
        if (step) step.state = payload.isError ? "failed" : "done"
      } else if (!step) {
        const entry = activity(turn, event)
        const next: ToolStep = { name: toolLabel(payload.name), state: "pending" }
        entry.tools.push(next)
        turn.tools.set(key, next)
        // Only a new call starts another step. Results can arrive mid-answer.
        if (turn.streaming) {
          entry.notes.push(turn.streaming.text)
          replaced.add(turn.streaming)
          turn.streaming = undefined
        }
      }
      continue
    }
    let text = String(payload.text ?? payload.message ?? "")
    if (kind === "assistant_delta") {
      const current = turn.streaming
      if (current) current.text += text
      else {
        const message: Message = { kind: "message", event, text }
        turn.streaming = message
        items.push(message)
      }
      continue
    } else if (kind === "assistant_message" || kind === "error" || (kind === "status" && payload.status === "interrupted")) {
      const count = reasoningTokens(payload.usage)
      const entry = count ? activity(turn, event) : turn.activity
      if (entry) {
        entry.reasoningTokens = count
        entry.finished = true
      }
      const delta = turn.streaming
      if (kind === "assistant_message") {
        if (delta) replaced.add(delta)
        // Some adapters concatenate progress with the answer. Only separate
        // them when we can reconstruct the final message character for character.
        if (entry && entry.notes.length) {
          const progress = entry.notes.join("")
          if (delta?.text.trim() && progress + delta.text === text) text = delta.text
          else if (text.startsWith(progress)) entry.notes = []
        }
      }
      turns.delete(runId)
    } else if (kind === "status") {
      // Runner notices such as an unavailable adapter don't end the turn.
      if (!text.trim()) continue
    } else if (kind === "task_started") {
      if (finishedTasks.has(payload.taskId)) continue
    } else if (kind !== "user_message" && kind !== "task_result" && kind !== "harness_switched") continue
    items.push({ kind: "message", event, text })
  }
  return items.filter(item => item.kind !== "message" || !replaced.has(item))
}
