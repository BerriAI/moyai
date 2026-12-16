import { slackMessageUrl } from "@moyai/shared"
import React from "react"
import { Slack } from "lucide-react"
import { Attachment } from "./Attachment"
import type { Session, SessionEvent, SlackThreadPage } from "@moyai/shared"
import { api } from "../v2-api"
import { accessDenied, slackHistory } from "./slackHistory"
import { slackTimeline, type SlackMessageView } from "./slackTimeline"

export const SlackSessions = React.createContext<ReadonlySet<string>>(new Set())

export function SlackOrigins({ sessions, children }: { sessions: Session[]; children: React.ReactNode }) {
  const [ids, setIds] = React.useState(new Set<string>())
  const key = React.useMemo(() => sessions.map(s => s.id).sort().join(), [sessions])
  React.useEffect(() => {
    if (!key) return
    let request: AbortController | undefined
    let timer: ReturnType<typeof setTimeout>
    function sync() {
      clearTimeout(timer)
      request?.abort()
      if (document.hidden) return
      request = new AbortController()
      const { signal } = request
      void api.slackSessions(signal).then(result => {
        if (signal.aborted) return
        setIds(new Set(result.sessions))
        // Unlinking from a Slack DM can happen outside this tab.
        timer = setTimeout(sync, 60_000)
      }).catch(error => {
        if (signal.aborted) return
        if (accessDenied(error)) setIds(new Set())
        timer = setTimeout(sync, 5_000)
      })
    }
    sync()
    document.addEventListener("visibilitychange", sync)
    window.addEventListener("moyai-slack-changed", sync)
    return () => {
      clearTimeout(timer)
      request?.abort()
      document.removeEventListener("visibilitychange", sync)
      window.removeEventListener("moyai-slack-changed", sync)
    }
  }, [key])
  return <SlackSessions.Provider value={ids}>{children}</SlackSessions.Provider>
}

export function useSlackThread(sessionId: string, events: SessionEvent[]) {
  const connected = React.useContext(SlackSessions).has(sessionId)
  const [page, setPage] = React.useState<SlackThreadPage>()
  const [failed, setFailed] = React.useState(false)
  const reader = React.useRef<ReturnType<typeof slackHistory> | undefined>(undefined)
  const seen = React.useRef(0)
  const retry = () => { void reader.current?.() }

  React.useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    const { signal } = controller
    seen.current = events.at(-1)?.seq ?? 0
    reader.current = slackHistory(
      (cursor, oldest) => api.slackThread(sessionId, signal, cursor, oldest),
      (data, error) => { setPage(data); setFailed(error) },
      signal,
    )
    retry()
    const onVisible = () => { if (!document.hidden) retry() }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      controller.abort()
      reader.current = undefined
      setPage(undefined)
      setFailed(false)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [connected, sessionId])

  React.useEffect(() => {
    if (!reader.current) return
    let oldest: string | undefined
    for (let i = events.length - 1; i >= 0 && events[i].seq > seen.current; i--) {
      const { kind, payload } = events[i]
      if (kind !== "conversation_changed" || typeof payload.ts !== "string" || payload.mirrored) continue
      if (!oldest || Number(payload.ts) < Number(oldest)) oldest = payload.ts
    }
    seen.current = events.at(-1)?.seq ?? 0
    if (oldest) void reader.current(oldest)
  }, [events])

  const merged = React.useMemo(() => connected || events.some(event => event.payload.source)
    ? slackTimeline(events, connected ? page : undefined) : events, [connected, events, page])
  return { merged, failed: connected && failed, retry }
}

export function SlackMessage({ message, sessionId }: { message: SlackMessageView; sessionId: string }) {
  const { author, channel, mine, text, ts, edited } = message
  const date = new Date(Number(ts) * 1000)
  const url = slackMessageUrl(channel, ts, message.threadTs)
  return <article className={`message slack-message${mine ? " user-message" : ""}`} aria-label={`${author} on Slack`}>
    <a href={url} target="_blank" rel="noreferrer" title="Open in Slack">
      <Slack size={13} aria-label="Slack" /><strong>{author}</strong>
      {Number.isFinite(date.valueOf()) && <time dateTime={date.toISOString()} title={date.toLocaleString()}>
        {date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
      </time>}
      {edited && <span>Edited</span>}
    </a>
    {text}
    {!!message.files?.length && <div className="message-attachments">
      {message.files.map(file => {
        const src = `/api/integrations/slack/threads/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(ts)}/${encodeURIComponent(file.id)}`
        return <Attachment key={src} name={file.name || file.id} src={src} fallback={url} />
      })}
    </div>}
  </article>
}
