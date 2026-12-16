export const RECENT_SESSIONS_ERROR = "Couldn’t update recent sessions."

export function sessionAlertMessage(sessionError: string, recentSessionsError: string) {
  return sessionError || recentSessionsError
}

export async function refreshRecentSessions<T>(
  listSessions: () => Promise<{ sessions: T }>,
  accept: () => boolean,
  setSessions: (sessions: T) => void,
  setRecentSessionsError: (message: string) => void,
) {
  const { sessions } = await listSessions()
  if (!accept()) return
  setSessions(sessions)
  setRecentSessionsError("")
}
