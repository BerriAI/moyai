import { joinTextSegments, TALK_SEND, TALK_STOP } from "@moyai/shared"
import { eventTurn, type SessionTimeline } from "./sessionTimeline"

/** What the voice is doing once the call is up. */
export type TalkPhase = "listening" | "speaking"

export type TalkAction =
  | { type: "phase"; phase: TalkPhase }
  /** Words being spoken. A reset starts a new line. */
  | { type: "caption"; text: string; reset?: boolean }
  | { type: "send"; callId: string; message: string }
  | { type: "stop"; callId: string }
  /** A call that can be answered at once, such as one with nothing to send. */
  | { type: "reply"; callId: string; output: string }
  | { type: "error"; message: string }

type Json = Record<string, unknown>
const record = (value: unknown): Json | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined

/** Turns one event from the realtime model into what the session should do about it. Unknown events do nothing. */
export function talkActions(input: unknown): TalkAction[] {
  const event = record(input)
  if (!event) return []
  switch (event.type) {
    case "output_audio_buffer.started": return [{ type: "phase", phase: "speaking" }]
    case "output_audio_buffer.stopped":
    case "output_audio_buffer.cleared": return [{ type: "phase", phase: "listening" }]
    case "response.created": return [{ type: "caption", text: "", reset: true }]
    case "response.output_audio_transcript.delta":
      return typeof event.delta === "string" ? [{ type: "caption", text: event.delta }] : []
    case "error": {
      const message = record(event.error)?.message
      return [{ type: "error", message: typeof message === "string" && message ? message : "The voice model reported an error." }]
    }
    case "response.done": {
      const output = record(event.response)?.output
      return (Array.isArray(output) ? output : []).flatMap((entry): TalkAction[] => {
        const item = record(entry)
        const callId = item?.call_id
        if (item?.type !== "function_call" || typeof callId !== "string") return []
        if (item.name === TALK_STOP) return [{ type: "stop", callId }]
        if (item.name !== TALK_SEND) return [{ type: "reply", callId, output: "There is no such tool." }]
        let message: unknown
        try { message = record(JSON.parse(String(item.arguments)))?.message } catch {}
        return typeof message === "string" && message.trim()
          ? [{ type: "send", callId, message: message.trim() }]
          : [{ type: "reply", callId, output: "Nothing was sent. Ask what they need, then send it." }]
      })
    }
    default: return []
  }
}

const speak = { type: "response.create" }
const callOutput = (callId: string, output: string) =>
  ({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output } })

/** Answers tool calls and has the model speak once. */
export function talkReplies(replies: Array<{ callId: string; output: string }>) {
  return replies.length ? [...replies.map(reply => callOutput(reply.callId, reply.output)), speak] : []
}

/** Tells the model something it did not hear. With `aloud` it says so. */
export function talkNote(text: string, aloud = false) {
  return [
    { type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text }] } },
    ...(aloud ? [speak] : []),
  ]
}

// A long answer is on screen in full. The voice only needs enough to sum it up.
const SPOKEN = 6000
const spoken = (text: string) => text.length > SPOKEN ? text.slice(0, SPOKEN) + "\n[The rest is on screen.]" : text

/** Hands the agent's finished answer to the model: as the result of the request it sent, or as news when the person typed. */
export function talkAnswer(text: string, callId?: string) {
  return callId
    ? talkReplies([{ callId, output: spoken(text) }])
    : talkNote(`The agent in this session just answered. Say what matters in a sentence or two.\n\n${spoken(text)}`, true)
}

export interface FinishedTurn {
  id: string
  text: string
  /** The turn was stopped, so there is nothing to read out. */
  stopped?: boolean
}

/** Every turn in a session that has ended, oldest first: an answer, a failure or a stop. */
export function finishedTurns(items: SessionTimeline["items"]): FinishedTurn[] {
  // An answer can be shown as several rows, with a direction from the person between them. The voice gets the
  // rows of that run as shown, newest kept when they run long.
  const rows = new Map<string | null, string[]>()
  return items.flatMap((item): FinishedTurn[] => {
    if (item.kind !== "message") return []
    const { id, kind, payload } = item.event
    const runId = eventTurn(item.event)
    if (kind === "assistant_segment") {
      rows.set(runId, [...rows.get(runId) ?? [], item.text])
      return []
    }
    const stopped = kind === "status" && payload.status === "interrupted"
    if (kind !== "assistant_message" && kind !== "error" && !stopped) return []
    const shown = [...rows.get(runId) ?? [], item.text]
    rows.delete(runId)
    if (kind !== "assistant_message") return [{ id, text: item.text, ...(stopped && { stopped }) }]
    while (shown.length > 1 && joinTextSegments(shown).length > SPOKEN) shown.shift()
    return [{ id, text: joinTextSegments(shown) }]
  })
}

/** The turns that ended after the one last handed to the voice. Only the newest when that one is no longer listed. */
export function unheardTurns(turns: FinishedTurn[], heard?: string): FinishedTurn[] {
  if (heard === undefined) return turns
  const index = turns.findIndex(turn => turn.id === heard)
  return index < 0 ? turns.slice(-1) : turns.slice(index + 1)
}

/** The newest finished answer or failure in a session, which is what Talk reads out. */
export function latestAnswer(items: SessionTimeline["items"]): { id: string; text: string } | undefined {
  return finishedTurns(items).filter(turn => !turn.stopped).at(-1)
}
