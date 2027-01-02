import {
  ArtifactPublication, PreviewPublication, GeneratedImageName, SharedFile, joinTextSegments, PLAN_LIMITS, PlanEntrySchema, TalkTurnSchema, THOUGHT_STREAM_LIMITS, TOOL_ACTIVITY_LIMITS, ToolActivityDetailsSchema, toolLabel,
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
  thought?: string
  plan?: PlanEntry[]
  reasoningTokens?: number
  thinking?: boolean
  finished: boolean
}

type Message = { kind: "message"; event: SessionEvent; text: string; reasoningTokens?: number; taskStartedAt?: string }
type Entry = Activity | Message | { kind: "image"; id: string; sessionId: string; name: string }
  | { kind: "media"; id: string; sessionId: string; file: SharedFile }
  | { kind: "artifact"; id: string; artifact: ArtifactPublication }
  | { kind: "preview"; id: string; preview: PreviewPublication }
  | { kind: "page"; id: string; artifactId: string }
interface Turn {
  /** The row key of each activity. Keeping the string saves building and hashing it again for every lookup. */
  activities: string[]
  messages: Message[]
  segmentStart: number
  tools: Map<string, { step: ToolStep; activity: string }>
  evictedTools?: Set<string>
}

export { toolLabel }

function reasoningTokens(usage: unknown) {
  if (!usage || typeof usage !== "object" || !("thoughtTokens" in usage)) return
  const n = usage.thoughtTokens
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false
  const proto: unknown = Object.getPrototypeOf(value)
  // The schema turns away anything that looks like a promise.
  return (proto === Object.prototype || proto === null) && typeof (value as { then?: unknown }).then !== "function"
}

/** Text the schema would keep, or nothing for a key that is not there. False when the schema has to decide. */
function plainText(from: Record<string, unknown>, key: string, max: number, min = 0) {
  const text = from[key]
  if (typeof text !== "string") return text === undefined && !(key in from) ? undefined : false
  return text.length >= min && text.length <= max && text
}

function plainEdit(value: unknown): NonNullable<ToolActivityDetails["edits"]>[number] | undefined {
  if (!plainRecord(value)) return undefined
  const { path, oldText, newText, truncated } = value
  if (typeof path !== "string" || !path || path.length > TOOL_ACTIVITY_LIMITS.path) return undefined
  if (oldText !== null && (typeof oldText !== "string" || oldText.length > TOOL_ACTIVITY_LIMITS.editText)) return undefined
  if (typeof newText !== "string" || newText.length > TOOL_ACTIVITY_LIMITS.editText) return undefined
  if (typeof truncated === "boolean") return { path, oldText, newText, truncated }
  return truncated === undefined && !("truncated" in value) ? { path, oldText, newText } : undefined
}

// A long session has thousands of tool events, and the schema costs more than everything else done for one.
// Details as the server sends them are a few strings and edits, so those are checked here by the schema's own
// rules and copied in its key order. Anything this does not accept still goes through the schema.
function plainToolDetails(value: object): ToolActivityDetails | undefined {
  if (!plainRecord(value)) return undefined
  const details: ToolActivityDetails = {}
  const { kind, exitCode, edits, editsTruncated } = value
  if (kind === "execute" || kind === "edit") details.kind = kind
  else if (kind !== undefined || "kind" in value) return undefined
  const command = plainText(value, "command", TOOL_ACTIVITY_LIMITS.command)
  const path = plainText(value, "path", TOOL_ACTIVITY_LIMITS.path, 1)
  const output = plainText(value, "output", TOOL_ACTIVITY_LIMITS.output)
  const stderr = plainText(value, "stderr", TOOL_ACTIVITY_LIMITS.output)
  if (command === false || path === false || output === false || stderr === false) return undefined
  if (command !== undefined) details.command = command
  if (path !== undefined) details.path = path
  if (output !== undefined) details.output = output
  if (stderr !== undefined) details.stderr = stderr
  if (typeof exitCode === "number" && Number.isSafeInteger(exitCode)) details.exitCode = exitCode
  else if (exitCode !== undefined || "exitCode" in value) return undefined
  if (Array.isArray(edits) && edits.length <= TOOL_ACTIVITY_LIMITS.edits) {
    details.edits = []
    for (let i = 0; i < edits.length; i++) {
      const edit = plainEdit(edits[i])
      if (!edit) return undefined
      details.edits.push(edit)
    }
  } else if (edits !== undefined || "edits" in value) return undefined
  if (typeof editsTruncated === "boolean") details.editsTruncated = editsTruncated
  else if (editsTruncated !== undefined || "editsTruncated" in value) return undefined
  return details
}

