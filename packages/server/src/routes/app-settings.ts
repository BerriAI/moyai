import type { FastifyInstance } from "fastify"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import type { GatewayAppOptions } from "../gateway/app-options.js"
import type { HindsightSettings } from "../runtime/hindsight-settings.js"
import type { GatewayOptionsInput, HindsightEntryInput } from "@moyai/shared"

export function registerAppSettingsRoutes(
  app: FastifyInstance,
  config: AppConfig,
  gatewayOptions: GatewayAppOptions,
  hindsightSettings: HindsightSettings,
): void {
  const gatewayPath = "/api/admin/settings/gateway-options"
  const hindsightPath = "/api/admin/settings/hindsight"

  app.get(gatewayPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage gateway options." })
    return gatewayOptions.view()
  })

  app.put(gatewayPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage gateway options." })
    return gatewayOptions.save((request.body ?? {}) as GatewayOptionsInput)
  })

  app.delete(gatewayPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage gateway options." })
    return gatewayOptions.reset()
  })

  app.get(hindsightPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage Hindsight memory." })
    return hindsightSettings.view()
  })

  app.put(hindsightPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage Hindsight memory." })
    return hindsightSettings.upsert((request.body ?? {}) as HindsightEntryInput)
  })

  app.delete<{ Params: { userId: string; botId: string } }>(
    `${hindsightPath}/:userId/:botId`,
    async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage Hindsight memory." })
      return hindsightSettings.remove(request.params.userId, request.params.botId)
    },
  )
}
