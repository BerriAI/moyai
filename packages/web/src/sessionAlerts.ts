import { sameData } from "./sameData"

export const RECENT_SESSIONS_ERROR = "Couldn’t update recent sessions."

export function sessionAlertMessage(sessionError: string, recentSessionsError: string) {
  return sessionError || recentSessionsError
}

function isCurrentRecentSessionsRequest(
  generation: number,
  recentSessionsGeneration: { current: number },
  accept: () => boolean,
) {
  return accept() && generation === recentSessionsGeneration.current
}

/** Slack had not answered about the pending sessions when this list was sent. Keep their rows until it does. */
export function keepPendingSessions<T extends { id: string }>(previous: T[], next: T[], pending: string[]) {
  return pending.length ? [...next, ...previous.filter(session => pending.includes(session.id))] : next
}

/** The next list, with every item that did not change kept as the object the page already holds, and the previous
    list itself when nothing changed. Each update sends the whole list again and most of it is the same, so what
    the page works out per session, or per list, is only redone for what changed. */
export function keepUnchanged<T extends { id: string }>(previous: T[], next: T[]): T[] {
  const held = new Map(previous.map(item => [item.id, item]))
  let same = previous.length === next.length
  const kept = next.map((item, index) => {
    const old = held.get(item.id)
    const keep = old !== undefined && sameData(old, item) ? old : item
    if (keep !== previous[index]) same = false
    return keep
  })
  return same ? previous : kept
}

export async function refreshRecentSessions<T, F = never>(
  listSessions: () => Promise<{ sessions: T; folders?: F[]; sharedPending?: string[] }>,
  recentSessionsGeneration: { current: number },
  accept: () => boolean,
  setSessions: (sessions: T, folders: F[], sharedPending: string[]) => void,
  setRecentSessionsError: (message: string) => void,
) {
  const generation = ++recentSessionsGeneration.current
  try {
    const { sessions, folders, sharedPending } = await listSessions()
    if (!isCurrentRecentSessionsRequest(generation, recentSessionsGeneration, accept)) return
    setSessions(sessions, folders ?? [], sharedPending ?? [])
    setRecentSessionsError("")
  } catch (error) {
    if (isCurrentRecentSessionsRequest(generation, recentSessionsGeneration, accept)) {
      setRecentSessionsError(RECENT_SESSIONS_ERROR)
    }
    throw error
  }
}

export async function refreshSessionDetailAndList(
  sessionRefreshRef: { current: number },
  cancelled: () => boolean,
  refreshDetail: (revision: number, accept: () => boolean) => Promise<void>,
  refreshList: () => Promise<void>,
) {
  const revision = ++sessionRefreshRef.current
  const acceptDetail = () => !cancelled() && revision === sessionRefreshRef.current
  await Promise.all([
    refreshDetail(revision, acceptDetail),
    refreshList(),
  ])
}
