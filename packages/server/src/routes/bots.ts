import { randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import { BotSchema } from "@moyai/shared"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { getRequestUser, usesVerifiedIdentity } from "../auth/auth.js"

const BotUpdateSchema = BotSchema.pick({
  name: true,
  description: true,
  avatarIcon: true,
  avatarColor: true,
  systemPrompt: true,
  harnessId: true,
  modelId: true,
  maxChildSessions: true,
  enabled: true,
}).partial().strict()

const DelegationSchema = z.object({
  prompt: z.string().trim().min(1, "Enter a task for this bot."),
  parentSessionId: z.string().optional(),
})

export function registerBotRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  orchestrator: Pick<SessionOrchestrator, "createSession" | "startTurn">,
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
    const parsed = BotSchema.safeParse({
      id: `bot-${randomUUID()}`,
      name: body.name,
      description: body.description ?? "",
      avatarIcon: body.avatarIcon,
      avatarColor: body.avatarColor,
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
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? "Invalid bot settings." })
    const bot = parsed.data
    await store.upsertBot(bot)
    return reply.status(201).send({ bot })
  })

  app.patch("/api/bots/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const existing = await store.getBot(id)
    if (!existing || (usesVerifiedIdentity(config) && existing.ownerId !== user.id)) return reply.status(404).send({ error: "Bot not found" })
    const parsed = BotUpdateSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? "Invalid bot settings." })
    const bot = BotSchema.parse({ ...existing, ...parsed.data, updatedAt: new Date().toISOString() })
    await store.upsertBot(bot)
    return { bot }
  })

  app.post("/api/bots/:id/delegate", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const bot = await store.getBot(id)
    if (!bot) return reply.status(404).send({ error: "Bot not found" })
    if (!bot.enabled) return reply.status(400).send({ error: "This bot is disabled. Enable it before starting a session." })
    const parsed = DelegationSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? "Enter a task for this bot." })
    const body = parsed.data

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
    if (usesVerifiedIdentity(config) && (await store.getBot(id))?.ownerId !== user.id) {
      return reply.status(404).send({ error: "Bot not found" })
    }
    const ok = await store.deleteBot(id)
    return reply.status(ok ? 200 : 404).send({ ok })
  })
}
