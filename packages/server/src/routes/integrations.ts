import { randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import { ConnectionSchema, IntegrationProviderSchema } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { AutomationScheduler } from "./automations.js"
import { getRequestUser } from "../auth/auth.js"

export function registerIntegrationRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  scheduler: AutomationScheduler,
): void {
  app.get("/api/connections", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return { connections: await store.listConnections(user.id) }
  })

  app.post("/api/connections", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const now = new Date().toISOString()
    const body = (request.body ?? {}) as Record<string, unknown>
    const conn = ConnectionSchema.parse({
      id: body.id ?? `conn-${randomUUID()}`,
      provider: body.provider,
      scope: body.scope ?? "user",
      ownerId: user.id,
      displayName: body.displayName ?? String(body.provider),
      status: "connected",
      metadata: body.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    })
    await store.upsertConnection(conn)
    return reply.status(201).send({ connection: conn })
  })

  app.delete("/api/connections/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const ok = await store.deleteConnection(id)
    return reply.status(ok ? 200 : 404).send({ ok })
  })

  /**
   * Deduplicated webhook receiver for Slack, GitHub, Linear, Notion, Google, Pylon, Granola.
   */
  app.post("/hooks/:provider", async (request, reply) => {
    const { provider } = request.params as { provider: string }
    const parsedProvider = IntegrationProviderSchema.safeParse(provider)
    if (!parsedProvider.success) {
      return reply.status(400).send({ error: `Unsupported provider '${provider}'` })
    }

    const deliveryId = String(
      request.headers["x-github-delivery"] ??
        request.headers["x-slack-request-id"] ??
        request.headers["x-webhook-id"] ??
        randomUUID(),
    )

    const isNew = await store.recordWebhookDelivery(deliveryId, parsedProvider.data)
    if (!isNew) {
      return reply.status(200).send({ ok: true, deduplicated: true, deliveryId })
    }

    const automations = await store.listAutomations()
    const triggered: string[] = []
    for (const auto of automations) {
      if (
        auto.enabled &&
        auto.triggerType === "webhook" &&
        auto.webhookProvider === parsedProvider.data
      ) {
        const sessionId = await scheduler.trigger(auto, JSON.stringify(request.body ?? {}))
        if (sessionId) triggered.push(sessionId)
      }
    }
    return { ok: true, deduplicated: false, deliveryId, triggeredSessions: triggered }
  })
}
