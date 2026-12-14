import { randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import { Cron } from "croner"
import { AutomationSchema, type Automation } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { getRequestUser } from "../auth/auth.js"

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
    if (!auto.enabled || !auto.cronExpression) return
    const job = new Cron(auto.cronExpression, () => {
      void this.trigger(auto)
    })
    this.jobs.set(auto.id, job)
  }

  async trigger(auto: Automation, extraContext?: string): Promise<string | null> {
    const active = this.running.get(auto.id) ?? 0
    if (active >= auto.maxConcurrency) return null
    this.running.set(auto.id, active + 1)
    try {
      const session = await this.orchestrator.createSession({
        userId: auto.ownerId,
        title: `[Auto] ${auto.name}`,
        harnessId: auto.harnessId,
        blueprintId: auto.blueprintId,
        botId: auto.botId,
      })
      const prompt = extraContext ? `${auto.prompt}\n\nEvent:\n${extraContext}` : auto.prompt
      await this.orchestrator.startTurn({
        sessionId: session.id,
        prompt,
        userId: auto.ownerId,
      })
      await this.store.upsertAutomation({
        ...auto,
        lastRunAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      return session.id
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
    return { automations: await store.listAutomations() }
  })

  app.post("/api/automations", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const now = new Date().toISOString()
    const body = (request.body ?? {}) as Record<string, unknown>
    const auto = AutomationSchema.parse({
      id: body.id ?? `auto-${randomUUID()}`,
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
    await store.upsertAutomation(auto)
    if (auto.triggerType === "cron") scheduler.schedule(auto)
    return reply.status(201).send({ automation: auto })
  })

  app.post("/api/automations/:id/run", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const auto = await store.getAutomation(id)
    if (!auto) return reply.status(404).send({ error: "Automation not found" })
    const sessionId = await scheduler.trigger(auto)
    return { ok: Boolean(sessionId), sessionId }
  })

  app.delete("/api/automations/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const ok = await store.deleteAutomation(id)
    await scheduler.syncAll()
    return reply.status(ok ? 200 : 404).send({ ok })
  })
}
