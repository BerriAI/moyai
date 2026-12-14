import { randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import { BotSchema } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { getRequestUser } from "../auth/auth.js"

export function registerBotRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  orchestrator: SessionOrchestrator,
): void {
  app.get("/api/bots", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return { bots: await store.listBots() }
  })

  app.post("/api/bots", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const now = new Date().toISOString()
    const body = (request.body ?? {}) as Record<string, unknown>
    const bot = BotSchema.parse({
      id: body.id ?? `bot-${randomUUID()}`,
      name: body.name,
      description: body.description ?? "",
      ownerId: user.id,
      harnessId: body.harnessId ?? "claude-code",
      blueprintId: body.blueprintId ?? "portable-default",
      modelId: body.modelId ?? config.defaultModel,
      systemPrompt: body.systemPrompt ?? "",
      maxChildSessions: body.maxChildSessions ?? 5,
      enabled: body.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    })
    await store.upsertBot(bot)
    return reply.status(201).send({ bot })
  })

  app.post("/api/bots/:id/delegate", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const bot = await store.getBot(id)
    if (!bot) return reply.status(404).send({ error: "Bot not found" })
    const body = (request.body ?? {}) as { prompt: string; parentSessionId?: string }

    const session = await orchestrator.createSession({
      userId: user.id,
      teamId: user.teamId,
      title: `${bot.name}: ${body.prompt.slice(0, 48)}`,
      harnessId: bot.harnessId,
      blueprintId: bot.blueprintId,
      modelId: bot.modelId,
      parentSessionId: body.parentSessionId ?? null,
      botId: bot.id,
    })
    const { run } = await orchestrator.startTurn({
      sessionId: session.id,
      prompt: bot.systemPrompt ? `${bot.systemPrompt}\n\n${body.prompt}` : body.prompt,
      userId: user.id,
      teamId: user.teamId,
    })
    return reply.status(201).send({ session, run })
  })

  app.delete("/api/bots/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const ok = await store.deleteBot(id)
    return reply.status(ok ? 200 : 404).send({ ok })
  })
}
