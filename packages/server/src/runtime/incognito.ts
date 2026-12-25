import type { Bot, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"

/**
 * The user's sessions that `caller` may find, read or message.
 *
 * An incognito session is reachable only from itself, the sessions it started or was started by, and, for an
 * incognito bot, that bot's other sessions. Every tool that looks across sessions must start from this list.
 */
export async function reachableSessions(store: Store, caller: Session, userId = caller.userId): Promise<Session[]> {
  const sessions = await store.listSessions(userId)
  if (!sessions.some(session => session.incognito)) return sessions
  const ownBot = caller.botId && (await store.getBot(caller.botId))?.incognito ? caller.botId : undefined
  const parents = new Map(sessions.map(session => [session.id, session.parentSessionId]))
  const startedBy = (id: string, ancestor: string) => {
    const seen = new Set<string>()
    for (let at = parents.get(id); at && !seen.has(at); at = parents.get(at)) {
      if (at === ancestor) return true
      seen.add(at)
    }
    return false
  }
  return sessions.filter(session => !session.incognito || session.id === caller.id
    || (ownBot && session.botId === ownBot) || startedBy(session.id, caller.id) || startedBy(caller.id, session.id))
}

/** An incognito bot takes work only from its owner in the app and from its own sessions. */
export function canReachBot(caller: Pick<Session, "botId">, bot: Bot) {
  return !bot.incognito || caller.botId === bot.id
}
