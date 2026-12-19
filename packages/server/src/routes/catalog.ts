import { z } from "zod"
import { manageGateway } from "../gateway/management.js"
import { GATEWAY_REQUEST_BYTES, SkillDraftSchema, SkillName } from "@moyai/shared"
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

  // Browser and agent actions use the same schemas, role checks and gateway routes.
  app.post("/api/management", { bodyLimit: GATEWAY_REQUEST_BYTES }, async (request, reply) => {
    const user = getRequestUser(request, config)
    const login = gateway.login
    if (config.authMode !== "accounts" || !user?.subject || !login?.connectorRequest) {
      return reply.code(403).send({ error: "Connect a personal gateway account to manage resources." })
    }
    const { revision } = await login.account(user.id)
    return manageGateway(request.body,
      (path, init) => login.connectorRequest!(user.id, path, init, revision),
      reply, () => login.hasActiveGrant(user.id, revision), {
        enabled: true, team: Boolean(user.teamId),
        tools: async id => await gateway.connectedMcpScope(user.id, revision, id)
          ? gateway.listMcpTools(user.id, id, revision) : [],
      })
  })

  app.get("/api/skills", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { query, offset } = z.object({
      query: z.string().default(""), offset: z.coerce.number().int().nonnegative().default(0),
    }).parse(request.query)
    return gateway.skills.list(user.id, query, offset)
  })

  app.post("/api/skills", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return gateway.skills.publish(user.id, SkillDraftSchema.parse(request.body))
  })

  app.get("/api/skills/:name", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { name } = z.object({ name: SkillName }).parse(request.params)
    return gateway.skills.inspect(user.id, name)
  })

  app.get("/api/runtime/status", async () => ({
    pool: await sandboxes.status(),
  }))
}