function toolDetails(value: unknown) {
  if (!value || typeof value !== "object") return undefined
  if ("edits" in value && Array.isArray(value.edits) && value.edits.length > TOOL_ACTIVITY_LIMITS.edits) return undefined
  const plain = plainToolDetails(value)
  if (plain) return plain
  const result = ToolActivityDetailsSchema.safeParse(value)
  return result.success ? result.data : undefined
}

const TIMELINE_KINDS = new Set(["user_message", "generated_image", "shared_file", "gateway_artifact", "tool_call", "tool_result", "thought_delta", "plan", "assistant_delta", "assistant_segment", "assistant_message", "error", "status", "harness_switched"])

const messageKey = (id: string) => `message:${id}`
const activityKey = (id: string) => `activity:${id}`
const NO_ACTIVITY = activityKey("")
const pageKey = (id: string) => `page:${id}`

// Copied transcripts have no run of their own and keep the original one in the payload.
export function eventTurn({ runId, payload }: SessionEvent) {
  return runId ?? (typeof payload.sourceRunId === "string" ? payload.sourceRunId : null)
}

function artifactLinks(text: string) {
  return Array.from(text.matchAll(/\/(?:ui\/artifact\?id=|artifacts\/)([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\b/gi),
    match => match[1].toLowerCase())
}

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

// Older adapters return the concatenated transcript, newer ones return
// individual phases or just the final answer. Only strip a confirmed prefix.
function finalParts(event: SessionEvent, messages: Message[], atTail: boolean, streamed: string[]) {
  const { text, segments } = event.payload
  const existing = messages.map(message => message.text)
  const parts = Array.isArray(segments)
    ? segments.filter((part): part is string => typeof part === "string" && Boolean(part.trim()))
    : []
  // A terminal correction can only replace the text at the insertion point.
  // Prior rows might have a tool or a user direction between them and it.
  const prefix = atTail ? existing.slice(0, -1) : existing
  if (parts.length && (parts.join("") === existing.join("") ||
    (parts.length > prefix.length && prefix.every((part, i) => parts[i] === part)))) return parts
  const answer = parts.at(-1) ?? text
  if (typeof answer !== "string" || !answer.trim() || answer === existing.at(-1) ||
    answer === existing.join("") || answer === joinTextSegments(existing)) return existing

  // A final answer can intentionally repeat an earlier sentence. The live
  // continuation is stronger evidence than a match against a previous row.
  const tail = atTail ? existing.at(-1) : undefined
  if (tail && answer.startsWith(tail)) return [...prefix, answer]

  // A direction can split a phase. Strip only complete rows when the final
  // text continues the stream through the current insertion point.
  if (tail) {
    const joined = streamed.join("")
    let offset = 0
    for (const row of streamed) {
      if (joined.length - offset <= answer.length && answer.startsWith(joined.slice(offset))) {
        return [...prefix, answer.slice(joined.length - offset - tail.length)]
      }
      offset += row.length
    }
  }
  // Legacy completions can concatenate all progress with a corrected answer.
  if (!parts.length) {
    for (const prior of [joinTextSegments(prefix), prefix.join("")]) {
      if (prior && answer.startsWith(prior) && /^\s/.test(answer.slice(prior.length))) {
        return [...prefix, answer.slice(prior.length).trimStart()]
      }
    }
  }
  return [...prefix, answer]
}

// A single delta stream can span ACP phases. Conversely, a steer can split a
// phase. Intersect their boundaries when both describe exactly the same text.
function messageSlots(parts: string[], messages: Message[]) {
  const text = parts.join("")
  if (!messages.length || !text || text !== messages.map(message => message.text).join("")) {
    return parts.map(part => [part])
  }
  let end = 0
  const stops = parts.map(part => end += part.length)
  let start = 0
  let part = 0
  return messages.map(message => {
    const pieces = []
    const until = start + message.text.length
    while (start < until) {
      const next = Math.min(until, stops[part])
      pieces.push(text.slice(start, next))
      if (next === stops[part]) part++
      start = next
    }
    return pieces
  })
}

export function createSessionTimeline(events: SessionEvent[] = []) {
  const items = new Map<string, Entry | Message[]>()
  const turns = new Map<string | null, Turn>()
  const cards = new Map<string, { turn: Turn; callId: string }>()
  const paths = new Set<string>()
  const artifacts = new Map<string, string>()
  const mentioned = new Map<string, string>()
  let filesTruncated = false
  const pendingTasks = new Map<unknown, string>()
  const finishedTasks = new Set<unknown>()
  // A retried send_file can write the same file twice. Show it once.
  const sharedFiles = new Set<string>()
  // A spoken turn that was saved again after a failed request is the same turn.
  const spoken = new Set<string>()
  let lastUserMessageId: string | undefined
  let completedTurn: string | undefined
  let tail: string | undefined
  const compactions = new Map<string, { callId: string; startedAt: string; sessionId: string }>()
  const runTimes = new Map<string, { startedAt: string; endedAt?: string }>()
  const scheduledRuns = new Set<string>()
  const runQueueStates = new Map<string, { sessionId: string; state: "queued" | "started" | "finished" }>()
  // A snapshot hands its rows to React, so those are never changed. An activity or tool list made since the
  // last snapshot has been seen by nobody, and changes in place: loading a long session copies nothing.
  let drafts = new WeakSet<object>()
  // Finding links reads a reply's whole text, and a reply never changes once written. Each is read once
  // for the text that came before it, not again on every frame of a reply streamed after it.
  const linkScans = new WeakMap<Message, { before: string; after: string; links: string[] }>()

  function block(key: string) {
    return items.get(key) as Activity
  }

  function draft(key: string): Activity {
    const entry = block(key)
    if (drafts.has(entry)) return entry
    const copy = { ...entry }
    drafts.add(copy)
    items.set(key, copy)
    return copy
  }

  function draftTools(entry: Activity): ToolStep[] {
    if (!drafts.has(entry.tools)) drafts.add(entry.tools = [...entry.tools])
    return entry.tools
  }
  // The newest event read so far. Earlier history loads after the latest events, and this tells the two apart.
  let latestSeq = 0

  function insert(key: string, entry: Entry) {
    const prior = tail && items.get(tail)
    if (tail && tail !== key && prior && !Array.isArray(prior) && prior.kind === "activity" && prior.thinking) {
      draft(tail).thinking = false
    }
    tail = key
    items.set(key, entry)
  }

  /** The turn's activity while it is still the last row. One whose event had no ID is never added to. */
  function openActivity(turn: Turn) {
    const key = turn.activities.at(-1)
    return key && key !== NO_ACTIVITY && tail === key ? key : undefined
  }

  function activity(turn: Turn, event: SessionEvent): Activity {
    const open = openActivity(turn)
    if (open) return draft(open)
    const key = activityKey(event.id)
    turn.activities.push(key)
    const entry: Activity = { kind: "activity", id: event.id, runId: eventTurn(event), tools: [], omitted: 0, finished: event.runId === null }
    drafts.add(entry).add(entry.tools)
    insert(key, entry)
    return entry
  }

  function replaceStep(turn: Turn, key: string, step: ToolStep) {
    const record = turn.tools.get(key)!
    record.step = step
    // A result or output update can arrive after a reply (or a steer).
    // Update its original row without moving the current insertion point.
    const tools = draftTools(draft(record.activity))
    for (let i = tools.length - 1; i >= 0; i--) if (tools[i].id === step.id) tools[i] = step
  }

  function collectLinks(parts: string[], event: SessionEvent) {
    // Older sessions only have links. Use the same completed segments as the transcript.
    for (const text of parts) {
      for (const id of artifactLinks(text)) {
        if (!artifacts.has(id) && !mentioned.has(id)) mentioned.set(id, event.id)
      }
    }
  }

  function finishMessages(turn: Turn, event: SessionEvent, reasoningTokens?: number) {
    const messages = turn.messages.filter(message => {
      if (message.text.trim()) return true
      items.delete(messageKey(message.event.id))
      return false
    })
    if (tail && !items.has(tail)) tail = [...items.keys()].at(-1)
    const atTail = messages.length > 0 && tail === messageKey(messages.at(-1)!.event.id)
    const streamed = turn.messages.map(message => message.text)
    while (streamed.length && !streamed.at(-1)!.trim()) streamed.pop()
    const parts = finalParts(event, messages, atTail, streamed)
    // A steer can split a link across rows. The final text still has it whole.
    collectLinks([...parts, String(event.payload.text ?? "")], event)
    const slots = messageSlots(parts, messages)
    const { segments } = event.payload
    const hasAnswer = Boolean(event.payload.text) || (Array.isArray(segments) && Boolean(segments.at(-1)))
    for (const [index, parts] of slots.entries()) {
      const previous = messages[index]
      const last = hasAnswer && index === slots.length - 1
      if (!last && parts.length === 1 && previous?.text === parts[0] && previous.event.kind === "assistant_segment") continue
      const id = previous?.event.id ?? (last ? event.id : `${event.id}-part-${index}`)
      const pieces = parts.map((text, part): Message => {
        const final = last && part === parts.length - 1
        return { kind: "message", text,
          event: { ...(final ? event : previous?.event ?? event), id: part ? `${id}-${part}` : id,
            kind: final ? "assistant_message" : "assistant_segment" },
          reasoningTokens: final ? reasoningTokens : undefined }
      })
      if (previous) items.set(messageKey(id), pieces)
      else insert(messageKey(id), pieces[0])
    }
    turn.messages = []
  }

  function append(event: SessionEvent) {
    const { kind, payload, runId } = event
    if (event.seq > latestSeq) latestSeq = event.seq
    let taskStartedAt: string | undefined
    if (kind === "user_message" && payload.automatic === true) {
      if (runId && payload.scheduled === true) scheduledRuns.add(runId)
      return false
    }
    if (kind === "artifact_published") {
      const artifact = ArtifactPublication.safeParse(payload)
      if (!artifact.success) return false
      insert(messageKey(event.id), { kind: "artifact", id: event.id, artifact: artifact.data })
      return true
    }
    if (kind === "preview_published") {
      const preview = PreviewPublication.safeParse(payload)
      if (!preview.success) return false
      insert(messageKey(event.id), { kind: "preview", id: event.id, preview: preview.data })
      return true
    }
    // Said aloud in a call. It is part of the conversation but of no run, so it never opens or ends a turn.
    if (kind === "talk_turn") {
      const turn = TalkTurnSchema.safeParse(payload)
      if (!turn.success || spoken.has(turn.data.id)) return false
      spoken.add(turn.data.id)
      // Placed without becoming the tail: the agent can be mid-answer, and its next words still join that answer.
      items.set(messageKey(event.id), { kind: "message", event, text: turn.data.text })
      return true
    }
    // Written by one person to another. Like a spoken turn it belongs to no run, and the agent never answers it.
    if (kind === "comment") {
      if (typeof payload.text !== "string") return false
      items.set(messageKey(event.id), { kind: "message", event, text: payload.text })
      return true
    }
    if (kind === "task_result") {
      finishedTasks.add(payload.taskId)
      const pending = pendingTasks.get(payload.taskId)
      if (pending) {
        const started = items.get(messageKey(pending))
        if (started && !Array.isArray(started) && started.kind === "message") taskStartedAt = started.event.createdAt
        items.delete(messageKey(pending))
      }
      pendingTasks.delete(payload.taskId)
    } else if (kind === "task_started") {
      if (finishedTasks.has(payload.taskId)) return false
      pendingTasks.set(payload.taskId, event.id)
    } else if (!TIMELINE_KINDS.has(kind)) {
      return false
    }
    const turnId = eventTurn(event)
    const terminal = kind === "assistant_message" || kind === "error" ||
      (kind === "status" && ["idle", "error", "interrupted"].includes(String(payload.status)))
    const queueState = terminal ? "finished"
      : kind === "status" && payload.status === "running" ? "started"
      : kind === "status" && payload.status === "queued" ? "queued" : undefined
    if (runId && queueState && runQueueStates.get(runId)?.state !== "finished") {
      runQueueStates.set(runId, { sessionId: event.sessionId, state: queueState })
    }
    if (runId && queueState === "started" && !runTimes.has(runId)) runTimes.set(runId, { startedAt: event.createdAt })
    const times = runId && terminal ? runTimes.get(runId) : undefined
    if (times) times.endedAt ??= event.createdAt
    const clearedCompaction = turnId !== null && terminal && compactions.delete(turnId)
    // Older copied transcripts only have prompt boundaries.
    let turn = turns.get(turnId)
    if (!turn || (turnId === null && kind === "user_message")) {
      turn = { activities: [], messages: [], segmentStart: 0, tools: new Map() }
      turns.set(turnId, turn)
    }
    if (kind === "gateway_artifact" && typeof payload.artifactId === "string") {
      const id = payload.artifactId.toLowerCase()
      mentioned.delete(id)
      artifacts.delete(id)
      artifacts.set(id, event.id)
      // A republished page moves to its newest place in the conversation.
      items.delete(pageKey(id))
      insert(pageKey(id), { kind: "page", id: event.id, artifactId: id })
      return true
    }
    if (kind === "generated_image") {
      const name = GeneratedImageName.safeParse(payload.name)
      const sessionId = typeof payload.sourceSession === "string" ? payload.sourceSession : event.sessionId
      if (!name.success) return false
      insert(messageKey(event.id), { kind: "image", id: event.id, sessionId, name: name.data })
      return true
    }
    if (kind === "shared_file") {
      const file = SharedFile.safeParse(payload)
      if (!file.success || sharedFiles.has(file.data.name)) return false
      sharedFiles.add(file.data.name)
      insert(messageKey(event.id), { kind: "media", id: event.id, sessionId: event.sessionId, file: file.data })
      return true
    }
    if (kind === "tool_call" || kind === "tool_result") {
      if (typeof payload.callId !== "string" || !payload.callId) return false
      const key = payload.callId
      if (runId !== null && kind === "tool_call" && payload.name === "Compact conversation") {
        if (compactions.get(runId)?.callId === key) return false
        compactions.set(runId, { callId: key, startedAt: event.createdAt, sessionId: event.sessionId })
        return true
      }
      if (runId !== null && kind === "tool_result" && key === compactions.get(runId)?.callId) {
        compactions.delete(runId)
        return true
      }
      const step = turn.tools.get(key)?.step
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
          const combined = details ? { ...step.details, ...details } : step.details
          const name = combined?.command || step.name === "Tool"
            ? toolLabel(undefined, combined) : step.name
          const next: ToolStep = { ...step, name, state: payload.isError ? "failed" : "done",
            details: combined }
          replaceStep(turn, key, next)
          return true
        }
        return filesChanged
      } else if (step && step.state === "pending") {
        const details = toolDetails(payload.details)
        if (!details) return false
        replaceStep(turn, key, { ...step, details: { ...step.details, ...details } })
        return true
      } else if (!step && !cards.has(event.id) && !turn.evictedTools?.has(key)) {
        if (cards.size >= MAX_TOOL_CARDS) {
          const oldestId = cards.keys().next().value!
          const oldest = cards.get(oldestId)!
          cards.delete(oldestId)
          const entry = draft(oldest.turn.tools.get(oldest.callId)!.activity)
          oldest.turn.tools.delete(oldest.callId)
          ;(oldest.turn.evictedTools ??= new Set()).add(oldest.callId)
          entry.omitted++
          const tools = draftTools(entry)
          for (let i = 0; i < tools.length; i++) if (tools[i].id === oldestId) tools.splice(i--, 1)
        }
        const entry = activity(turn, event)
        const details = toolDetails(payload.details)
        const next: ToolStep = { id: event.id, name: toolLabel(payload.name, details), state: "pending", details }
        cards.set(next.id, { turn, callId: key })
        turn.tools.set(key, { step: next, activity: turn.activities.at(-1)! })
        turn.segmentStart = turn.messages.length
        entry.thinking = false
        draftTools(entry).push(next)
        return true
      }
      return false
    }
    if (kind === "thought_delta") {
      if (typeof payload.text !== "string" || !payload.text) return false
      const open = openActivity(turn)
      const current = open ? block(open) : undefined
      const nextThought = appendBoundedThought(current?.thought ?? "", payload.text)
      if (current?.thinking && nextThought === current.thought) return false
      const entry = activity(turn, event)
      entry.thinking = !entry.finished
      entry.thought = nextThought
      return true
    }
    if (kind === "plan") {
      const entries = planEntries(payload.entries)
      if (!entries) return false
      const open = openActivity(turn)
      if (!entries.length && (!open || !block(open).plan)) return false
      const entry = activity(turn, event)
      entry.thinking = false
      entry.plan = entries.length > 0 ? entries : undefined
      return true
    }
    const text = String(payload.text ?? payload.message ?? "")
    if (kind === "assistant_delta" || kind === "assistant_segment") {
      if (!text) return false
      const previous = turn.messages.at(-1)
      const open = turn.messages.length > turn.segmentStart
      if (kind === "assistant_segment") {
        // Slack emits an explicit end-of-message in addition to deltas.
        if (open && previous) {
          turn.segmentStart = turn.messages.length
          const completed = { ...previous, event: { ...event, id: previous.event.id } }
          turn.messages[turn.messages.length - 1] = completed
          items.set(messageKey(completed.event.id), completed)
          return true
        }
        // A repeat is only a duplicate if nothing, such as a tool call, came between.
        if (previous?.text === text && tail === messageKey(previous.event.id)) return false
      } else if (open && previous && tail === messageKey(previous.event.id)) {
        const next = { ...previous, text: previous.text + text }
        turn.messages[turn.messages.length - 1] = next
        items.set(tail, next)
        return true
      }
      const message: Message = { kind: "message", event, text }
      turn.messages.push(message)
      if (kind === "assistant_segment") turn.segmentStart = turn.messages.length
      insert(messageKey(event.id), message)
      return true
    } else if (kind === "assistant_message" || kind === "error" || (kind === "status" && payload.status === "interrupted")) {
      if (runId !== null) completedTurn = event.id
      const count = reasoningTokens(payload.usage)
      const lastActivity = turn.activities.at(-1)
      for (const key of turn.activities) {
        const entry = draft(key)
        entry.finished = true
        entry.thinking = false
        entry.reasoningTokens = key === lastActivity ? count : undefined
      }
      turns.delete(turnId)
      if (kind === "assistant_message") {
        finishMessages(turn, event, turn.activities.length ? undefined : count)
        return true
      }
      collectLinks(turn.messages.map(message => message.text), event)
    } else if (kind === "status") {
      const harnessId = payload.botChatPreviousHarness
      if (typeof harnessId === "string") {
        const label = (message: Message): Message => {
          const { event } = message
          if (!event.kind.startsWith("assistant_") || event.payload.harnessId) return message
          return { ...message, event: { ...event, payload: { ...event.payload, harnessId } } }
        }
        for (const [key, entry] of items) {
          if (Array.isArray(entry)) items.set(key, entry.map(label))
          else if (entry.kind === "message") items.set(key, label(entry))
        }
      }
      // Runner notices such as an unavailable adapter don't end the turn.
      if (!text.trim()) return clearedCompaction || Boolean(runId && queueState)
    }
    if (kind === "user_message" && !payload.source && !payload.slack) lastUserMessageId = event.id
    insert(messageKey(event.id), { kind: "message", event, text, ...(taskStartedAt && { taskStartedAt }) })
    return true
  }

  for (const event of events) append(event)
  // Retain whitespace for subsequent deltas and phase reconciliation. Only
  // visible rows should determine which tool or response is live.
  function snapshot() {
    drafts = new WeakSet()
    // A page that was only linked follows the first reply that linked it.
    const linked = new Map(mentioned)
    // A steer can split a link across two rows, so search each row with the end of the run's previous one.
    const tails = new Map<string, string>()
    const placed: Entry[] = []
    const place = (item: Entry) => {
      if (item.kind !== "message") return void placed.push(item)
      const { kind } = item.event
      if ((kind === "assistant_delta" || kind === "assistant_segment" || kind === "assistant_message") && !/\S/.test(item.text)) return
      placed.push(item)
      if (!linked.size || !kind.startsWith("assistant_")) return
      const turnId = eventTurn(item.event)
      const before = turnId && tails.get(turnId) || ""
      let scan = linkScans.get(item)
      if (scan?.before !== before) {
        const text = before + item.text
        linkScans.set(item, scan = { before, after: text.slice(-64), links: artifactLinks(text) })
      }
      if (turnId) tails.set(turnId, scan.after)
      for (const artifactId of scan.links) {
        const id = linked.get(artifactId)
        if (id && linked.delete(artifactId)) placed.push({ kind: "page", id, artifactId })
      }
    }
    // This runs on every frame of a streaming reply, so it walks the rows once and copies none of them.
    for (const entry of items.values()) {
      if (Array.isArray(entry)) entry.forEach(place)
      else place(entry)
    }
    return { items: placed, artifacts: [...mentioned, ...artifacts].reverse(), files: [...paths], filesTruncated, lastUserMessageId, completedTurn, latestSeq,
      compactions: new Map(compactions), runTimes: new Map(runTimes), scheduledRuns: new Set(scheduledRuns), runQueueStates: new Map(runQueueStates) }
  }
  return { append, snapshot }
}

