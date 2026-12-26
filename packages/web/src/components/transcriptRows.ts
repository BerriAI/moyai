import { eventTurn, type SessionTimeline } from "./sessionTimeline"
import type { SlackMessageView } from "./slackTimeline"

type Item = SessionTimeline["items"][number]
/** A finished turn's steps, or the running turn's clock. */
export interface WorkRow { kind: "work"; id: string; items: Item[]; startedAt?: string; endedAt?: string; byline: boolean }
export type TranscriptRow = Item | WorkRow | { kind: "byline"; id: string }

const isPrompt = (item: Item) => item.kind === "message" && item.event.kind === "user_message"
const isAnswer = (item: Item) => item.kind === "message" && item.event.kind === "assistant_message"
const isStep = (item: Item) => item.kind === "activity"
  || (item.kind === "message" && (item.event.kind === "assistant_segment" || item.event.kind === "assistant_delta"))

// Files, pages and notices have no turn of their own and stay with the one around them.
function itemTurn(item: Item) {
  if (item.kind === "activity") return item.runId
  return item.kind === "message" ? eventTurn(item.event) : undefined
}

/** True once anyone but the reader has spoken, so speakers need telling apart. */
export function hasOtherSpeakers(items: Item[]) {
  const messages = items.flatMap(item => item.kind === "message" && item.event.kind === "user_message" && item.event.payload.slack
    ? [item.event.payload.slack as SlackMessageView] : [])
  // Before the thread loads, nobody is known to be the reader, but two senders are still two people.
  return messages.some(({ mine }) => mine === false) || new Set(messages.map(({ senderId }) => senderId)).size > 1
}

/** The last reply of each turn that ended without an answer, which stands in for one. */
export function stoppedReplies({ items, runQueueStates }: Pick<SessionTimeline, "items" | "runQueueStates">): Set<string> {
  const last = new Map<string, string>()
  let prompts = 0
  for (const item of items) {
    if (item.kind !== "message") continue
    if (isPrompt(item) && !item.event.payload.steered) prompts++
    // Older copied turns have no ID, so only their prompts tell them apart.
    const turn = eventTurn(item.event) ?? `copied-${prompts}`
    // A copied turn has no run here and is always over.
    const over = !item.event.runId || runQueueStates.get(item.event.runId)?.state === "finished"
    if (isAnswer(item)) last.delete(turn)
    else if (isStep(item) && over) last.set(turn, item.event.id)
  }
  return new Set(last.values())
}

/**
 * Fold what a turn did on the way to its answer into one row. A turn that ended without an
 * answer stays open, and everything it shared, such as an image, stays in view.
 */
export function transcriptRows({ items, runTimes }: Pick<SessionTimeline, "items" | "runTimes">,
  { shared, activeRunId }: { shared: boolean; activeRunId?: string }): TranscriptRow[] {
  const answered = new Set(items.filter(isAnswer).map(itemTurn))
  const lastOf = new Map(items.map((item, index) => [itemTurn(item), index]))
  const rows: TranscriptRow[] = []
  let speaking = false
  for (let start = 0; start < items.length;) {
    if (isPrompt(items[start])) {
      rows.push(items[start++])
      speaking = false
      continue
    }
    let turn = itemTurn(items[start])
    let end = start + 1
    for (; end < items.length && !isPrompt(items[end]); end++) {
      const next = itemTurn(items[end])
      if (next === undefined) continue
      if (turn !== undefined && next !== turn) break
      turn = next
    }
    const part = items.slice(start, end)
    // Turns copied from another session have no ID, so only their own prompt marks them out.
    const done = turn ? answered.has(turn) : part.some(isAnswer)
    const steps = done ? part.filter(isStep) : []
    const times = turn ? runTimes.get(turn) : undefined
    // A steer splits one turn in two. Only its last part knows how long it all took.
    const last = Boolean(turn) && lastOf.get(turn)! < end
    const running = last && !done && turn === activeRunId && !times?.endedAt
    const byline = shared && !speaking
    const [first] = part
    const id = first.kind === "message" ? first.event.id : first.id
    if (steps.length || (running && times)) {
      rows.push({ kind: "work", id, items: steps, byline, ...(last && times) })
    } else if (byline) rows.push({ kind: "byline", id })
    rows.push(...(steps.length ? part.filter(item => !isStep(item)) : part))
    speaking = true
    start = end
  }
  return rows
}
