import {
  GeneratedImageName, joinTextSegments, PLAN_LIMITS, PlanEntrySchema, THOUGHT_STREAM_LIMITS, TOOL_ACTIVITY_LIMITS, ToolActivityDetailsSchema,
  type PlanEntry, type SessionEvent, type ToolActivityDetails,
} from "@moyai/shared"

export interface ToolStep {
  id: string
  name: string
  state: "pending" | "done" | "failed"
  details?: ToolActivityDetails
}

export const MAX_TOOL_CARDS = 200
const MAX_CHANGED_FILES = 100

interface Activity {
  kind: "activity"
  id: string
  runId: string | null
  tools: ToolStep[]
  omitted: number
  notes: string[]
  thought?: string
  thinking?: boolean
  plan?: PlanEntry[]
  reasoningTokens?: number
  finished: boolean
}

type Message = { kind: "message"; event: SessionEvent; text: string }
type Entry = Activity | Message | { kind: "image"; id: string; sessionId: string; name: string }
interface Turn {
  activityId?: string
  streaming?: Message
  tools: Map<string, ToolStep>
  evictedTools?: Set<string>
}

// ACP titles may contain commands or arguments. Only display short tool identifiers.
export function toolLabel(title: unknown, details?: ToolActivityDetails): string {
  if (details?.command || (details?.kind === "execute" && !details.path)) return "Run command"
  const fallback = details?.kind === "edit" ? "Edit file" : "Tool"
  if (typeof title !== "string") return fallback
  const name = title.replace(/^(?:mcp__)?(?:litellm|skills|images|moyai)(?::\s*|__|\.|\s+)/i, "")
  if (/^Computer · (browser|desktop|capture|request_handoff)$/.test(name)) return name.replace("_", " ")
  if (/^(run|exec|bash|shell|terminal)(?=$|[\s_:(-])/i.test(name)) return "Run command"
  if (/^[a-z][a-z0-9]*(?:[_ -]{1,2}[a-z][a-z0-9]*){0,6}$/i.test(name) && name.length <= 52 && !/[a-z0-9]{20}/i.test(name)) {
    const label = name.replace(/[_-]+/g, " ")
    return label.charAt(0).toUpperCase() + label.slice(1)
  }
  if (/^(read|opened|cat|head|tail)\b/i.test(name)) return "Read file"
  if (/^(list|ls)\b/i.test(name)) return "List files"
  if (/^(edit|write|patch|apply_patch)\b/i.test(name)) return "Edit file"
  if (/^(search|find|grep|rg)\b/i.test(name)) return "Search"
  return fallback
}

function reasoningTokens(usage: unknown) {
  if (!usage || typeof usage !== "object" || !("thoughtTokens" in usage)) return
  const n = usage.thoughtTokens
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined
}

function toolDetails(value: unknown) {
  if (!value || typeof value !== "object") return undefined
  if ("edits" in value && Array.isArray(value.edits) && value.edits.length > TOOL_ACTIVITY_LIMITS.edits) return undefined
  const result = ToolActivityDetailsSchema.safeParse(value)
  return result.success ? result.data : undefined
}

const messageKey = (id: string) => `message:${id}`
const activityKey = (id: string) => `activity:${id}`

function planEntries(value: unknown): PlanEntry[] | undefined {
  if (!Array.isArray(value) || value.length > PLAN_LIMITS.entries) return undefined
  if (value.length === 0) return []
  const parsed: PlanEntry[] = []
  for (const item of value) {
    const result = PlanEntrySchema.safeParse(item)
    if (result.success) parsed.push(result.data)
  }
  return parsed.length > 0 ? parsed : undefined
}

function appendBoundedThought(current: string, delta: string): string {
  if (!delta || current.length >= THOUGHT_STREAM_LIMITS.maxBytes) return current
  const combined = current + delta
  if (combined.length <= THOUGHT_STREAM_LIMITS.maxBytes) return combined
  return combined.slice(0, THOUGHT_STREAM_LIMITS.maxBytes - 15) + "\n[… truncated]"
}

export function createSessionTimeline(events: SessionEvent[] = []) {
  const items = new Map<string, Entry>()
  const turns = new Map<string | null, Turn>()
  const cards = new Map<string, { turn: Turn; callId: string }>()
  const paths = new Set<string>()
  let filesTruncated = false
  const pendingTasks = new Map<unknown, string>()
  const finishedTasks = new Set<unknown>()
  let lastUserMessageId: string | undefined
  let completedTurn: string | undefined

  function activity(turn: Turn, event: SessionEvent): Activity {
    const current = turn.activityId ? items.get(activityKey(turn.activityId)) as Activity : undefined
    return current ?? { kind: "activity", id: event.id, runId: event.runId, tools: [], notes: [], omitted: 0, finished: event.runId === null }
  }

  function setActivity(turn: Turn, entry: Activity) {
    turn.activityId = entry.id
    items.set(activityKey(entry.id), entry)
  }

  function append(event: SessionEvent) {
    const { kind, payload, runId } = event
    if (kind === "task_result") {
      finishedTasks.add(payload.taskId)
      const pending = pendingTasks.get(payload.taskId)
      if (pending) items.delete(messageKey(pending))
      pendingTasks.delete(payload.taskId)
    } else if (kind === "task_started") {
      if (finishedTasks.has(payload.taskId)) return false
      pendingTasks.set(payload.taskId, event.id)
    } else if (!["user_message", "generated_image", "tool_call", "tool_result", "thought_delta", "plan", "assistant_delta", "assistant_message", "error", "status", "harness_switched"].includes(kind)) {
      return false
    }
    const turnId = runId ?? (typeof payload.sourceRunId === "string" ? payload.sourceRunId : null)
    // Older copied transcripts only have prompt boundaries.
    let turn = turns.get(turnId)
    if (!turn || (turnId === null && kind === "user_message")) {
      turn = { tools: new Map() }
      turns.set(turnId, turn)
    }
    if (kind === "generated_image") {
      const name = GeneratedImageName.safeParse(payload.name)
      const sessionId = typeof payload.sourceSession === "string" ? payload.sourceSession : event.sessionId
      if (!name.success) return false
      items.set(messageKey(event.id), { kind: "image", id: event.id, sessionId, name: name.data })
      return true
    }
    if (kind === "tool_call" || kind === "tool_result") {
      if (typeof payload.callId !== "string" || !payload.callId) return false
      const key = payload.callId
      const step = turn.tools.get(key)
      if (kind === "tool_result") {
        const details = toolDetails(payload.details)
        let filesChanged = false
        if (payload.isError === false && details?.edits) {
          for (const { path } of details.edits) {
            if (paths.has(path)) continue
            if (paths.size < MAX_CHANGED_FILES) {
              paths.add(path)
              filesChanged = true
            } else if (!filesTruncated) {
              filesTruncated = true
              filesChanged = true
            }
          }
          if (details.editsTruncated && !filesTruncated) {
            filesTruncated = true
            filesChanged = true
          }
        }
        if (step) {
          const entry = activity(turn, event)
          const combined = details ? { ...step.details, ...details } : step.details
          const name = combined?.command || step.name === "Tool"
            ? toolLabel(undefined, combined) : step.name
          const next: ToolStep = { ...step, name, state: payload.isError ? "failed" : "done",
            details: combined }
          turn.tools.set(key, next)
          setActivity(turn, { ...entry, tools: entry.tools.map(tool => tool === step ? next : tool) })
          return true
        }
        return filesChanged
      } else if (step && step.state === "pending") {
        const details = toolDetails(payload.details)
        if (!details) return false
        const entry = activity(turn, event)
        const next: ToolStep = { ...step, details: { ...step.details, ...details } }
        turn.tools.set(key, next)
        setActivity(turn, { ...entry, tools: entry.tools.map(tool => tool === step ? next : tool) })
        return true
      } else if (!step && !cards.has(event.id) && !turn.evictedTools?.has(key)) {
        if (cards.size >= MAX_TOOL_CARDS) {
          const oldestId = cards.keys().next().value!
          const oldest = cards.get(oldestId)!
          cards.delete(oldestId)
          oldest.turn.tools.delete(oldest.callId)
          ;(oldest.turn.evictedTools ??= new Set()).add(oldest.callId)
          const entry = activity(oldest.turn, event)
          setActivity(oldest.turn, { ...entry, omitted: entry.omitted + 1,
            tools: entry.tools.filter(tool => tool.id !== oldestId) })
        }
        const entry = activity(turn, event)
        const details = toolDetails(payload.details)
        const next: ToolStep = { id: event.id, name: toolLabel(payload.name, details), state: "pending", details }
        cards.set(next.id, { turn, callId: key })
        turn.tools.set(key, next)
        // Only a new call starts another step. Results can arrive mid-answer.
        const streaming = turn.streaming
        if (streaming) items.delete(messageKey(streaming.event.id))
        turn.streaming = undefined
        setActivity(turn, { ...entry, thinking: false, tools: [...entry.tools, next],
          notes: streaming ? [...entry.notes, streaming.text] : entry.notes })
        return true
      }
      return false
    }
    if (kind === "thought_delta") {
      if (typeof payload.text !== "string" || !payload.text) return false
      const entry = activity(turn, event)
      const nextThought = appendBoundedThought(entry.thought ?? "", payload.text)
      if (nextThought === entry.thought && entry.thinking) return false
      setActivity(turn, { ...entry, thought: nextThought, thinking: !entry.finished })
      return true
    }
    if (kind === "plan") {
      const entries = planEntries(payload.entries)
      if (!entries) return false
      const entry = activity(turn, event)
      setActivity(turn, { ...entry, plan: entries.length > 0 ? entries : undefined })
      return true
    }
    let text = String(payload.text ?? payload.message ?? "")
    if (kind === "assistant_delta") {
      if (turn.activityId) {
        const entry = activity(turn, event)
        if (entry.thinking) setActivity(turn, { ...entry, thinking: false })
      }
      const current = turn.streaming
      const message: Message = current ? { ...current, text: current.text + text } : { kind: "message", event, text }
      turn.streaming = message
      items.set(messageKey(message.event.id), message)
      return true
    } else if (kind === "assistant_message" || kind === "error" || (kind === "status" && payload.status === "interrupted")) {
      if (runId !== null) completedTurn = event.id
      const count = reasoningTokens(payload.usage)
      const segments = kind === "assistant_message" && Array.isArray(payload.segments)
        ? payload.segments.filter((segment): segment is string => typeof segment === "string" && Boolean(segment.trim()))
        : []
      const noFinalSegment = text === "" && segments.length > 0 && Array.isArray(payload.segments) && payload.segments.at(-1) === ""
      const entry = count || turn.activityId || segments.length > 1 || noFinalSegment ? activity(turn, event) : undefined
      let notes = entry?.notes ?? []
      const delta = turn.streaming
      if (kind === "assistant_message") {
        if (delta) items.delete(messageKey(delta.event.id))
        if (entry && noFinalSegment) {
          notes = segments
        } else if (entry && segments.length > 1) {
          notes = segments.slice(0, -1)
          text = segments[segments.length - 1]
        } else if (entry && entry.notes.length) {
          // Some adapters concatenate progress with the answer. Only separate
          // them when we can reconstruct the final message character for character.
          const progress = entry.notes.join("")
          if (delta?.text.trim() && progress + delta.text === text) text = delta.text
          else if (text.startsWith(progress) || text.startsWith(joinTextSegments(entry.notes))) notes = []
        }
      }
      if (entry) setActivity(turn, { ...entry, notes, reasoningTokens: count, thinking: false, finished: true })
      turns.delete(turnId)
    } else if (kind === "status") {
      // Runner notices such as an unavailable adapter don't end the turn.
      if (!text.trim()) return false
    }
    if (kind === "user_message") lastUserMessageId = event.id
    items.set(messageKey(event.id), { kind: "message", event, text })
    return true
  }

  for (const event of events) append(event)
  return { append, snapshot: () => ({ items: [...items.values()], files: [...paths], filesTruncated, lastUserMessageId, completedTurn }) }
}

export type SessionTimeline = ReturnType<ReturnType<typeof createSessionTimeline>["snapshot"]>

export function sessionTimeline(events: SessionEvent[]) {
  return createSessionTimeline(events).snapshot().items
}
