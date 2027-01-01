import type { FastifyInstance, FastifyReply } from "fastify"
import type { AppConfig } from "../config.js"
import { actingUser, getRequestUser } from "../auth/auth.js"
import type { Store } from "../db/store.js"
import { hiddenBots, requestSessions } from "../runtime/incognito.js"
import type { OutcomeService } from "../runtime/outcomes.js"

async function handle(reply: FastifyReply, action: () => Promise<unknown>) {
  try {
    return await action()
  } catch (error) {
    const statusCode = error instanceof Error ? (error as Error & { statusCode?: unknown }).statusCode : undefined
    if (error instanceof Error && typeof statusCode === "number") return reply.status(statusCode).send({ error: error.message })
    throw error
  }
}

export function registerOutcomeRoutes(app: FastifyInstance, config: AppConfig, store: Store, outcomes: OutcomeService): void {
  app.get("/api/outcomes", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const hidden = actingUser(request) ? await hiddenBots(store) : undefined
    return { outcomes: (await outcomes.list(user.id)).filter(outcome => !hidden?.has(outcome.botId)) }
  })

  app.post("/api/outcomes", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return handle(reply, async () => reply.status(201).send({ outcome: await outcomes.create(user.id, request.body ?? {}) }))
  })

  app.get<{ Params: { id: string } }>("/api/outcomes/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return handle(reply, async () => outcomes.detail(user.id, request.params.id, await requestSessions(store, user.id, Boolean(actingUser(request)))))
  })

  app.patch<{ Params: { id: string } }>("/api/outcomes/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return handle(reply, async () => ({ outcome: await outcomes.update(user.id, request.params.id, request.body ?? {}) }))
  })

  app.delete<{ Params: { id: string } }>("/api/outcomes/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return handle(reply, async () => { await outcomes.remove(user.id, request.params.id); return { ok: true } })
  })

  app.post<{ Params: { id: string } }>("/api/outcomes/:id/run", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return handle(reply, () => outcomes.runNow(user.id, request.params.id, user.teamId))
  })
}
