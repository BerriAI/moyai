import { slackMessageUrl } from "@moyai/shared"
import React from "react"
import { MessagesSquare, Slack } from "lucide-react"
import { Attachment } from "./Attachment"
import { Markdown } from "./Markdown"
import type { Session, SessionEvent, WorkspaceThreadPage } from "@moyai/shared"
import { api, type WorkspaceProvider } from "../v2-api"
import { accessDenied, workspaceHistory } from "./workspaceHistory"
import { workspaceTimeline, type WorkspaceMessageView } from "./workspaceTimeline"

export const WorkspaceSessions = React.createContext<{ slack: ReadonlySet<string>; teams: ReadonlySet<string> }>({ slack: new Set(), teams: new Set() })

export function useWorkspaceSessions(provider: WorkspaceProvider, sessions: Session[], activeSessionId: string | null) {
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
      void api.workspaceSessions(provider, signal).then(result => {
        if (signal.aborted) return
        setIds(new Set(result.sessions))
        // Unlinking from a DM can happen outside this tab.
        timer = setTimeout(sync, 60_000)
      }).catch(error => {
        if (signal.aborted) return
        if (accessDenied(error)) setIds(new Set())
        timer = setTimeout(sync, 5_000)
      })
    }
    sync()
    document.addEventListener("visibilitychange", sync)
    window.addEventListener("moyai-workspace-changed", sync)
    return () => {
      clearTimeout(timer)
      request?.abort()
      document.removeEventListener("visibilitychange", sync)
      window.removeEventListener("moyai-workspace-changed", sync)
    }
  }, [key, provider])
  return ids
}

export function useWorkspaceThread(sessionId: string | null, provider?: WorkspaceProvider) {
  const [thread, setThread] = React.useState<{ id: string; page?: WorkspaceThreadPage; failed: boolean }>()
  const reader = React.useRef<ReturnType<typeof workspaceHistory> | undefined>(undefined)
  const retry = React.useCallback(() => { void reader.current?.() }, [])

  React.useEffect(() => {
    if (!provider || !sessionId) return
    const controller = new AbortController()
    const { signal } = controller
    reader.current = workspaceHistory(
      (cursor, oldest) => api.workspaceThread(provider, sessionId, signal, cursor, oldest),
      (page, failed) => setThread({ id: sessionId, page, failed }),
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
  }, [provider, sessionId, retry])

  const changed = React.useCallback(({ kind, payload }: SessionEvent) => {
    if (kind === "conversation_changed" && typeof payload.ts === "string" && !payload.mirrored) {
      void reader.current?.(payload.ts)
    }
  }, [])

  const current = provider && thread?.id === sessionId ? thread : undefined
  const project = React.useCallback((events: SessionEvent[]) =>
    current?.page || events.some(event => event.payload.source) ? workspaceTimeline(events, current?.page) : events,
  [current?.page])
  return { project, changed, failed: current?.failed, retry }
}

export function WorkspaceMessage({ message, sessionId }: { message: WorkspaceMessageView; sessionId: string }) {
  const { author, channel, mine, text, ts, edited } = message
  const teams = message.provider === "teams"
  const name = teams ? "Teams" : "Slack"
  const Icon = teams ? MessagesSquare : Slack
  const date = new Date(Number(ts) * (teams ? 1 : 1000))
  const url = teams ? `https://teams.microsoft.com/l/message/${encodeURIComponent(channel)}/${encodeURIComponent(ts)}`
    : slackMessageUrl(channel, ts, message.threadTs)
  return <article className={`message slack-message${mine ? " user-message" : ""}`} aria-label={`${author} on ${name}`}>
    <a href={url} target="_blank" rel="noreferrer" title={`Open in ${name}`}>
      <Icon size={13} aria-label={name} /><strong>{author}</strong>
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
