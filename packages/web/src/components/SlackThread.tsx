import { slackMessageUrl } from "@moyai/shared"
import React from "react"
import { Slack } from "lucide-react"
import { Attachment } from "./Attachment"
import { Markdown } from "./Markdown"
import type { Session, SessionEvent, SlackThreadPage } from "@moyai/shared"
import { api } from "../v2-api"
import { keepSame } from "../sameData"
import { accessDenied, slackHistory } from "./slackHistory"
import { slackTimeline, type SlackMessageView } from "./slackTimeline"

export const SlackSessions = React.createContext<ReadonlySet<string>>(new Set())

export function useSlackSessions(sessions: Session[], activeSessionId: string | null) {
  const [ids, setIds] = React.useState(new Set<string>())
  const key = React.useMemo(() => {
    const ids = new Set(sessions.map(s => s.id))
    if (activeSessionId) ids.add(activeSessionId)
    return [...ids].sort().join()
  }, [sessions, activeSessionId])
  React.useEffect(() => {
    if (!key) { setIds(new Set()); return }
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
        // Asked again every minute and on every return to the tab. The same answer must not redraw every list that reads it.
        const ids = new Set(result.sessions)
        setIds(known => known.size === ids.size && [...ids].every(id => known.has(id)) ? known : ids)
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
  return ids
}

export function useSlackThread(sessionId: string | null, connected: boolean) {
  const [thread, setThread] = React.useState<{ id: string; page?: SlackThreadPage; failed: boolean }>()
  const reader = React.useRef<ReturnType<typeof slackHistory> | undefined>(undefined)
  const retry = React.useCallback(() => { void reader.current?.() }, [])

  React.useEffect(() => {
    if (!connected || !sessionId) return
    const controller = new AbortController()
    const { signal } = controller
    reader.current = slackHistory(
      (cursor, oldest) => api.slackThread(sessionId, signal, cursor, oldest),
      // Read again on every return to the tab. An unchanged thread must not rebuild the conversation it is merged into.
      (page, failed) => setThread(known => keepSame(known, { id: sessionId, page, failed })),
      signal,
    )
    retry()
    const onVisible = () => { if (!document.hidden) retry() }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      controller.abort()
      reader.current = undefined
      setThread(undefined)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [connected, sessionId, retry])

  const changed = React.useCallback(({ kind, payload }: SessionEvent) => {
    if (kind === "conversation_changed" && typeof payload.ts === "string" && !payload.mirrored) {
      void reader.current?.(payload.ts)
    }
  }, [])

  const current = connected && thread?.id === sessionId ? thread : undefined
  const project = React.useCallback((events: SessionEvent[]) =>
    current?.page || events.some(event => event.payload.source) ? slackTimeline(events, current?.page) : events,
  [current?.page])
  const destination = current?.page?.webMessages && current.page.channel.startsWith("D")
    ? "your Slack DM" : undefined
  return { project, changed, channelName: current?.page?.channelName, failed: current?.failed, retry, destination, repliesShared: !!current?.page?.webAnswers }
}

// Slack hosts the picture. Fall back to its mark when there is none or it no longer loads.
function SlackAvatar({ url }: { url?: string }) {
  const [failed, setFailed] = React.useState<string>()
  return url && url !== failed
    ? <img className="speaker-avatar" src={url} alt="" referrerPolicy="no-referrer" onError={() => setFailed(url)} />
    : <span className="speaker-avatar"><Slack size={15} aria-hidden /></span>
}

export function SlackMessage({ message, sessionId }: { message: SlackMessageView; sessionId: string }) {
  const { author, avatar, channel, mine, text, ts, edited } = message
  const date = new Date(Number(ts) * 1000)
  const url = slackMessageUrl(channel, ts, message.threadTs)
  return <article className={`message slack-message${mine ? " user-message" : ""}`} aria-label={`${author} on Slack`}>
    <a href={url} target="_blank" rel="noreferrer" title="Open in Slack">
      {mine !== false ? <Slack size={13} aria-label="Slack" /> : <SlackAvatar url={avatar} />}<strong>{author}</strong>
      {Number.isFinite(date.valueOf()) && <time dateTime={date.toISOString()} title={date.toLocaleString()}>
        {date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
      </time>}
      {edited && <span>Edited</span>}
    </a>
    <Markdown text={text} breaks />
    {!!message.files?.length && <div className="message-attachments">
      {message.files.map(file => {
        const src = `/api/integrations/slack/threads/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(ts)}/${encodeURIComponent(file.id)}`
        return <Attachment key={src} name={file.name || file.id} src={src} fallback={url} />
      })}
    </div>}
  </article>
}
