import type { Session, SessionEvent } from "@moyai/shared"

/** What a call is told about its session. The conversation is the harness's own history: requests and answers. */
export type TalkBriefInput = {
  session: Pick<Session, "title" | "status"> & { needsYou?: string | null }
  /** Requests and answers, oldest first. Anything else is ignored. */
  events: Array<Pick<SessionEvent, "kind" | "payload">>
  /** The request that started the session, for when `events` no longer reaches back that far. */
  first?: string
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
const PULL_REQUESTS = 3

/**
 * One line of someone's text. Line breaks and control characters go, so nothing in the record can start a line
 * of its own, and angle brackets go, so nothing can close the fence around it.
 */
const line = (text: unknown, max: number) => {
  const flat = String(text ?? "").replace(/[\s\x00-\x1f\x7f\u2028\u2029]+/g, " ").replace(/[<>]/g, "").trim()
  return flat.length > max ? `${flat.slice(0, max).trimEnd()}…` : flat
}

/**
 * The session as the voice should remember it: what it is, what state the work is in, and the last few
 * requests with their answers. Written in the first person because the voice speaks as the agent.
 * Everything a person or a tool wrote sits inside the fence, flattened to one line each.
 */
export function talkBrief({ session, events, first, pullRequests = [] }: TalkBriefInput): string {
  const said = events.flatMap(({ kind, payload }) => {
    if (kind !== "user_message" && kind !== "assistant_message") return []
    return typeof payload.text === "string" && payload.text.trim() ? [{ mine: kind === "assistant_message", text: payload.text }] : []
  })
  const last = said.at(-1)
  const asked = said.findLast(entry => !entry.mine)
  const request = asked ? `"${line(asked.text, OLDER)}"` : "a request"
  const state = session.status === "waiting_approval"
    ? `I have stopped in the middle of ${request} and am waiting for the person to approve or deny an action on their screen.`
    : session.status === "running" || session.status === "allocating"
      ? `I am working right now on ${request}. It is not finished.`
      : !last ? "Nothing has been asked in this session yet."
      : last.mine ? "I am not working right now. My last answer below is where we are."
      : "I am not working right now. The last request has no answer from me on record, so it may have failed or been stopped."
  const head = [
    `Session: ${line(session.title, 120) || "Untitled"}`,
    `State: ${state}`,
    ...(session.needsYou ? [`Waiting on the person for: ${line(session.needsYou, 200)}`] : []),
    ...pullRequests.slice(0, PULL_REQUESTS).map(pr => `Pull request ${pr.prNumber} in ${line(pr.repository, 80)}: ${line(pr.status, 20)}`),
  ]
  const opening = line(first ?? said.find(entry => !entry.mine)?.text, OLDER)
  // Newest first, so when the cap is reached it is the oldest that goes.
  const shown: string[] = []
  let room = TALK_BRIEF_CHARS - head.join("\n").length - opening.length - 200
  let answers = 0
  for (const entry of said.slice(-MESSAGES).reverse()) {
    const text = `${entry.mine ? "Me" : "Person"}: ${line(entry.text, entry.mine && answers++ === 0 ? NEWEST : OLDER)}`
    if (text.length > room) break
    room -= text.length + 1
    shown.unshift(text)
  }
  const started = opening && shown[0] !== `Person: ${opening}` ? [`First request: ${opening}`] : []
  const older = said.length > shown.length ? ["(Earlier conversation is left out.)"] : []
  return [
    TALK_BRIEF_OPEN, ...head, ...started,
    ...(shown.length ? ["Recent conversation, oldest first:", ...older, ...shown] : []),
    TALK_BRIEF_CLOSE,
  ].join("\n")
}
