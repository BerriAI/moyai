import React from "react"
import { Slack } from "lucide-react"
import type { Session, SessionEvent, SlackThreadPage } from "@moyai/shared"
import { api } from "../v2-api"
import { slackTimeline, type SlackMessageView } from "./slackTimeline"

export const SlackSessions = React.createContext<ReadonlySet<string>>(new Set())

export function SlackOrigins({ sessions, children }: { sessions: Session[]; children: React.ReactNode }) {
  const [ids, setIds] = React.useState(new Set<string>())
  const key = sessions.map(s => s.id).sort().join()
  React.useEffect(() => {
    if (!key) return
    const controller = new AbortController()
    void api.slackSessions(controller.signal).then(result => {
      if (!controller.signal.aborted) setIds(new Set(result.sessions))
    }).catch(() => {})
    return () => controller.abort()
  }, [key])
  return <SlackSessions.Provider value={ids}>{children}</SlackSessions.Provider>
}

export function useSlackThread(sessionId: string, events: SessionEvent[]) {
  const connected = React.useContext(SlackSessions).has(sessionId)
  const [page, setPage] = React.useState<SlackThreadPage>()
  const [failed, setFailed] = React.useState(false)
  const [attempt, retry] = React.useReducer(value => value + 1, 0)
  const revision = connected ? events.filter(event => event.kind === "conversation_changed").at(-1)?.seq : undefined

  React.useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    const { signal } = controller
    async function read() {
      const seen = new Set<string>()
      const data = await api.slackThread(sessionId, signal)
      while (data.nextCursor && !signal.aborted) {
        if (seen.has(data.nextCursor)) throw new Error("Repeated Slack cursor")
        seen.add(data.nextCursor)
        const next = await api.slackThread(sessionId, signal, data.nextCursor)
        data.messages.push(...next.messages)
        data.nextCursor = next.nextCursor
      }
      if (!signal.aborted) {
        setPage(data)
        setFailed(false)
      }
    }
    const timer = setTimeout(() => void read().catch(() => {
      if (!signal.aborted) {
        setPage(undefined)
        setFailed(true)
      }
    }), revision ? 200 : 0)
    const onVisible = () => { if (!document.hidden) retry() }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [connected, sessionId, revision, attempt])

  const merged = React.useMemo(() => connected || events.some(event => event.payload.source)
    ? slackTimeline(events, connected ? page : undefined) : events, [connected, events, page])
  return { merged, failed: connected && failed, retry }
}

export function SlackMessage({ message }: { message: SlackMessageView }) {
  const { author, channel, mine, text, ts, edited } = message
  const date = new Date(Number(ts) * 1000)
  const url = `https://slack.com/archives/${encodeURIComponent(channel)}/p${encodeURIComponent(ts.replace(".", ""))}`
  return <article className={`message slack-message${mine ? " user-message" : ""}`} aria-label={`${author} on Slack`}>
    <a href={url} target="_blank" rel="noreferrer" title="Open in Slack">
      <Slack size={13} aria-label="Slack" /><strong>{author}</strong>
      {Number.isFinite(date.valueOf()) && <time dateTime={date.toISOString()} title={date.toLocaleString()}>
        {date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
      </time>}
      {edited && <span>Edited</span>}
    </a>
    {text}
  </article>
}
