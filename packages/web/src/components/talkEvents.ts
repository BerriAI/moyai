import { TALK_SEND, TALK_STOP } from "@moyai/shared"
import type { SessionTimeline } from "./sessionTimeline"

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
const spoken = (text: string) => text.length > 6000 ? text.slice(0, 6000) + "\n[The rest is on screen.]" : text

/** Hands the agent's finished answer to the model: as the result of the request it sent, or as news when the person typed. */
export function talkAnswer(text: string, callId?: string) {
  return callId
    ? talkReplies([{ callId, output: spoken(text) }])
    : talkNote(`The agent in this session just answered. Say what matters in a sentence or two.\n\n${spoken(text)}`, true)
}

/** The newest finished answer or failure in a session, which is what Talk reads out. */
export function latestAnswer(items: SessionTimeline["items"]): { id: string; text: string } | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]
    if (item.kind === "message" && (item.event.kind === "assistant_message" || item.event.kind === "error")) {
      return { id: item.event.id, text: item.text }
    }
  }
}
