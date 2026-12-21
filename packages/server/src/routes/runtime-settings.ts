import type { FastifyInstance } from "fastify"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import { RuntimeSettingsInputSchema, type RuntimeSettings } from "../runtime/runtime-settings.js"

export function registerRuntimeSettingsRoutes(
  app: FastifyInstance,
  config: AppConfig,
  runtimeSettings: RuntimeSettings,
): void {
  const path = "/api/admin/settings/runtime"

  app.get(path, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage runtime settings." })
    return runtimeSettings.view()
  })

  app.put(path, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage runtime settings." })
    return runtimeSettings.save(RuntimeSettingsInputSchema.parse(request.body))
  })

  app.delete(path, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage runtime settings." })
    return runtimeSettings.reset()
  })
}
