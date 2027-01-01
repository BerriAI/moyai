import { joinTextSegments, TALK_SEND, TALK_STOP, TALK_TURN_CHARS, type TalkTurn } from "@moyai/shared"
import { eventTurn, type SessionTimeline } from "./sessionTimeline"

/** What the voice is doing once the call is up. */
export type TalkPhase = "listening" | "speaking"

export type TalkAction =
  | { type: "phase"; phase: TalkPhase }
  | { type: "send"; callId: string; message: string }
  | { type: "stop"; callId: string }
  /** A call that can be answered at once, such as one with nothing to send. */
  | { type: "reply"; callId: string; output: string }
  /** Something the model could not do. An empty message means it has recovered. */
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
    // A new reply means the call recovered, so an earlier error from the model no longer stands.
    case "response.created": return [{ type: "error", message: "" }]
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

/**
 * Something said in a call that the session has not been given yet. Nothing is shown while the call is up: the
 * words are kept so the call can be read back, in the order they were said, once it is over.
 */
export interface Said extends TalkTurn {
  /** The person's words are still being written down, or the voice is still speaking. */
  open: boolean
  /** The person has finished saying it. Until then it is only known that they are speaking. */
  committed?: boolean
  /** The reply to the person's words: the first one the voice began after they were said. For the voice, the reply it spoke in. */
  reply?: string
  /** That reply is over, so it is known whether the words were a request for the agent. */
  answered?: boolean
  /** The tool call that is sending these words to the agent as a request. */
  sent?: string
}

const text = (value: unknown) => typeof value === "string" ? value : ""

/**
 * Follows what is said in a call. The person's words are written down a moment after they are spoken, often after
 * the voice has begun its reply, so each turn takes its place when it starts and its words when they are ready.
 */
export function talkSaid(said: Said[], input: unknown): Said[] {
  const event = record(input)
  const id = text(event?.item_id)
  switch (event?.type) {
    // From the moment they start, so a call ended mid-sentence knows there are words still to come. A start that
    // came to nothing is forgotten when the person next speaks.
    case "input_audio_buffer.speech_started":
      return !id || said.some(turn => turn.id === id) ? said
        : [...said.filter(turn => turn.role !== "user" || turn.committed || !turn.open), { id, role: "user", text: "", open: true }]
    case "input_audio_buffer.committed":
      if (!id) return said
      return said.some(turn => turn.id === id) ? said.map(turn => turn.id === id ? { ...turn, committed: true } : turn)
        : [...said, { id, role: "user", text: "", open: true, committed: true }]
    case "conversation.item.input_audio_transcription.completed": {
      const heard = text(event.transcript).trim()
      // Silence and noise come back as no words at all.
      return heard ? said.map(turn => turn.id === id ? { ...turn, text: heard, open: false } : turn) : said.filter(turn => turn.id !== id)
    }
    case "conversation.item.input_audio_transcription.failed": return said.filter(turn => turn.id !== id)
    case "response.created": {
      // Words said while an earlier reply was still going are answered by this one, not by that one. Words the
      // person has not finished saying are answered by a reply that begins after they have.
      const reply = text(record(event.response)?.id)
      return said.map(turn => turn.role === "user" && turn.committed && !turn.reply ? { ...turn, reply } : turn)
    }
    case "response.output_audio_transcript.delta": {
      const delta = text(event.delta)
      if (!id || !delta) return said
      return said.some(turn => turn.id === id) ? said.map(turn => turn.id === id ? { ...turn, text: turn.text + delta } : turn)
        : [...said, { id, role: "assistant", text: delta, open: true, reply: text(event.response_id) || undefined }]
    }
    case "response.output_audio_transcript.done": {
      const whole = text(event.transcript)
      return whole ? said.map(turn => turn.id === id ? { ...turn, text: whole } : turn) : said
    }
    case "response.done": {
      const reply = text(record(event.response)?.id)
      // The request the agent is sent is the person's own words, and is in the session as their message. What they
      // said to ask for it is not kept beside it, unless it turns out not to be sent.
      const send = talkActions(event).find(action => action.type === "send")
      const asked = send ? [...said].reverse().find(turn => turn.role === "user" && turn.reply === reply) : undefined
      return said.flatMap((turn): Said[] => {
        // A reply cut short keeps the words it got out. Only this reply is over: one that was cut off can end after
        // the next has begun.
        if (turn.role === "assistant") return [!turn.reply || turn.reply === reply ? { ...turn, open: false } : turn]
        if (turn.reply === reply) return [{ ...turn, answered: true, ...(turn === asked && send?.type === "send" && { sent: send.callId }) }]
        // Words that are still not written down after their own reply and a whole reply more are not coming.
        return turn.open && turn.answered ? [] : [turn]
      })
    }
    default: return said
  }
}

/** Settles a request that was being sent: its words are in the session as the message, or stay as what was said. */
export function talkSent(said: Said[], callId: string, sent: boolean): Said[] {
  return said.flatMap((turn): Said[] => turn.sent !== callId ? [turn] : sent ? [] : [{ ...turn, sent: undefined }])
}

/**
 * Takes the turns that are ready to keep, oldest first, and leaves the rest. A turn waits for the ones before it,
 * so they are kept in the order they were said. When the call is over, `all` takes whatever has words. A request
 * that is still being sent holds back itself and what follows, until it is known whether its words are kept.
 */
export function talkSettled(said: Said[], all = false): { turns: TalkTurn[]; rest: Said[] } {
  const ready = (turn: Said) => !turn.sent && (all || (!turn.open && (turn.role === "assistant" || Boolean(turn.answered))))
  const waiting = said.findIndex(turn => !ready(turn))
  const settled = said.slice(0, waiting < 0 ? said.length : waiting)
  return {
    turns: settled.flatMap(({ id, role, text }): TalkTurn[] => text.trim() ? [{ id, role, text: text.trim().slice(0, TALK_TURN_CHARS) }] : []),
    rest: said.slice(settled.length),
  }
}

/**
 * Splits turns into requests, in order. Each carries at most `count` turns and `bytes` of JSON, which keeps it
 * under the 64 KiB a browser lets a closing page send.
 */
export function talkBatches(turns: TalkTurn[], count = 50, bytes = 60_000): TalkTurn[][] {
  const size = (turn: TalkTurn) => new TextEncoder().encode(JSON.stringify(turn)).length + 1
  const batches: TalkTurn[][] = []
  let room = 0
  for (const turn of turns) {
    const last = batches.at(-1)
    if (!last || last.length >= count || size(turn) > room) {
      batches.push([turn])
      room = bytes - size(turn)
    } else {
      last.push(turn)
      room -= size(turn)
    }
  }
  return batches
}

/** The person's words are still being written down. */
export const talkUnheard = (said: Said[]) => said.some(turn => turn.role === "user" && turn.open)

const speak = { type: "response.create" }
const callOutput = (callId: string, output: string) =>
  ({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output } })

/** Answers tool calls. With `aloud` the model speaks once about them. */
export function talkReplies(replies: Array<{ callId: string; output: string }>, aloud = true) {
  return replies.length ? [...replies.map(reply => callOutput(reply.callId, reply.output)), ...(aloud ? [speak] : [])] : []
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

/** Hands the agent's finished answer to the model as news, whether the request was said or typed. */
export function talkAnswer(text: string) {
  return talkNote(`The agent in this session just answered. Say what matters in a sentence or two.\n\n${spoken(text)}`, true)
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
