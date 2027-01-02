import React from "react"
import { Bell } from "lucide-react"
import type { SessionNotification } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { EmptyState, ErrorNotice, PanelHeader, errorMessage, useQuietWait } from "./ManagementUI"
import { formatRelativeTime } from "./kanbanState"
import type { useNotifications } from "./useNotifications"
import "./notifications.css"

/** What a line says happened. The session's title follows it, in full. */
const happened = (item: SessionNotification) => item.kind === "asked" ? `${item.from} asked you into` : `${item.from} replied in`

/**
 * Who asked the signed-in person into a session, and who replied to what they asked. Opening a line opens its
 * session and marks the line read.
 */
export function NotificationsPage({ notifications, onOpenSession }: {
  notifications: ReturnType<typeof useNotifications>
  onOpenSession: (notification: SessionNotification) => void
}) {
  const { data, error, isPending, unread, markRead, refetch } = notifications
  const [failure, setFailure] = React.useState("")
  const read = (ids?: string[]) => {
    setFailure("")
    return markRead(ids).catch(cause => setFailure(errorMessage(cause)))
  }
  const items = data?.notifications ?? []
  const waiting = useQuietWait(isPending)
  return <section className="management-panel notifications-page" aria-label="Notifications" aria-busy={isPending || undefined}>
    <div className="panel-content">
      <PanelHeader title="Notifications">
        {unread > 0 && <Button size="sm" variant="ghost" onClick={() => void read()}>Mark all read</Button>}
      </PanelHeader>
      {error && <ErrorNotice>{errorMessage(error)} <button type="button" onClick={() => void refetch()}>Retry</button></ErrorNotice>}
      {failure && <ErrorNotice>{failure}</ErrorNotice>}
      {waiting ? <p className="management-muted loading-hint" role="status">Loading notifications…</p>
        : isPending ? null
        : !items.length ? !error && <EmptyState icon={Bell} title="No notifications"
          description="When a teammate asks you into a session or replies to you, it shows here." />
        : <ul className="notification-lines" aria-label="Notifications">{items.map(item => <li key={item.id}>
          <button type="button" data-unread={!item.read || undefined} aria-label={`${item.read ? "" : "Unread. "}${happened(item)} ${item.sessionTitle}`}
            onClick={() => {
              if (!item.read) void read([item.id])
              onOpenSession(item)
            }}>
            <span className="notification-what">{happened(item)} <b>{item.sessionTitle}</b></span>
            <time dateTime={item.createdAt}>{formatRelativeTime(new Date(item.createdAt))}</time>
            {item.text && <span className="notification-text">{item.text}</span>}
          </button>
        </li>)}</ul>}
    </div>
  </section>
}
