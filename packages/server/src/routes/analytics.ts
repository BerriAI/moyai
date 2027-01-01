import type { FastifyInstance } from "fastify"
import { UsageAnalyticsQuerySchema } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { actingUser, getRequestUser } from "../auth/auth.js"
import type { UsageAnalyticsService } from "../analytics/usage.js"

export function registerAnalyticsRoutes(
  app: FastifyInstance,
  config: AppConfig,
  analytics: UsageAnalyticsService,
): void {
  app.get("/api/analytics/usage", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    const query = UsageAnalyticsQuerySchema.parse(request.query ?? {})
    return analytics.getUsage(user, query, Boolean(actingUser(request)))
  })
}
