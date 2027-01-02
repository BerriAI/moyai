import React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { SessionNotifications } from "@moyai/shared"
import { api } from "../v2-api"

/** One cache entry per account, so a tab that changes account never shows the last one's lines. */
const notificationsKey = (accountId?: string) => ["notifications", accountId ?? ""] as const

/**
 * The signed-in person's notifications. The tab's count and the page read this one query, so they always agree.
 * Nothing pushes a new line to the page, so it is read again every half minute and when the page is shown again.
 */
export function useNotifications(accountId?: string, enabled = true) {
  const client = useQueryClient()
  const key = React.useMemo(() => notificationsKey(accountId), [accountId])
  const writes = React.useRef<Promise<unknown>>(Promise.resolve())
  const query = useQuery({
    queryKey: key, queryFn: ({ signal }) => api.notifications(signal), enabled,
    refetchInterval: 30_000, refetchOnWindowFocus: true,
  })
  // The account this page is showing now. A mark that waited its turn is dropped once that has changed.
  const shown = React.useRef(accountId)
  shown.current = accountId
  /** Marks these lines read, or every line when none are named. */
  const markRead = React.useCallback((ids?: string[]) => {
    // One at a time, in the order asked: an earlier answer arriving late would make later lines unread again.
    const write = writes.current.catch(() => {}).then(async () => {
      // The page may change account at any wait below. From then on this mark is nobody's: it is not sent,
      // its answer is not kept, and its failure is not shown to the next person.
      const left = () => shown.current !== accountId
      if (left()) return
      // A read still under way would answer with the lines as they were, and put the count back.
      await client.cancelQueries({ queryKey: key })
      if (left()) return
      try {
        // The server refuses the mark when the sign-in has changed in another tab since this page was drawn.
        const answer = await api.markNotificationsRead(ids, accountId)
        if (!left()) client.setQueryData<SessionNotifications>(key, answer)
      } catch (error) {
        if (!left()) throw error
      }
    })
    writes.current = write
    return write
  }, [accountId, client, key])
  // With nobody signed in there is nothing to read, and nothing to wait for.
  return { ...query, isPending: enabled && query.isPending, unread: query.data?.unread ?? 0, markRead }
}

/** The unread count as the tab shows it. Nothing is shown for none. */
export function NotificationCount({ count }: { count: number }) {
  return count > 0 ? <span className="nav-count" aria-hidden>{count > 99 ? "99+" : count}</span> : null
}

/** How a control that carries the count is read out. */
export const unreadLabel = (label: string, count: number) => count > 0 ? `${label}, ${count} unread` : label
