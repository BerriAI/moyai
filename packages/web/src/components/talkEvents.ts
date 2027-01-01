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

/**
 * The turns that ended after event `since`, each with the event that ended it. Earlier history can load during a
 * call, and its turns ended before the call began. A turn is told apart by that event and not by its row: the row
 * of a long reply is another one once the start of the reply has loaded.
 */
export function turnsSince(items: SessionTimeline["items"], since: number): Array<FinishedTurn & { seq: number }> {
  const ends = new Map(items.flatMap(item => item.kind === "message" ? [[item.event.id, item.event.seq] as const] : []))
  return finishedTurns(items).flatMap(turn => {
    const seq = ends.get(turn.id) ?? 0
    return seq > since ? [{ ...turn, seq }] : []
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

/** What a session is doing right now, read off what its page already shows. */
export interface TalkLive {
  state: "idle" | "working" | "queued" | "waiting"
  /** The turn that is under way or waiting to start. */
  turn?: string
  /** What the person asked for in it. */
  request?: string
  /** The step the page shows as under way: the plan's current step, or the newest tool. */
  step?: string
  /** The newest thing the agent wrote on its way. */
  said?: string
}

// A note is the voice's memory, not the transcript. Each part is cut short so a long run cannot fill the call.
const REQUEST = 400
const STEP = 160
const SAID = 300
const clip = (value: string, max: number) => {
  const flat = value.replace(/\s+/g, " ").trim()
  return flat.length > max ? flat.slice(0, max) + "…" : flat
}

/**
 * Reads the turn under way off the timeline. `busy` and `waiting` are the session's own state, as the page has it.
 * A turn can run with no message on the page, as a scheduled one does, and can end with no answer on it, so the
 * runs' own states are read as well as the rows.
 */
export function talkLive({ items, runQueueStates }: Pick<SessionTimeline, "items" | "runQueueStates">, busy: boolean, waiting: boolean): TalkLive {
  if (!busy && !waiting) return { state: "idle" }
  const ended = new Set<string | null>([null])
  for (const [run, { state }] of runQueueStates) if (state === "finished") ended.add(run)
  for (const item of items) {
    if (item.kind !== "message") continue
    const { kind, payload } = item.event
    if (kind === "assistant_message" || kind === "error" || (kind === "status" && payload.status === "interrupted")) ended.add(eventTurn(item.event))
  }
  const asked = items.flatMap(item => item.kind === "message" && item.event.kind === "user_message" && !ended.has(eventTurn(item.event)) ? [item] : [])
  // The turn that has started is the one being worked on. Before any has, it is the first one waiting, or the oldest
  // one asked for, and anything asked after it waits behind it. Failing those, it is the turn whose steps are on the page.
  let turn: string | undefined
  for (const [run, { state }] of runQueueStates) if (state === "started" && !ended.has(run)) turn ??= run
  // A run can wait its turn with no message on the page either, and is ahead of whatever was asked after it.
  for (const [run, { state }] of runQueueStates) if (state === "queued" && !ended.has(run)) turn ??= run
  turn ??= asked.map(item => eventTurn(item.event)).find(run => run !== null) ?? undefined
  for (let at = items.length - 1; at >= 0 && !turn; at--) {
    const item = items[at]
    if (item.kind === "activity" && !item.finished && !ended.has(item.runId)) turn = item.runId ?? undefined
  }
  const state = waiting ? "waiting" : turn && runQueueStates.get(turn)?.state === "queued" ? "queued" : "working"
  if (!turn) return { state }
  // A direction given partway belongs to the same turn, so it is part of what was asked. The newest one is kept
  // whole when they run long, since it is the one that changed the work.
  const mine = asked.filter(item => eventTurn(item.event) === turn).map(item => item.text)
  const first = clip(mine[0] ?? "", mine.length > 1 ? REQUEST / 2 : REQUEST)
  // It gets whatever room a short first request leaves.
  const request = mine.length > 1 ? `${first} Then they added: ${clip(mine.at(-1)!, REQUEST - first.length)}` : first
  // The newest plan is the only one that counts, even when none of its steps is under way.
  let plan: string | null | undefined
  let tool: string | undefined
  let said: string | undefined
  for (let at = items.length - 1; at >= 0 && !(said && (plan || (plan === null && tool))); at--) {
    const item = items[at]
    if (item.kind === "activity" && item.runId === turn && !item.finished) {
      // The plan can sit on an earlier row than the newest tool, and it says more about where the work is.
      if (plan === undefined && item.plan) plan = item.plan.find(entry => entry.status === "in_progress")?.content ?? null
      const step = item.tools.filter(tool => tool.state === "pending").at(-1) ?? item.tools.at(-1)
      const detail = step?.details?.command ?? step?.details?.path
      tool ??= step && (detail ? `${step.name}: ${detail}` : step.name)
    // The row still being written changes with every word, so only a row that something followed is quoted.
    } else if (item.kind === "message" && item.event.kind.startsWith("assistant_") && eventTurn(item.event) === turn && at < items.length - 1) {
      said ??= clip(item.text, SAID) || undefined
    }
  }
  const step = plan ?? tool
  return { state, turn, ...(request && { request }), ...(step && { step: clip(step, STEP) }), ...(said && { said }) }
}

/** The session's state in a line, in the voice's own terms: the voice and the agent are one to the person. */
function talkState({ state, request }: TalkLive) {
  if (state === "idle") return "Nothing is running."
  if (state === "waiting") return `You are waiting for the person to allow an action. The request is on their screen.${request ? ` You were working on: ${request}` : ""}`
  if (state === "queued") return `The person's request is queued and you have not started on it yet${request ? `: ${request}` : "."}`
  return `You are working right now${request ? ` on: ${request}` : "."}`
}

const talkDoing = ({ step, said }: TalkLive) =>
  [step && `What you are doing now: ${step}`, said && `The last thing you noted: ${said}`].filter(Boolean).join("\n") || undefined

// The server puts the longer history in the call's instructions. This is only where things stand.
const FINISHED = 2000
const FINISHED_BUSY = 600

/**
 * What a call is told, in silence, when it joins a session, so it carries on mid-conversation and can say what is
 * being worked on without asking the agent. `finished` is the newest answer in the session.
 */
export function talkOpening(live: TalkLive, finished?: string): string {
  const idle = live.state === "idle"
  const last = finished?.trim().slice(0, idle ? FINISHED : FINISHED_BUSY)
  return [
    "Where this session stands as you join it. This is what you already know, not news. Do not say it unless asked.",
    talkState(live),
    !idle && talkDoing(live),
    last ? `${idle ? "The last thing you finished" : "The last thing you finished before this"}: ${last}` : idle && "Nothing has been done in this session yet.",
  ].filter(Boolean).join("\n")
}

/** What a call has been told of the turn under way. */
export interface TalkTold {
  /** The turn, its state and what was asked in it, when it was last described. */
  key?: string
  /** The step it was last told of. */
  doing?: string
  /** When it was last told anything about this turn, and how many times since the turn was described. */
  at: number
  notes: number
}

// Progress is rare: the gap doubles with every note in a turn, so an hour of work is a dozen short notes, not hundreds.
export const PROGRESS_GAP = 30_000
export const PROGRESS_GAP_MAX = 5 * 60_000

/**
 * Decides what a call is told, in silence, as its session moves on: a note when a turn starts, changes state or
 * ends, and now and then the step it is on. An answer and an approval are news, which is spoken elsewhere, so
 * neither is repeated here. `wait` is how long until a step that was held back may be told.
 */
export function talkUpdate(told: TalkTold, live: TalkLive, now: number): { told: TalkTold; note?: string; wait?: number } {
  const active = live.state === "working" || live.state === "queued"
  // A turn the page has not named yet is described once it has, so it is not described twice. It is remembered as
  // under way, since a call that joined just then was told so, and has to hear of it if it ends unnamed.
  if (active && !live.turn) return { told: told.key === undefined ? { ...told, key: "unnamed" } : told }
  // What was asked is part of it, so a direction typed partway reaches the voice at once.
  const key = live.state === "idle" ? undefined : `${live.state}:${live.turn ?? ""}:${live.request ?? ""}`
  const doing = talkDoing(live)
  const { step } = live
  if (key !== told.key) {
    // A turn can end with nothing to read out, so the end is noted too. Otherwise the voice would go on saying
    // it is working.
    const note = active ? [talkState(live), doing].filter(Boolean).join("\n") : live.state === "idle" ? "Nothing is running now." : undefined
    return { told: { key, doing: step, at: now, notes: 0 }, ...(note && { note }) }
  }
  // Only a new step is progress. What the agent wrote on the way goes along with it, and is not a reason to send one.
  if (live.state !== "working" || !step || step === told.doing) return { told }
  const due = told.at + Math.min(PROGRESS_GAP * 2 ** told.notes, PROGRESS_GAP_MAX)
  if (now < due) return { told, wait: due - now }
  return { told: { key, doing: step, at: now, notes: told.notes + 1 }, note: `You are still working on it.\n${doing}` }
}
