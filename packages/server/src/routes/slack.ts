import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SignInRequired } from "../gateway/login.js"
import { SlackPersonaStore } from "../slack/personas.js"
import type { SlackWorkspace } from "../slack/workspace.js"
import { WorkspaceError } from "../workspace/messages.js"

const revision = z.string().uuid()
const credentials = z.object({
  revision: revision.nullable(),
  botToken: z.string().trim().max(4096).regex(/^xoxb-\S+$/),
  appToken: z.string().trim().max(4096).regex(/^xapp-\S+$/),
}).strict()
const link = z.object({ code: z.string().trim().regex(/^[A-Z0-9]{2,32}\.[a-f0-9]{32}$/), allowTools: z.boolean() }).strict()
const personaInput = z.object({
  name: z.string().trim().min(1).max(40),
  sessionId: z.string().trim().min(1),
  channels: z.array(z.string()).optional(),
  threads: z.array(z.string()).optional(),
  dms: z.boolean().optional(),
}).strict()

export function registerSlackRoutes(app: FastifyInstance, config: AppConfig, slack?: SlackWorkspace, store?: Store) {
  const personas = store ? new SlackPersonaStore(store) : undefined
  app.register(async routes => {
    // Avoid reflecting credentials through parser, SDK or database errors.
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof WorkspaceError || error instanceof SignInRequired) return reply.code(error.statusCode).send({ error: error.message })
      const status = (error as { statusCode?: number }).statusCode ?? 500
      return reply.code(status).send({ error: status === 400 ? "Check your Slack settings and try again." : "Slack settings are unavailable." })
    })
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (request.routeOptions.url?.startsWith("/api/admin/") && user.role !== "admin") {
        return reply.code(403).send({ error: "Only admins can manage the Slack workspace." })
      }
    })
    if (personas) {
      routes.get("/api/slack/personas", async () => ({ personas: await personas.list() }))
      routes.post("/api/slack/personas", async (request, reply) => {
        const user = getRequestUser(request, config)!
        const parsed = personaInput.safeParse(request.body)
        if (!parsed.success) throw new WorkspaceError("Provide persona name and sessionId.")
        const session = await store!.getSession(parsed.data.sessionId)
        if (!session || session.userId !== user.id) return reply.code(404).send({ error: "Session not found." })
        try {
          const persona = await personas.upsert({ ...parsed.data, userId: user.id })
          return reply.code(201).send({ persona })
        } catch (err) {
          throw new WorkspaceError(err instanceof Error ? err.message : "Could not save persona.", 409)
        }
      })
      routes.delete("/api/slack/personas/:sessionId", async (request, reply) => {
        const user = getRequestUser(request, config)!
        const { sessionId } = request.params as { sessionId: string }
        const ok = await personas.remove(sessionId, user.id)
        return reply.code(ok ? 200 : 404).send({ ok })
      })
    }
    if (!slack) {
      routes.get("/api/integrations/slack", async () => ({ bot: null, workspace: null }))
      routes.get("/api/admin/integrations/slack", async () => {
        throw new WorkspaceError("Configure PostgreSQL to save workspace integrations.", 503)
      })
      return
    }
    routes.get("/api/admin/integrations/slack", async () => {
      return slack.status()
    })
    routes.put("/api/admin/integrations/slack", { bodyLimit: 12_288, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      const parsed = credentials.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Enter the bot (xoxb-) and app-level (xapp-) tokens from the same Slack app.")
      const { revision, botToken, appToken } = parsed.data
      return slack.change(revision, { botToken, appToken })
    })
    routes.delete("/api/admin/integrations/slack", async request => {
      const parsed = z.object({ revision }).strict().safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Refresh Slack settings and try again.")
      return slack.change(parsed.data.revision, null)
    })
    routes.get("/api/integrations/slack", async () => {
      const settings = await slack.current()
      return { bot: settings?.bot ?? null, workspace: settings?.workspace ?? null }
    })
    routes.post("/api/integrations/slack/link", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      const settings = await slack.current()
      if (!settings) throw new WorkspaceError("Connect a Slack workspace first.")
      const parsed = link.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Paste the private code from your Slack DM.")
      await slack.messages.link(settings.installation, parsed.data.code, getRequestUser(request, config)!, parsed.data.allowTools)
      return { ok: true }
    })
  })
}
