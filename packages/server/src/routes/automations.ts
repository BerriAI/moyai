import { randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import { Cron } from "croner"
import { AutomationSchema, type Automation } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { SignInRequired } from "../gateway/login.js"
import { getRequestUser } from "../auth/auth.js"
import { withSpan } from "../telemetry.js"

const EditableAutomationSchema = AutomationSchema.pick({
  name: true, botId: true, triggerType: true, cronExpression: true, webhookProvider: true,
  prompt: true, harnessId: true, blueprintId: true, maxConcurrency: true, enabled: true,
}).partial()

function validateSchedule(auto: Automation): string | null {
  if (!auto.name.trim()) return "Give this automation a name."
  if (!auto.prompt.trim()) return "Add instructions for each run."
  if (auto.triggerType === "webhook") {
    return auto.webhookProvider ? null : "Choose a trigger: Slack mention or webhook."
  }
  if (!auto.cronExpression?.trim()) return "Choose when this automation should run."
  try {
    const check = new Cron(auto.cronExpression, { paused: true })
    const next = check.nextRun()
    check.stop()
    return next ? null : "This schedule has no future runs."
  } catch {
    return "Enter a valid cron expression, for example 0 9 * * 1-5."
  }
}

export class AutomationScheduler {
  private jobs = new Map<string, Cron>()
  private running = new Map<string, number>()

  constructor(
    private readonly store: Store,
    private readonly orchestrator: SessionOrchestrator,
  ) {}

  async syncAll(): Promise<void> {
    this.stopAll()
    const automations = await this.store.listAutomations()
    for (const auto of automations) {
      if (auto.enabled && auto.triggerType === "cron" && auto.cronExpression) {
        this.schedule(auto)
      }
    }
  }

  schedule(auto: Automation): void {
    this.jobs.get(auto.id)?.stop()
    this.jobs.delete(auto.id)
    if (!auto.enabled || auto.triggerType !== "cron" || !auto.cronExpression) return
    const job = new Cron(auto.cronExpression, {
      catch: (error) => console.error("Automation %s could not start:", auto.id, error),
    }, async () => { await this.trigger(auto) })
    this.jobs.set(auto.id, job)
  }

  nextRun(id: string): string | null {
    return this.jobs.get(id)?.nextRun()?.toISOString() ?? null
  }

  async trigger(auto: Automation, extraContext?: string): Promise<string | null> {
    const active = this.running.get(auto.id) ?? 0
    if (active >= auto.maxConcurrency) return null
    this.running.set(auto.id, active + 1)
    try {
      return await withSpan(
        "moyai.automation.trigger",
        {
          "moyai.automation_id": auto.id,
          "moyai.automation.name": auto.name,
          "moyai.automation.trigger_type": auto.triggerType,
          "moyai.user_id": auto.ownerId,
        },
        async (span) => {
          const bot = auto.botId ? await this.store.getBot(auto.botId) : null
          if (auto.botId && (!bot || !bot.enabled)) {
            throw new Error("The selected bot is unavailable. Edit this automation to choose another bot.")
          }
          const session = await this.orchestrator.createSession({
            userId: auto.ownerId,
            title: `[Auto] ${auto.name}`,
            harnessId: bot?.harnessId ?? auto.harnessId,
            blueprintId: bot?.blueprintId ?? auto.blueprintId,
            ...(bot ? { modelId: bot.modelId } : {}),
            botId: auto.botId,
          })
          span.setAttribute("moyai.session_id", session.id)
          const instructions = bot?.systemPrompt ? `${bot.systemPrompt}\n\n${auto.prompt}` : auto.prompt
          const prompt = extraContext ? `${instructions}\n\nEvent:\n${extraContext}` : instructions
          await this.orchestrator.startTurn({
            sessionId: session.id,
            prompt,
            userId: auto.ownerId,
          })
          // A run may finish starting after the user edits, pauses, or deletes its schedule.
          const current = await this.store.getAutomation(auto.id)
          if (current) {
            await this.store.upsertAutomation({
              ...current,
              lastRunAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            })
          }
          return session.id
        },
      )
    } catch (error) {
      // A signed-out owner cannot run. Continue processing the other owners on this trigger.
      if (error instanceof SignInRequired) return null
      throw error
    } finally {
      this.running.set(auto.id, Math.max(0, (this.running.get(auto.id) ?? 1) - 1))
    }
  }

  stopAll(): void {
    for (const job of this.jobs.values()) job.stop()
    this.jobs.clear()
  }
}

export function registerAutomationRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  scheduler: AutomationScheduler,
): void {
  app.get("/api/automations", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const all = await store.listAutomations()
    const automations = config.authMode === "litellm" ? all.filter((auto) => auto.ownerId === user.id) : all
    return {
      automations,
      schedulerTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      nextRuns: Object.fromEntries(automations.map((auto) => [auto.id, scheduler.nextRun(auto.id)])),
    }
  })

  app.post("/api/automations", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const now = new Date().toISOString()
    const body = (request.body ?? {}) as Record<string, unknown>
    const parsed = AutomationSchema.safeParse({
      id: `auto-${randomUUID()}`,
      name: body.name,
      ownerId: user.id,
      botId: body.botId ?? null,
      triggerType: body.triggerType ?? "cron",
      cronExpression: body.cronExpression ?? null,
      webhookProvider: body.webhookProvider ?? null,
      prompt: body.prompt,
      harnessId: body.harnessId ?? "claude-code",
      blueprintId: body.blueprintId ?? "portable-default",
      maxConcurrency: body.maxConcurrency ?? 1,
      enabled: body.enabled ?? true,
      lastRunAt: null,
      createdAt: now,
      updatedAt: now,
    })
    if (!parsed.success) return reply.status(400).send({ error: "Check the automation name, instructions, and trigger settings." })
    const auto = parsed.data
    const error = validateSchedule(auto)
    if (error) return reply.status(400).send({ error })
    if (auto.enabled && auto.botId && !(await store.getBot(auto.botId))?.enabled) {
      return reply.status(400).send({ error: "Choose an available bot." })
    }
    await store.upsertAutomation(auto)
    if (auto.triggerType === "cron") scheduler.schedule(auto)
    return reply.status(201).send({ automation: auto })
  })

  app.patch("/api/automations/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const current = await store.getAutomation(id)
    if (!current || (config.authMode === "litellm" && current.ownerId !== user.id)) return reply.status(404).send({ error: "Automation not found" })
    const parsed = EditableAutomationSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.status(400).send({ error: "Check the automation name, instructions, and trigger settings." })
    const auto = { ...current, ...parsed.data, updatedAt: new Date().toISOString() }
    const error = validateSchedule(auto)
    if (error) return reply.status(400).send({ error })
    if (auto.enabled && auto.botId && !(await store.getBot(auto.botId))?.enabled) {
      return reply.status(400).send({ error: "Choose an available bot." })
    }
    await store.upsertAutomation(auto)
    scheduler.schedule(auto)
    return { automation: auto }
  })

  app.post("/api/automations/:id/run", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const auto = await store.getAutomation(id)
    if (!auto || (config.authMode === "litellm" && auto.ownerId !== user.id)) return reply.status(404).send({ error: "Automation not found" })
    if (auto.botId && !(await store.getBot(auto.botId))?.enabled) {
      return reply.status(400).send({ error: "The selected bot is unavailable. Edit this automation to choose another bot." })
    }
    const sessionId = await scheduler.trigger(auto)
    return { ok: Boolean(sessionId), sessionId }
  })

  app.delete("/api/automations/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    if (config.authMode === "litellm" && (await store.getAutomation(id))?.ownerId !== user.id) {
      return reply.status(404).send({ error: "Automation not found" })
    }
    const ok = await store.deleteAutomation(id)
    await scheduler.syncAll()
    return reply.status(ok ? 200 : 404).send({ ok })
  })
}
