import type { Bot, Session } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import { actingUser } from "../auth/auth.js"
import type { Store } from "../db/store.js"
import { outcomeStore } from "../plugins/outcomes/store.js"
import { botStore } from "../plugins/bots/store.js"

/**
 * The user's sessions that `caller` may find, read or message.
 *
 * An incognito session is reachable only from itself, the sessions it started or was started by, and, for an
 * incognito bot, everything that bot's sessions started. A harness switch counts as starting the linked session.
 * An unpersonalized caller reaches only its own family of sessions, incognito or not.
 * Every tool that looks across sessions must start from this list.
 */
export async function reachableSessions(store: Store, caller: Session, userId = caller.userId): Promise<Session[]> {
  const sessions = await store.listSessions(userId)
  if (!caller.unpersonalized && !sessions.some(session => session.incognito)) return sessions
  const ownBot = caller.botId && (await botStore(store).getBot(caller.botId))?.incognito ? caller.botId : undefined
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
  if (caller.unpersonalized) return sessions.filter(session => callerLineage.has(session.id) || lineage(session).has(caller.id))
  return sessions.filter(session => {
    if (!session.incognito) return true
    // A standard bot's new task can sit under a chat from when the bot was incognito. It must not open that chat.
    if (caller.incognito && callerLineage.has(session.id)) return true
    const origins = lineage(session)
    return origins.has(caller.id) || (ownBot && [...origins].some(id => byId.get(id)?.botId === ownBot))
  })
}

/** The sessions a web request may list. An agent acting as the owner sees no incognito ones: no session asked. */
export async function requestSessions(store: Store, userId: string, acting: boolean): Promise<Session[]> {
  const sessions = await store.listSessions(userId)
  return acting ? sessions.filter(session => !session.incognito) : sessions
}

/** An incognito bot takes work only from its owner in the app and from its own sessions. */
export function canReachBot(caller: Pick<Session, "botId">, bot: Bot) {
  return !bot.incognito || caller.botId === bot.id
}

/** The incognito bots a session, or an agent acting as the owner, must not see or use. */
export async function hiddenBots(store: Store, caller?: Pick<Session, "botId">): Promise<Set<string>> {
  return new Set((await botStore(store).listBots()).filter(bot => bot.incognito && bot.id !== caller?.botId).map(bot => bot.id))
}

/**
 * Keeps an agent acting as the owner away from incognito bots and chats it names in a web request, whichever route
 * it uses. Reading an incognito session itself is refused by the session routes.
 */
export function registerIncognitoGuard(app: FastifyInstance, store: Store) {
  app.addHook("preHandler", async (request, reply) => {
    if (!actingUser(request)) return
    const url = request.routeOptions.url ?? ""
    const { id } = (request.params ?? {}) as { id?: string }
    const named = [request.query, request.body].map(input => (input ?? {}) as { botId?: unknown; parentSessionId?: unknown })
    const bots = named.map(input => input.botId)
    if (id && url.startsWith("/api/bots/:id")) bots.push(id)
    if (id && url.startsWith("/api/automations/:id")) bots.push((await store.getAutomation(id))?.botId)
    if (id && url.startsWith("/api/outcomes/:id")) bots.push((await outcomeStore(store).getOutcome(id))?.botId)
    for (const bot of bots) {
      if (typeof bot === "string" && (await botStore(store).getBot(bot))?.incognito) return reply.status(404).send({ error: "Not found" })
    }
    // A session can reach the incognito session that started it, so naming one as a parent would open it.
    for (const { parentSessionId } of named) {
      if (typeof parentSessionId === "string" && (await store.getSession(parentSessionId))?.incognito) {
        return reply.status(404).send({ error: "Parent session not found" })
      }
    }
  })
}
