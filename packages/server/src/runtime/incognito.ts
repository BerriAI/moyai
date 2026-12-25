import type { Bot, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"

/**
 * The user's sessions that `caller` may find, read or message.
 *
 * An incognito session is reachable only from itself, the sessions it started or was started by, and, for an
 * incognito bot, everything that bot's sessions started. A harness switch counts as starting the linked session.
 * Every tool that looks across sessions must start from this list.
 */
export async function reachableSessions(store: Store, caller: Session, userId = caller.userId): Promise<Session[]> {
  const sessions = await store.listSessions(userId)
  if (!sessions.some(session => session.incognito)) return sessions
  const ownBot = caller.botId && (await store.getBot(caller.botId))?.incognito ? caller.botId : undefined
  const byId = new Map(sessions.map(session => [session.id, session]))
  /** The session itself and everything that led to it. */
  const lineage = (session: Session) => {
    const found = new Set([session.id])
    for (const id of found) {
      const { parentSessionId, linkedFromSessionId } = byId.get(id) ?? {}
      for (const origin of [parentSessionId, linkedFromSessionId]) if (origin) found.add(origin)
    }
    return found
  }
  const callerLineage = lineage(caller)
  return sessions.filter(session => {
    if (!session.incognito || callerLineage.has(session.id)) return true
    const origins = lineage(session)
    return origins.has(caller.id) || (ownBot && [...origins].some(id => byId.get(id)?.botId === ownBot))
  })
}

/** An incognito bot takes work only from its owner in the app and from its own sessions. */
export function canReachBot(caller: Pick<Session, "botId">, bot: Bot) {
  return !bot.incognito || caller.botId === bot.id
}