export type SessionTimeline = ReturnType<ReturnType<typeof createSessionTimeline>["snapshot"]>

export function selectLiveActivity(last: SessionTimeline["items"][number] | undefined,
  live: boolean, queued: boolean, compactionStartedAt?: string) {
  return !compactionStartedAt && live && !queued && last?.kind === "activity" && !last.finished &&
    (last.thinking || last.tools.some(tool => tool.state === "pending")) ? last : undefined
}

export function selectCompactionStartedAt(timeline: SessionTimeline, sessionId: string): string | undefined {
  for (const compaction of timeline.compactions.values()) {
    if (compaction.sessionId === sessionId) return compaction.startedAt
  }
  return undefined
}

/** The newest message in the conversation from a person, as its place in the session's events. A message read from a
    Slack thread has no place of its own and may be drawn last, so every message is looked at. */
export function lastSentSeq({ items }: SessionTimeline) {
  let last = 0
  for (const item of items) if (item.kind === "message" && item.event.kind === "user_message") last = Math.max(last, item.event.seq)
  return last
}

type Sent = { key: string; after: number; runId?: string }

/** Which messages the person has sent are now recorded in the conversation, and at which place in its events.
    A recorded message is known by the run the server named for it. Until the server has answered, it is the first
    message written in this UI after the tap. The words are never compared: the same ones may be sent twice. */
