import type { Run, Session, SessionEvent } from "@moyai/shared"

/** What a call is told about its session. */
export type TalkBriefInput = {
  session: Pick<Session, "title" | "status"> & { needsYou?: string | null }
  /** The session's events, oldest first. Only the conversation in them is used: requests, answers, failed turns and what was said in earlier calls. */
  events: Array<Pick<SessionEvent, "kind" | "payload"> & { runId?: string | null }>
  /** Whether `events` starts after the session did, so there is earlier conversation it does not hold. */
  partial?: boolean
  /** The session's newest answer, when it is known. Used when `events` does not reach back to it. */
  answer?: string
  /** The request that started the session, when it is known. `events` may not reach back that far. */
  first?: string
  /** The turns that have not finished, oldest first: the one being worked on and any queued behind it. */
  runs?: Array<Pick<Run, "id" | "status">>
  pullRequests?: Array<{ repository: string; prNumber: number; status: string }>
}

/** The whole brief stays this small, so the prompt does and the call starts as fast as it did. */
export const TALK_BRIEF_CHARS = 4000
export const TALK_BRIEF_OPEN = "<session_record>"
export const TALK_BRIEF_CLOSE = "</session_record>"
// The newest answer is what "what did you just do" is about, so it keeps the most.
const NEWEST = 1200
const OLDER = 280
const MESSAGES = 12
// Talk from earlier calls is kept short and few, so it never crowds out the work.
const SPOKEN = 6
const SPOKEN_CHARS = 160
const PULL_REQUESTS = 3

/**
 * One line of someone's text. Line breaks and control characters go, so nothing in the record can start a line
 * of its own, and angle brackets go, so nothing can close the fence around it.
 */
const line = (text: unknown, max: number) => {
  const flat = String(text ?? "").replace(/[\s\x00-\x1f\x7f\u2028\u2029]+/g, " ").replace(/[<>]/g, "").trim()
  return flat.length > max ? `${flat.slice(0, max).trimEnd()}…` : flat
}

/** Whether a `user_message` is a turn the platform started, such as a scheduled wake or a delegated result, and not something the person asked. */
export const talkAutomatic = (payload: SessionEvent["payload"]) => payload.automatic === true || payload.scheduled === true || payload.background === true

/** Whether an event is part of the conversation a brief is written from. */
export const talkSaid = ({ kind, payload }: Pick<SessionEvent, "kind" | "payload">) =>
  (kind === "user_message" || kind === "assistant_message" || kind === "talk_turn" || kind === "error")
  && typeof (kind === "error" ? payload.message : payload.text) === "string"

type Said = { who: "Person" | "Automatic" | "Me" | "Failed" | "Person (spoken)" | "Me (spoken)"; text: string; runId?: string | null }
const QUEUED = 3

/**
 * The session as the voice should remember it: what it is, what state the work is in, and the last few
 * requests with their answers. Written in the first person because the voice speaks as the agent.
 * Everything a person or a tool wrote sits inside the fence, flattened to one line each.
 * The conversation is what `read_session` shows of a session: messages with words, and turns that failed.
 */
