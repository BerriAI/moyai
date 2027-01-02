import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { SessionNotifications } from "@moyai/shared"
import { actingUser, getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { personId } from "../plugins/notifications/comments.js"
import { forkFromComment } from "../plugins/notifications/fork.js"
import { notificationStore } from "../plugins/notifications/store.js"

const ForkInput = z.object({
  /** The comment to fork from. The fork carries the conversation up to and including it. */
  seq: z.number().int().positive(),
  /** One per press of the button, so a request sent again finds the fork it already made. */
  operationKey: z.string().min(1).max(100),
}).strict()

const ReadInput = z.object({
  ids: z.array(z.string().min(1).max(100)).min(1).max(200).optional(),
  /** Who the page believes is signed in. A page left open across a change of sign-in must not mark the next person's lines. */
  reader: z.string().min(1).max(200).optional(),
}).strict()

/**
 * A person's notifications: the sessions they were asked into and the replies to what they asked.
 * Every route answers for the signed-in person alone, and never for an agent acting as them.
 * Register after the session routes, whose hook keeps `/api/sessions/:id/...` to the session's owner.
 */
export function registerNotificationRoutes(app: FastifyInstance, config: AppConfig, store: Store, orchestrator: SessionOrchestrator): void {
  const notifications = notificationStore(store)
  const rateLimit = { config: { rateLimit: { max: 240, timeWindow: "1 minute" } } }
  const reader = (request: Parameters<typeof getRequestUser>[0]) => actingUser(request) ? null : getRequestUser(request, config)

  app.get("/api/notifications", rateLimit, async (request, reply): Promise<SessionNotifications | void> => {
    const user = reader(request)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return notifications.listNotifications(await personId(store, user), user.id)
  })

  // Without `ids` every line is marked read. Another person's line is left as it is.
  app.post("/api/notifications/read", rateLimit, async (request, reply): Promise<SessionNotifications | void> => {
    const user = reader(request)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const me = await personId(store, user)
    const input = ReadInput.parse(request.body ?? {})
    if (input.reader && input.reader !== user.id) return reply.status(409).send({ error: "You are signed in as someone else now. Reload the page." })
    await notifications.markNotificationsRead(me, input.ids)
    return notifications.listNotifications(me, user.id)
  })

  // The owner takes back an invitation. The person can no longer open the session, and their line about it goes.
  app.delete<{ Params: { id: string; userId: string } }>("/api/sessions/:id/asks/:userId", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const session = await store.getSession(request.params.id)
    if (!session || session.userId !== user.id) return reply.status(404).send({ error: "Session not found" })
    // With the session locked, as a reply is, so a reply being written cannot land after its writer is removed.
    const asks = await store.withSession(session.id, async tx => {
      const locked = notificationStore(tx)
      return await locked.removeAsk(session.id, request.params.userId) ? locked.sessionAsks(session.id) : null
    })
    if (!asks) return reply.status(404).send({ error: "Nobody by that name was asked in." })
    return { ok: true, asks }
  })

  // Someone asked in takes the conversation, up to the comment that asked, into a session of their own.
  // The session routes' hook has checked that they were asked in, and refuses an agent acting as them.
  app.post<{ Params: { id: string } }>("/api/sessions/:id/fork", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    const user = reader(request)
    if (!user) return reply.status(getRequestUser(request, config) ? 403 : 401).send({ error: "Only a signed-in person can fork a session." })
    const source = await store.getSession(request.params.id)
    if (!source) return reply.status(404).send({ error: "Session not found" })
    const session = await forkFromComment(store, orchestrator, user, source, ForkInput.parse(request.body))
    return reply.status(201).send({ session: { ...session, sandboxEndpoint: null } })
  })
}
