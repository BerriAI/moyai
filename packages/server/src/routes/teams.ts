import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { TeamsWorkspace } from "../teams/workspace.js"
import { WorkspaceError } from "../workspace/messages.js"
import { workspaceAccount, workspaceAuth } from "./workspace.js"

const admin = "/api/admin/integrations/teams"
const revision = z.string().uuid()
const guid = z.string().trim().uuid().toLowerCase()
const credentials = z.object({
  revision: revision.nullable(), clientId: guid, tenantId: guid, clientSecret: z.string().trim().min(1).max(4096),
}).strict()

export function registerTeamsRoutes(app: FastifyInstance, config: AppConfig, teams?: TeamsWorkspace) {
  app.post("/hooks/teams/messages", { bodyLimit: 262_144 }, async (request, reply) => {
    if (!teams || !request.headers.authorization) return reply.code(401).send()
    const result = await teams.webhook(request.headers.authorization, request.body)
    return reply.code(result.status).send(result.body)
  })
  app.register(async routes => {
    workspaceAuth(routes, config, "Teams")
    if (!teams) {
      routes.get("/api/integrations/teams", async () => ({ available: false, bot: null, workspace: null, linked: false }))
      routes.get(admin, async () => { throw new WorkspaceError("Configure PostgreSQL to save workspace integrations.", 503) })
      return
    }
    workspaceAccount(routes, config, teams)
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
