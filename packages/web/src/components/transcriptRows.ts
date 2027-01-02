import { eventTurn, type SessionTimeline } from "./sessionTimeline"
import type { SlackMessageView } from "./slackTimeline"

type Item = SessionTimeline["items"][number]
/** A finished turn's steps, or the running turn's clock. */
export interface WorkRow { kind: "work"; id: string; items: Item[]; startedAt?: string; endedAt?: string; byline: boolean }
/** Heads a message in a bot chat. A prompt only gets one for the day it starts. */
export interface HeadingRow { kind: "heading"; id: string; at: string; newDay: boolean; prompt: boolean; scheduled: boolean }
export type TranscriptRow = Item | WorkRow | HeadingRow | { kind: "byline"; id: string }

const isPrompt = (item: Item) => item.kind === "message" && item.event.kind === "user_message"
const isAnswer = (item: Item) => item.kind === "message" && item.event.kind === "assistant_message"
/** Said aloud in a call, or written by one person to another. It is no part of a turn and stands on its own row, as a prompt does. */
const isSpoken = (item: Item) => item.kind === "message" && (item.event.kind === "talk_turn" || item.event.kind === "comment")
const isStep = (item: Item) => item.kind === "activity"
  || (item.kind === "message" && (item.event.kind === "assistant_segment" || item.event.kind === "assistant_delta"))

// Files, pages and notices have no turn of their own and stay with the one around them.
function itemTurn(item: Item) {
  if (item.kind === "activity") return item.runId
  return item.kind === "message" && !isSpoken(item) ? eventTurn(item.event) : undefined
}

const otherSpeakers = new WeakMap<Item[], boolean>()

/** True once anyone but the reader has spoken, so speakers need telling apart. */
export function hasOtherSpeakers(items: Item[]) {
  // The transcript asks on every draw, and a timeline's rows never change. They are read once, up to the answer.
  let known = otherSpeakers.get(items)
  if (known !== undefined) return known
  known = false
  const senders = new Set<unknown>()
  for (const item of items) {
    if (item.kind !== "message" || item.event.kind !== "user_message" || !item.event.payload.slack) continue
    const { mine, senderId } = item.event.payload.slack as SlackMessageView
    // Before the thread loads, nobody is known to be the reader, but two senders are still two people.
    if (mine === false || senders.add(senderId).size > 1) {
      known = true
      break
    }
  }
  otherSpeakers.set(items, known)
  return known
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
 * With `headings`, each message says when it was sent, so two scheduled replies in a row stay apart.
 */
export function transcriptRows({ items, runTimes, scheduledRuns }: Pick<SessionTimeline, "items" | "runTimes" | "scheduledRuns">,
  { shared, activeRunId, headings = false }: { shared: boolean; activeRunId?: string; headings?: boolean }): TranscriptRow[] {
  const answered = new Set<ReturnType<typeof itemTurn>>()
  const lastOf = new Map<ReturnType<typeof itemTurn>, number>()
  for (let index = 0; index < items.length; index++) {
    const turn = itemTurn(items[index])
    lastOf.set(turn, index)
    if (isAnswer(items[index])) answered.add(turn)
  }
  const rows: TranscriptRow[] = []
  let speaking = false
  let previousTurn: string | null | undefined
  let promptAt = ""
  let day = ""
  const heading = (id: string, at: string, prompt: boolean, scheduled = false) => {
    const date = new Date(at).toDateString()
    const newDay = date !== day
    day = date
    if (newDay || !prompt) rows.push({ kind: "heading", id, at, newDay, prompt, scheduled })
  }
  for (let start = 0; start < items.length;) {
    if (isPrompt(items[start])) {
      const prompt = items[start++]
      if (headings && prompt.kind === "message") {
        promptAt = prompt.event.createdAt
        heading(prompt.event.id, promptAt, true)
      }
      rows.push(prompt)
      speaking = false
      continue
    }
    if (isSpoken(items[start])) {
      const said = items[start++]
      rows.push(said)
      // The voice is not the agent, so the agent's next reply still says who it is from.
      speaking = false
      continue
    }
    let turn = itemTurn(items[start])
    let end = start + 1
    for (; end < items.length && !isPrompt(items[end]) && !isSpoken(items[end]); end++) {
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
    const byline = shared && !speaking && !headings
    const [first] = part
    const id = first.kind === "message" ? first.event.id : first.id
    if (headings && (!speaking || turn !== previousTurn)) {
      const sent = part.find(item => item.kind === "message")
      const at = times?.startedAt ?? (sent?.kind === "message" ? sent.event.createdAt : undefined)
      // The rest of a steered turn started after the steer, not when the turn did.
      if (at) heading(id, !speaking && at < promptAt ? promptAt : at, false, Boolean(turn && scheduledRuns.has(turn)))
    }
    previousTurn = turn
    if (steps.length || (running && times)) {
      rows.push({ kind: "work", id, items: steps, byline, ...(last && times) })
    } else if (byline) rows.push({ kind: "byline", id })
    rows.push(...(steps.length ? part.filter(item => !isStep(item)) : part))
    speaking = true
    start = end
  }
  return rows
}

/**
 * Where drawing starts once history landed above rows already drawn, or -1 when none of them is left. The first
 * rows drawn can be the cut end of a turn, which is another row once its start has loaded. Their place is
 * counted back from the first row that stayed the same, so the row that took their place is drawn where they
 * were and nothing under the reader moves.
 */
export function firstKeptRow<Row>(drawn: readonly Row[], rows: readonly Row[], key: (row: Row) => string): number {
  const places = new Map(rows.map((row, index) => [key(row), index]))
  for (const [index, row] of drawn.entries()) {
    const place = places.get(key(row))
    if (place !== undefined) return Math.max(0, place - index)
  }
  return -1
}
