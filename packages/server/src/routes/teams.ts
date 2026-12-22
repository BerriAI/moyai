import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { TeamsChat } from "../teams/index.js"
import { WorkspaceError } from "../workspace/messages.js"

const admin = "/api/admin/integrations/teams"
const revision = z.string().uuid()
const guid = z.string().trim().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).toLowerCase()
const credentials = z.object({
  revision: revision.nullable(), clientId: guid, tenantId: guid, clientSecret: z.string().trim().min(1).max(4096),
}).strict()

/**
 * Admin setup for the Microsoft Teams bot, like the Slack app's: `GET|PUT|DELETE /api/admin/integrations/teams`.
 * The client secret is write-only. The webhook and account linking are the shared AgentChat routes.
 */
export function registerTeamsRoutes(app: FastifyInstance, config: AppConfig, teams?: TeamsChat) {
  app.register(async routes => {
    // Avoid reflecting credentials through parser or database errors.
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof WorkspaceError) return reply.code(error.statusCode).send({ error: error.message })
      const status = (error as { statusCode?: number }).statusCode ?? 500
      return reply.code(status).send({ error: status === 400 ? "Check your Teams settings and try again." : "Teams settings are unavailable." })
    })
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can manage the Microsoft Teams bot." })
    })
    if (!teams) {
      routes.get(admin, async () => { throw new WorkspaceError("Configure PostgreSQL to save workspace integrations.", 503) })
      return
    }
    routes.get(admin, async () => teams.status())
    routes.put(admin, { bodyLimit: 8192, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      const parsed = credentials.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Enter your Microsoft app ID, tenant ID and client secret value.")
      const { revision, ...app } = parsed.data
      return teams.save(revision, app)
    })
    routes.delete(admin, async request => {
      const parsed = z.object({ revision }).strict().safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Refresh Teams settings and try again.")
      return teams.save(parsed.data.revision, null)
    })
  })
}