export function recordedSends(timeline: SessionTimeline, sends: readonly Sent[]) {
  const recorded = new Map<string, number>(), claimed = new Set<string>()
  for (const send of sends) {
    const found = timeline.items.find(item => {
      if (item.kind !== "message" || item.event.kind !== "user_message" || item.event.seq <= send.after || claimed.has(item.event.id)) return false
      // A message from Slack or another agent names where it came from, and one the server wrote itself says so.
      const { source, automatic, background, scheduled, taskOrigin } = item.event.payload
      if (source) return false
      return send.runId ? item.event.runId === send.runId : !automatic && !background && !scheduled && !taskOrigin
    })
    if (found?.kind !== "message") continue
    claimed.add(found.event.id)
    recorded.set(send.key, found.event.seq)
  }
  return recorded
}

/** The sends to keep showing once the server has named their runs and those recorded are in the conversation. A send
    made after a recorded one comes after it in the session too, so it cannot take the message that was the other's.
    One made before it is left as it was: its own message may only not have arrived yet. */
export function unrecordedSends<Send extends Sent>(timeline: SessionTimeline, sends: readonly Send[]): readonly Send[] {
  const recorded = recordedSends(timeline, sends)
  if (!sends.some(send => send.runId && recorded.has(send.key))) return sends
  let after = 0
  return sends.flatMap(send => {
    if (send.runId && recorded.has(send.key)) {
      after = Math.max(after, recorded.get(send.key)!)
      return []
    }
    return [send.after >= after ? send : { ...send, after }]
  })
}

