import { randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import type { SkillsHub } from "../gateway/skills.js"
import { BotSchema, Mentions, UploadIds } from "@moyai/shared"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { chatSettings, taskError } from "../runtime/tasks.js"
import { getRequestUser } from "../auth/auth.js"
import { resolveSessionDefaults } from "../session-defaults.js"

const BotUpdateSchema = BotSchema.pick({
  name: true,
  description: true,
  avatarIcon: true,
  avatarColor: true,
  systemPrompt: true,
  harnessId: true,
  blueprintId: true,
  modelId: true,
  maxChildSessions: true,
  enabled: true,
}).partial().extend({ expectedUpdatedAt: z.string().optional() }).strict()

const DelegationSchema = z.object({
  mentions: Mentions.optional(),
  prompt: z.string().trim().min(1, "Enter a task for this bot."),
  parentSessionId: z.string().min(1).optional(),
  operationKey: z.string().min(1).max(256).optional(),
  uploadIds: UploadIds,
})

export function registerBotRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  orchestrator: Pick<SessionOrchestrator, "createSession" | "startTask" | "getBlueprint">,
  skills: SkillsHub,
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
    const defaults = body.harnessId == null || body.modelId == null ? await resolveSessionDefaults(store, config) : undefined
    const parsed = BotSchema.safeParse({
      id: `bot-${randomUUID()}`,
      name: body.name,
      description: body.description ?? "",
      avatarIcon: body.avatarIcon,
      avatarColor: body.avatarColor,
      ownerId: user.id,
      harnessId: body.harnessId ?? defaults?.harnessId,
      blueprintId: body.blueprintId ?? "portable-default",
      modelId: body.modelId ?? defaults?.modelId,
      systemPrompt: body.systemPrompt ?? "",
      maxChildSessions: body.maxChildSessions ?? 5,
      enabled: body.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    })
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? "Invalid bot settings." })
    const bot = parsed.data
    try {
      orchestrator.getBlueprint(bot.blueprintId)
    } catch {
      return reply.status(400).send({ error: `Unknown sandbox '${bot.blueprintId}'.` })
    }
    await store.upsertBot(bot)
    return reply.status(201).send({ bot })
  })

  app.patch("/api/bots/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const parsed = BotUpdateSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? "Invalid bot settings." })
    if (parsed.data.blueprintId !== undefined) {
      try {
        orchestrator.getBlueprint(parsed.data.blueprintId)
      } catch {
        return reply.status(400).send({ error: `Unknown sandbox '${parsed.data.blueprintId}'.` })
      }
    }
    const bot = await store.withTaskLock(id, null, async tx => {
      const existing = await tx.getBot(id)
      if (!existing || existing.ownerId !== user.id) return null
      const { expectedUpdatedAt, ...patch } = parsed.data
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== existing.updatedAt) {
        throw taskError(409, "This bot changed while you were editing. Reload to see its latest instructions.")
      }
      const updatedAt = new Date(Math.max(Date.now(), Date.parse(existing.updatedAt) + 1)).toISOString()
      return tx.upsertBot(BotSchema.parse({ ...existing, ...patch, updatedAt }))
    })
    if (!bot) return reply.status(404).send({ error: "Bot not found" })
    return { bot }
  })

  app.post("/api/bots/:id/chat", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const bot = await store.getBot(id)
    if (!bot) return reply.status(404).send({ error: "Bot not found" })
    if (!bot.enabled) return reply.status(400).send({ error: "This bot is disabled. Enable it before starting a session." })
    const session = await orchestrator.createSession({ ...chatSettings(bot), userId: user.id, teamId: user.teamId })
    return { session }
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
    const { mentions, uploadIds: uploads, ...task } = parsed.data
    const selection = await skills.select(user.id, task.prompt, mentions)
    const result = await orchestrator.startTask({ ...task, ...selection, uploads, bot, userAuthored: true, userId: user.id, teamId: user.teamId })
    if (!result) return reply.status(429).send({ error: "This bot has reached its background task limit." })
    return reply.status(result.deduplicated ? 200 : 201).send(result)
  })

  app.delete("/api/bots/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    // Use the same bot lock as chat, task and schedule creation. Check all
    // owners' dependencies without exposing another user's work.
    const result = await store.withTaskLock(id, null, async tx => {
      if ((await tx.getBot(id))?.ownerId !== user.id) return "missing"
      if (await tx.botInUse(id)) return "in-use"
      return await tx.deleteBot(id) ? "deleted" : "missing"
    })
    if (result === "missing") return reply.status(404).send({ error: "Bot not found" })
    if (result === "in-use") {
      return reply.status(409).send({ error: "This bot is still used by a chat, task, or automation. Remove those links before deleting it." })
    }
    return { ok: true }
  })
}
