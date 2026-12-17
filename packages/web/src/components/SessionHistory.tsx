import React from "react"
import { ChevronDown, Link2, MessageSquare, Slack, Trash2 } from "lucide-react"
import type { Session } from "@moyai/shared"
import { sessionStatus } from "./SessionStatus"

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" })

function displayTitle(title: string, slack: boolean, preview: string) {
  const clean = slack ? title.replace(/^Slack · /, "").replace(/^\*[^*]+\*\s*\[\d{1,2}:\d{2}\s*[AP]M\]\s*/i, "") : title
  if (preview && /^(hi|hey|hello|can (we|you) fix this|why did that fail)[?!. ]*$/i.test(clean)) return preview
  return clean.trim() || preview || title
}

export function historyRows(sessions: Session[], slack: ReadonlySet<string>) {
  return sessions.map(session => {
    const message = session.lastUserMessage
    const sent = new Date(message?.at ?? session.createdAt)
    const isSlack = slack.has(session.id)
    const text = message?.text ?? ""
    const title = displayTitle(session.title, isSlack, text)
    // An automatic title is usually just the beginning of the first message.
    const preview = text.startsWith(title.replace(/\s+/g, " ").trim()) ? "" : text
    return { session, isSlack, title, preview, sent, day: date.format(sent), clock: time.format(sent) }
  }).sort((a, b) => b.sent.getTime() - a.sent.getTime() || a.session.id.localeCompare(b.session.id))
}

type Row = ReturnType<typeof historyRows>[number]

export function filterHistoryRows(rows: Row[], term: string) {
  return term ? rows.filter(({ session, title }) =>
    [session.title, title, session.lastUserMessage?.text ?? ""].some(value => value.toLowerCase().includes(term))) : rows
}

export function SessionHistory({ rows, selected, onOpen, onDelete }: {
  rows: Row[]; selected: string | null; onOpen(id: string): void; onDelete(session: Session): void
}) {
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const labels = new Map([[date.format(today), "Today"], [date.format(yesterday), "Yesterday"]])
  const days = new Map<string, Row[]>()
  for (const row of rows) {
    if (!days.has(row.day)) days.set(row.day, [])
    days.get(row.day)!.push(row)
  }
  return <>{Array.from(days, ([day, items]) => (
    <details className="session-day" key={day} open>
      <summary>{labels.get(day) ?? day}<ChevronDown size={12} aria-hidden /></summary>
      {items.map(({ session, title, preview, isSlack, clock }) => {
        const Source = isSlack ? Slack : MessageSquare
        const status = sessionStatus[session.status]
        const quiet = session.status === "paused" || session.status === "idle"
        return <div key={session.id} className="sidebar-session">
          <button className="sidebar-session-link" onClick={() => onOpen(session.id)}
            aria-current={selected === session.id ? "page" : undefined}
            title={[session.title, preview, status, day, clock].filter(Boolean).join(" · ")}>
            <span className="session-byline">
              <Source size={11} aria-hidden />{isSlack ? "Slack" : "Moyai"}
              {session.linkedFromSessionId && <Link2 size={11} aria-label="Linked session" />}
              {quiet ? <span className="sr-only">{status}</span> :
                <span className="session-state" data-status={session.status}>{status}</span>}
              <time dateTime={session.lastUserMessage?.at ?? session.createdAt}
                aria-label={`${session.lastUserMessage ? "Last message" : "Created"} ${day}, ${clock}`}>{clock}</time>
            </span>
            <span className="session-title">{title}</span>
            {preview && <span className="session-preview">{preview}</span>}
          </button>
          <button className="sidebar-session-delete" aria-label={`Delete session: ${session.title}`}
            onClick={() => onDelete(session)}><Trash2 size={14} /></button>
        </div>
      })}
    </details>
  ))}</>
}
