import { z } from "zod"
import { SkillName, SkillPublishInputSchema } from "@moyai/shared"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { FastifyInstance } from "fastify"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { SandboxProvider } from "../runtime/opensandbox.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { Store } from "../db/store.js"
import { resolveSessionDefaults } from "../session-defaults.js"
import { readDisabledHarnesses } from "../harness-policy.js"

export function registerCatalogRoutes(
  app: FastifyInstance,
  orchestrator: SessionOrchestrator,
  sandboxes: SandboxProvider,
  gateway: LiteLLMGateway,
  config: AppConfig,
  store: Store,
): void {
  app.get("/api/harnesses", async () => {
    const disabled = await readDisabledHarnesses(store)
    return {
      harnesses: await orchestrator.listEnabledHarnesses(disabled),
      defaults: await resolveSessionDefaults(store, config, disabled),
      queuesFollowUps: orchestrator.queuesFollowUps,
    }
  })

  app.get("/api/blueprints", async () => ({
    blueprints: orchestrator.listBlueprints(),
  }))

  app.get("/api/models", async (request) => ({
    models: await gateway.listModels(getRequestUser(request, config)?.id),
  }))

  app.get("/api/skills", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { query, offset } = z.object({
      query: z.string().default(""), offset: z.coerce.number().int().nonnegative().default(0),
    }).parse(request.query)
    return gateway.skills.list(user.id, query, offset)
  })

  app.get("/api/skills/:name", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { name } = z.object({ name: SkillName }).parse(request.params)
    return gateway.skills.inspect(user.id, name)
  })

  app.post("/api/skills", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const input = SkillPublishInputSchema.parse(request.body)
    const result = await gateway.skills.publish(user.id, input)
    return reply.status(result.status === "pending_review" ? 202 : 201).send(result)
  })

  app.get("/api/runtime/status", async () => ({
    pool: await sandboxes.status(),
  }))
}