/** The conversation with the messages still on their way to the server at its end. */
export function withPendingSends(timeline: SessionTimeline, sessionId: string,
  sends: readonly { key: string; text: string; mentions: unknown[]; at: string; after: number; runId?: string }[]): SessionTimeline {
  const recorded = recordedSends(timeline, sends)
  const waiting = sends.filter(send => !recorded.has(send.key))
  if (!waiting.length) return timeline
  // The conversation goes to a message the person has just sent, and tells one by its place after everything shown
  // before. A message on its way has no place in the session yet, so the time of its tap stands in: later than any
  // recorded place, and later than the send before it. The recorded message that takes its place is then not taken
  // for another new one, and a second send while the first is still shown is.
  const items = waiting.map((send): Message => ({ kind: "message", text: send.text, event: {
    id: `pending-${send.key}`, sessionId, runId: null, seq: Date.parse(send.at), kind: "user_message", createdAt: send.at,
    payload: { text: send.text, ...(send.mentions.length && { mentions: send.mentions }), userAuthored: true },
  } }))
  const last = items[items.length - 1].event
  return { ...timeline, items: [...timeline.items, ...items], lastUserMessageId: last.id, latestSeq: last.seq }
}

// Text of the newest message the user sent from this UI, for composer recall.
export function lastUserPrompt({ items, lastUserMessageId }: SessionTimeline): string | undefined {
  if (!lastUserMessageId) return
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind === "message" && item.event.id === lastUserMessageId) return item.text
  }
}

export function sessionTimeline(events: SessionEvent[]) {
  return createSessionTimeline(events).snapshot().items
}
