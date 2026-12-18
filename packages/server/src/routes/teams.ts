import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { validTeamsInput } from "../runtime/delegation-access.js"
import { getRequestUser } from "../auth/auth.js"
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
  app.post<{ Params: { runId: string } }>("/api/internal/teams-inputs/:runId/attachments", async (request, reply) => {
    const { runId } = request.params
    if (!teams || !validTeamsInput(config, runId, request.headers.authorization)) return reply.code(401).send()
    const input = z.object({ messageId: z.string(), fileId: z.string() }).safeParse(request.body)
    if (!input.success) return reply.code(400).send()
    const { fileId, messageId } = input.data
    const file = await teams.attachment(runId, messageId, fileId, AbortSignal.timeout(20_000)).catch(() => undefined)
    if (!file) return reply.code(403).send()
    if (file.extension) reply.header("x-moyai-extension", file.extension)
    return reply.header("cache-control", "private, no-store").type(file.type).send(file.bytes)
  })
  app.register(async routes => {
    workspaceAuth(routes, config, "Teams")
    routes.get("/api/integrations/teams/threads", async request => ({
      sessions: teams ? await teams.sessionIds(getRequestUser(request, config)!) : [],
    }))
    if (!teams) {
      routes.get("/api/integrations/teams", async () => ({ available: false, bot: null, workspace: null, linked: false }))
      routes.get(admin, async () => { throw new WorkspaceError("Configure PostgreSQL to save workspace integrations.", 503) })
      return
    }
    workspaceAccount(routes, config, teams)
    routes.get<{ Params: { id: string } }>("/api/integrations/teams/threads/:id", async (request, reply) => {
      reply.header("cache-control", "private, no-store")
      return teams.sessionThread(getRequestUser(request, config)!, request.params.id)
    })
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
