import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { TeamsChat } from "../teams/index.js"
import { teamsAppPackage } from "../teams/package.js"
import { MicrosoftSetupError, TeamsSetup, type TeamsSetupOptions } from "../teams/setup.js"
import { WorkspaceError } from "../workspace/messages.js"

const admin = "/api/admin/integrations/teams"
const revision = z.string().uuid()
const guid = z.string().trim().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).toLowerCase()
const credentials = z.object({
  revision: revision.nullable(), clientId: guid, tenantId: guid, clientSecret: z.string().trim().min(1).max(4096),
}).strict()
const setupId = z.object({ id: z.string().uuid() })

/**
 * Admin setup for the Microsoft Teams bot, like the Slack app's: `GET|PUT|DELETE /api/admin/integrations/teams`.
 * `/setup` is "Add to Microsoft Teams": Microsoft sign-in, then Moyai creates and saves the bot (teams/setup.ts).
 * `/package` downloads the Teams app for the saved bot.
 * The client secret is write-only. The webhook and account linking are the shared AgentChat routes.
 */
export function registerTeamsRoutes(app: FastifyInstance, config: AppConfig, teams?: TeamsChat,
  setupOptions: Pick<TeamsSetupOptions, "fetch" | "sleep" | "pause"> = {},
) {
  app.register(async routes => {
    // Avoid reflecting credentials through parser or database errors.
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof WorkspaceError) return reply.code(error.statusCode).send({ error: error.message })
      // Names the step and Microsoft's error code only.
      if (error instanceof MicrosoftSetupError) return reply.code(502).send({ error: error.message })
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
    const setup = new TeamsSetup(teams, { ...setupOptions, clientId: config.teamsSetupClientId, publicUrl: config.publicUrl })
    const owner = (request: Parameters<typeof getRequestUser>[0]) => getRequestUser(request, config)!.id
    const limited = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }

    routes.get(admin, async () => setup.status())
    routes.put(admin, { bodyLimit: 8192, ...limited }, async request => {
      const parsed = credentials.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Enter your Microsoft app ID, tenant ID and client secret value.")
      const { revision, ...app } = parsed.data
      await teams.save(revision, app)
      return setup.status()
    })
    routes.delete(admin, async request => {
      const parsed = z.object({ revision }).strict().safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Refresh Teams settings and try again.")
      await teams.save(parsed.data.revision, null)
      return setup.status()
    })

    routes.get(`${admin}/package`, async (_request, reply) => {
      const { clientId } = await teams.status()
      if (!clientId) throw new WorkspaceError("Connect Microsoft Teams first.", 409)
      return reply.header("content-type", "application/zip")
        .header("content-disposition", 'attachment; filename="moyai-teams.zip"')
        .send(Buffer.from(teamsAppPackage(clientId, config.publicUrl)))
    })

    routes.post(`${admin}/setup`, { bodyLimit: 1024, ...limited }, async request => {
      const parsed = z.object({ revision: revision.nullable() }).strict().safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Refresh Teams settings and try again.")
      if ((await teams.status()).revision !== parsed.data.revision) {
        throw new WorkspaceError("Microsoft Teams settings changed. Close setup and refresh the page.", 409)
      }
      return setup.start(owner(request), parsed.data.revision)
    })
    routes.get(`${admin}/setup/:id`, async request => {
      const params = setupId.safeParse(request.params)
      if (!params.success) throw new WorkspaceError("This Microsoft Teams setup has ended. Start again.", 404)
      return setup.view(params.data.id, owner(request))
    })
    routes.put(`${admin}/setup/:id/subscription`, { bodyLimit: 1024 }, async request => {
      const params = setupId.safeParse(request.params)
      const body = z.object({ subscriptionId: z.string().min(1).max(100) }).strict().safeParse(request.body)
      if (!params.success || !body.success) throw new WorkspaceError("Choose one of your Azure subscriptions.")
      return setup.chooseSubscription(params.data.id, owner(request), body.data.subscriptionId)
    })
    routes.delete(`${admin}/setup/:id`, async (request, reply) => {
      const params = setupId.safeParse(request.params)
      if (params.success) await setup.cancel(params.data.id, owner(request))
      return reply.code(204).send()
    })
  })
}
