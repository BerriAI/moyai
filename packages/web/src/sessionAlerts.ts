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

/** A list sent before Slack answered omits some shared sessions. Keep the ones already shown until the next one. */
export function keepSharedSessions<T extends { id: string; sharedBy?: string }>(previous: T[], next: T[], pending = false) {
  if (!pending) return next
  const listed = new Set(next.map(session => session.id))
  return [...next, ...previous.filter(session => session.sharedBy && !listed.has(session.id))]
}

export async function refreshRecentSessions<T, F = never>(
  listSessions: () => Promise<{ sessions: T; folders?: F[] }>,
  recentSessionsGeneration: { current: number },
  accept: () => boolean,
  setSessions: (sessions: T, folders: F[]) => void,
  setRecentSessionsError: (message: string) => void,
) {
  const generation = ++recentSessionsGeneration.current
  try {
    const { sessions, folders } = await listSessions()
    if (!isCurrentRecentSessionsRequest(generation, recentSessionsGeneration, accept)) return
    setSessions(sessions, folders ?? [])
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
