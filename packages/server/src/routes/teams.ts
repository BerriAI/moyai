import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import { SignInRequired } from "../gateway/login.js"
import type { AppConfig } from "../config.js"
import type { TeamsChat } from "../teams/chat.js"
import { invalidProfileLink, WorkspaceError } from "../workspace/messages.js"

export const teamsMessagesPath = "/hooks/teams/messages"

// Codes are `<Entra object ID>.<32 hex>`, issued by the bot in a Teams DM.
const link = z.object({
  code: z.string().trim().toLowerCase().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[0-9a-f]{32}$/),
  allowTools: z.boolean(),
}).strict()
const signIn = z.object({ token: z.string().max(1024).regex(/^[\w-]+$/) }).strict()

export function registerTeamsRoutes(app: FastifyInstance, config: AppConfig, teams?: TeamsChat) {
  // The Bot Connector authenticates with its own JWT, so this route skips user auth.
  app.register(async hooks => {
    hooks.post(teamsMessagesPath, { bodyLimit: 262_144 }, async (request, reply) => {
      if (!teams) return reply.code(404).send({ error: "Microsoft Teams is not configured." })
      const body = request.body
      if (!body || typeof body !== "object") return reply.code(400).send({ error: "Expected a Bot Framework activity." })
      const response = await teams.receive({ headers: request.headers, body: JSON.stringify(body) })
      return reply.code(response.status).send(response.body ?? {})
    })
  })

  app.register(async routes => {
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof WorkspaceError || error instanceof SignInRequired) return reply.code(error.statusCode).send({ error: error.message })
      return reply.code(500).send({ error: "Microsoft Teams settings are unavailable." })
    })
    routes.addHook("onRequest", async (request, reply) => {
      if (!getRequestUser(request, config)) return reply.code(401).send({ error: "Not authenticated" })
    })
    routes.get("/api/integrations/teams", async request => {
      if (!teams) return { available: false, linked: false }
      const user = getRequestUser(request, config)!
      return { available: true, linked: await teams.messages.isLinked(teams.installation, user.id) }
    })
    routes.post("/api/integrations/teams/link", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      if (!teams) throw new WorkspaceError("Microsoft Teams is not configured.", 404)
      const parsed = link.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Paste the private code from your Teams chat with Moyai.")
      const { allowOrganization } = await teams.messages.link(teams.installation, parsed.data.code, getRequestUser(request, config)!, parsed.data.allowTools)
      return { ok: true, allowOrganization }
    })
    // Confirms a "sign in to Moyai" prompt the bot sent after the linked account's sign-in lapsed.
    routes.post("/api/integrations/teams/sign-in", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      if (!teams) throw invalidProfileLink()
      const parsed = signIn.safeParse(request.body)
      if (!parsed.success) throw invalidProfileLink()
      await teams.messages.confirmSignIn(teams.installation, parsed.data.token, getRequestUser(request, config)!)
      return { ok: true, resuming: false }
    })
  })
}