export function talkBrief({ session, events, partial, answer: latest, first, runs = [], pullRequests = [] }: TalkBriefInput): string {
  const said = events.flatMap(({ kind, payload, runId }): Said[] => {
    const text = kind === "error" ? payload.message : payload.text
    if (typeof text !== "string" || !text.trim()) return []
    // What was said aloud in an earlier call, so this call remembers it. It is talk, not work: it never sets the state.
    if (kind === "talk_turn") return [{ who: payload.role === "assistant" ? "Me (spoken)" : "Person (spoken)", text }]
    // A wake or a delegated result the platform queued is not something the person asked.
    if (kind === "user_message") return [{ who: talkAutomatic(payload) ? "Automatic" : "Person", text, runId }]
    return kind === "assistant_message" ? [{ who: "Me", text, runId }] : kind === "error" ? [{ who: "Failed", text, runId }] : []
  })
  // An answer from before the events read still is the newest one, so it leads the conversation.
  if (latest?.trim() && !said.some(entry => entry.who === "Me")) said.unshift({ who: "Me", text: latest })
  const asks = (entry: Said) => entry.who === "Person" || entry.who === "Automatic"
  const named = (entry?: Said) => !entry ? "a request"
    : `${entry.who === "Automatic" ? "an automatic follow-up, " : ""}"${line(entry.text, OLDER)}"`
  const requestOf = (run: { id: string }) => said.findLast(entry => entry.runId === run.id && asks(entry))
  // A request sent while another is running is in the conversation already, but it is queued, not being worked on.
  const busy = session.status === "running" || session.status === "allocating" || session.status === "waiting_approval"
  // While the session is busy and no turn has left the queue yet, the oldest is the one being started.
  const active = runs.find(run => run.status !== "queued") ?? (busy ? runs[0] : undefined)
  const current = active ? requestOf(active) : busy ? said.findLast(asks) : undefined
  const queued = runs.filter(run => run !== active).flatMap(run => requestOf(run) ?? []).slice(0, QUEUED)
  const spoken = (entry: Said) => entry.who.endsWith("(spoken)")
  const work = said.filter(entry => !spoken(entry))
  const last = work.at(-1)
  const state = active?.status === "waiting_approval" || session.status === "waiting_approval"
    ? `I have stopped in the middle of ${named(current)} and am waiting for the person to approve or deny an action on their screen.`
    : active || busy ? `I am working right now on ${named(current)}. It is not finished.`
      : queued.length ? "I am not working right now. The next request is queued and has not started."
      : !last ? "Nothing has been asked in this session yet."
      : last.who === "Me" ? "I am not working right now. My last answer below is where we are."
      : last.who === "Failed" ? "I am not working right now. My last turn failed, as the end of the conversation below shows."
      : "I am not working right now. The last request has no answer from me on record, so it may have failed or been stopped."
  const head = [
    `Session: ${line(session.title, 120) || "Untitled"}`,
    `State: ${state}`,
    ...(queued.length ? [`Queued${active ? " behind it" : ""}, not started: ${queued.map(named).join("; ")}`] : []),
    ...(session.needsYou ? [`Waiting on the person for: ${line(session.needsYou, 200)}`] : []),
    ...pullRequests.slice(0, PULL_REQUESTS).map(pr => `Pull request ${pr.prNumber} in ${line(pr.repository, 80)}: ${line(pr.status, 20)}`),
  ]
  const opening = line(first, OLDER)
  const recent = new Set([...work.slice(-MESSAGES), ...said.filter(spoken).slice(-SPOKEN)])
  const answer = work.findLast(entry => entry.who === "Me")
  const written = (entry: Said) => `${entry.who}: ${line(entry.text, entry === answer ? NEWEST : spoken(entry) ? SPOKEN_CHARS : OLDER)}`
  // What the state line points at goes in first: the newest answer and the newest request. Then the rest,
  // newest first, so when the cap is reached it is the oldest that goes.
  const order = [answer, work.findLast(asks), ...said.filter(entry => recent.has(entry)).reverse()].filter(entry => entry !== undefined)
  const kept = new Set<Said>()
  let room = TALK_BRIEF_CHARS - head.join("\n").length - opening.length - 200
  for (const entry of order) {
    if (kept.has(entry)) continue
    const size = written(entry).length + 1
    if (size > room) break
    room -= size
    kept.add(entry)
  }
  const shown = said.filter(entry => kept.has(entry)).map(written)
  const started = opening && shown[0] !== `Person: ${opening}` ? [`First request: ${opening}`] : []
  const older = partial || said.length > shown.length || started.length ? ["(Earlier conversation is left out.)"] : []
  return [
    TALK_BRIEF_OPEN, ...head, ...started,
    ...(shown.length ? ["Recent conversation, oldest first:", ...older, ...shown] : []),
    TALK_BRIEF_CLOSE,
  ].join("\n")
}
