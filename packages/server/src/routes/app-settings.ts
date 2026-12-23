import type { FastifyInstance } from "fastify"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import { can } from "../auth/roles.js"
import type { GatewayAppOptions } from "../gateway/app-options.js"
import type { PostHogFeedback } from "../posthog-feedback.js"
import type { GatewayOptionsInput } from "@moyai/shared"

export function registerPostHogSettingsRoutes(app: FastifyInstance, config: AppConfig, postHog: PostHogFeedback): void {
  const path = "/api/admin/settings/posthog"
  void app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage PostHog feedback." })
    })
    routes.get(path, async () => postHog.view())
    routes.put(path, async request => postHog.save(request.body))
  })
}

export function registerAppSettingsRoutes(
  app: FastifyInstance,
  config: AppConfig,
  gatewayOptions: GatewayAppOptions,
): void {
  const gatewayPath = "/api/admin/settings/gateway-options"

  app.get(gatewayPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (!can(user, "gateway.manage")) return reply.code(403).send({ error: "Your role does not include managing gateway options." })
    return gatewayOptions.view()
  })

  app.put(gatewayPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (!can(user, "gateway.manage")) return reply.code(403).send({ error: "Your role does not include managing gateway options." })
    return gatewayOptions.save((request.body ?? {}) as GatewayOptionsInput)
  })

  app.delete(gatewayPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (!can(user, "gateway.manage")) return reply.code(403).send({ error: "Your role does not include managing gateway options." })
    return gatewayOptions.reset()
  })
}
