import React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { SessionNotifications } from "@moyai/shared"
import { api } from "../v2-api"

export const notificationsKey = ["notifications"] as const

/**
 * The signed-in person's notifications. The tab's count and the page read this one query, so they always agree.
 * Nothing pushes a new line to the page, so it is read again every half minute and when the page is shown again.
 */
export function useNotifications(enabled = true) {
  const client = useQueryClient()
  const query = useQuery({
    queryKey: notificationsKey, queryFn: ({ signal }) => api.notifications(signal), enabled,
    refetchInterval: 30_000, refetchOnWindowFocus: true,
  })
  /** Marks these lines read, or every line when none are named. */
  const markRead = React.useCallback(async (ids?: string[]) => {
    // A read still under way would answer with the lines as they were, and put the count back.
    await client.cancelQueries({ queryKey: notificationsKey })
    client.setQueryData<SessionNotifications>(notificationsKey, await api.markNotificationsRead(ids))
  }, [client])
  // With nobody signed in there is nothing to read, and nothing to wait for.
  return { ...query, isPending: enabled && query.isPending, unread: query.data?.unread ?? 0, markRead }
}

/** The unread count as the tab shows it. Nothing is shown for none. */
export function NotificationCount({ count }: { count: number }) {
  return count > 0 ? <span className="nav-count" aria-hidden>{count > 99 ? "99+" : count}</span> : null
}

/** How a control that carries the count is read out. */
export const unreadLabel = (label: string, count: number) => count > 0 ? `${label}, ${count} unread` : label
