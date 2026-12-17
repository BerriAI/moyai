import React from "react"
import { ChevronDown, GitBranch, Link2, MessageSquare, Pin, PinOff, Slack, Trash2 } from "lucide-react"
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

function SessionRow({ row: { session, title, preview, isSlack, day, clock }, child, selected, onOpen, onDelete, onTogglePin }: {
  row: Row; child?: boolean; selected: string | null; onOpen(id: string): void; onDelete(session: Session): void
  onTogglePin(session: Session): void
}) {
  const Source = child ? GitBranch : isSlack ? Slack : MessageSquare
  const status = sessionStatus[session.status]
  const quiet = session.status === "paused" || session.status === "idle"
  return <div className="sidebar-session">
    <button className="sidebar-session-link" onClick={() => onOpen(session.id)}
      aria-current={selected === session.id ? "page" : undefined}
      title={[session.title, preview, status, day, clock].filter(Boolean).join(" · ")}>
      <span className="session-byline">
        <Source size={11} aria-hidden />{child ? "Child" : isSlack ? "Slack" : "Moyai"}
        {session.linkedFromSessionId && <Link2 size={11} aria-label="Linked session" />}
        {quiet ? <span className="sr-only">{status}</span> :
          <span className="session-state" data-status={session.status}>{status}</span>}
        <time dateTime={session.lastUserMessage?.at ?? session.createdAt}
          aria-label={`${session.lastUserMessage ? "Last message" : "Created"} ${day}, ${clock}`}>{clock}</time>
      </span>
      <span className="session-title">{title}</span>
      {preview && <span className="session-preview">{preview}</span>}
    </button>
    <button className="sidebar-session-pin" aria-label={`${session.pinned ? "Unpin" : "Pin"} session: ${session.title}`}
      aria-pressed={session.pinned ?? false} onClick={() => onTogglePin(session)}>
      {session.pinned ? <PinOff size={14} /> : <Pin size={14} />}
    </button>
    <button className="sidebar-session-delete" aria-label={`Delete session: ${session.title}`}
      onClick={() => onDelete(session)}><Trash2 size={14} /></button>
  </div>
}

export function SessionHistory({ rows, flat = false, selected, onOpen, onDelete, onTogglePin }: {
  rows: Row[]; flat?: boolean; selected: string | null; onOpen(id: string): void; onDelete(session: Session): void
  onTogglePin(session: Session): void
}) {
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const labels = new Map([[date.format(today), "Today"], [date.format(yesterday), "Yesterday"]])
  // Group child sessions under their parent; a child whose parent is not listed stays top-level.
  // Search results stay flat so the displayed order matches the ranked order Enter opens.
  const listed = new Set(rows.map(row => row.session.id))
  const children = new Map<string, Row[]>()
  const days = new Map<string, Row[]>()
  // Pinned sessions surface in their own group, above the day groups and outside child nesting.
  const pinned: Row[] = []
  for (const row of rows) {
    if (!flat && row.session.pinned) {
      pinned.push(row)
      continue
    }
    const parentId = row.session.parentSessionId
    if (!flat && parentId && parentId !== row.session.id && listed.has(parentId)) {
      if (!children.has(parentId)) children.set(parentId, [])
      children.get(parentId)!.push(row)
      continue
    }
    if (!days.has(row.day)) days.set(row.day, [])
    days.get(row.day)!.push(row)
  }
  // Grandchildren flatten into the nearest top-level ancestor's group, one indent deep.
  const descendants = (id: string, seen: Set<string>): Row[] => {
    if (seen.has(id)) return []
    seen.add(id)
    return (children.get(id) ?? []).flatMap(row => [row, ...descendants(row.session.id, seen)])
  }
  const rowProps = { selected, onOpen, onDelete, onTogglePin }
  const groups: [string, Row[]][] = [
    ...(pinned.length ? [["Pinned", pinned] as [string, Row[]]] : []),
    ...Array.from(days, ([day, items]) => [labels.get(day) ?? day, items] as [string, Row[]]),
  ]
  return <>{groups.map(([label, items]) => (
    <details className="session-day" key={label} open>
      <summary>{label}<ChevronDown size={12} aria-hidden /></summary>
      {items.map(row => {
        const nested = descendants(row.session.id, new Set())
        return <React.Fragment key={row.session.id}>
          <SessionRow row={row} child={flat && Boolean(row.session.parentSessionId)} {...rowProps} />
          {nested.length > 0 && <div className="session-children" role="group" aria-label={`Child sessions of ${row.session.title}`}>
            {nested.map(childRow => <SessionRow key={childRow.session.id} row={childRow} child {...rowProps} />)}
          </div>}
        </React.Fragment>
      })}
    </details>
  ))}</>
}
