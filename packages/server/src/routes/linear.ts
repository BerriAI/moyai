import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { LinearAgent } from "../linear/agent.js"
import { parseLinearAgentEvent, verifyLinearWebhook } from "../linear/webhook.js"
import { captureWebhookBodies } from "./integrations.js"

const BotChoice = z.object({ botId: z.string().trim().min(1).max(200) }).strict()

/**
 * The Linear agent app:
 *
 * - `POST /hooks/linear`: Linear's agent session webhooks, signed with the app's webhook secret.
 * - `GET  /api/integrations/linear`: installed workspaces (anyone signed in can see that Linear is available).
 * - `POST /api/integrations/linear/install`: admins get the Linear consent URL for a chosen bot.
 * - `GET  /api/integrations/linear/callback`: finishes the install.
 * - `PATCH`/`DELETE /api/integrations/linear/:organizationId`: change the bot or uninstall.
 */
export function registerLinearRoutes(app: FastifyInstance, config: AppConfig, store: Store, agent: LinearAgent) {
  app.register(async hooks => {
    const rawBodies = captureWebhookBodies(hooks)
    hooks.post("/hooks/linear", { bodyLimit: 1_048_576 }, async (request, reply) => {
      const raw = rawBodies.get(request)
      if (!raw || !verifyLinearWebhook(raw, request.headers["linear-signature"], agent.webhookSecret)) {
        return reply.code(401).send({ error: "Invalid Linear signature." })
      }
      const event = parseLinearAgentEvent(request.body)
      // Linear wants an answer within 5 seconds; the agent acknowledges in Linear itself.
      if (event) void agent.handle(event)
      return reply.code(200).send({ ok: true })
    })
  })

  // Only bots the admin owns: tasks run as the bot's owner.
  const ownBot = async (userId: string, botId: string) => {
    const bot = await store.getBot(botId)
    return bot?.enabled && bot.ownerId === userId ? bot : null
  }

  app.register(async routes => {
    routes.addHook("onRequest", async (request, reply) => {
      if (!getRequestUser(request, config)) return reply.code(401).send({ error: "Not authenticated" })
    })

    routes.get("/api/integrations/linear", async request => {
      const user = getRequestUser(request, config)!
      const installations = await agent.listInstallations()
      const bots = new Map(await Promise.all(installations.map(async item => [item.botId, await store.getBot(item.botId)] as const)))
      return {
        available: true,
        canManage: user.role === "admin",
        webhookUrl: agent.webhookUrl,
        redirectUrl: agent.redirectUri,
        installations: installations.map(item => ({
          organizationId: item.organizationId,
          organizationName: item.organizationName,
          botId: item.botId,
          botName: bots.get(item.botId)?.name ?? null,
          botAvailable: !!bots.get(item.botId)?.enabled,
          installedAt: item.installedAt,
        })),
      }
    })

    routes.post("/api/integrations/linear/install", async (request, reply) => {
      const user = getRequestUser(request, config)!
      if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can install Moyai in Linear." })
      const parsed = BotChoice.safeParse(request.body)
      if (!parsed.success) return reply.code(400).send({ error: "Choose a bot." })
      if (!await ownBot(user.id, parsed.data.botId)) return reply.code(400).send({ error: "Choose an enabled bot you own." })
      return { url: agent.api.authorizeUrl(agent.redirectUri, agent.installState(user.id, parsed.data.botId)) }
    })

    routes.get<{ Querystring: { code?: string; state?: string; error?: string } }>("/api/integrations/linear/callback", async (request, reply) => {
      const user = getRequestUser(request, config)!
      const done = (result: string) => reply.redirect(`/integrations?linear=${result}`)
      if (request.query.error) return done("cancelled")
      const state = request.query.state && agent.readInstallState(request.query.state)
      if (!state || !request.query.code || state.userId !== user.id || user.role !== "admin") return done("invalid")
      if (!await ownBot(user.id, state.botId)) return done("invalid")
      try {
        await agent.completeInstall(request.query.code, user.id, state.botId)
        return done("connected")
      } catch (error) {
        request.log.warn({ err: error }, "Linear install failed")
        return done("failed")
      }
    })

    routes.patch<{ Params: { organizationId: string } }>("/api/integrations/linear/:organizationId", async (request, reply) => {
      const user = getRequestUser(request, config)!
      if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can change the Linear bot." })
      const parsed = BotChoice.safeParse(request.body)
      if (!parsed.success) return reply.code(400).send({ error: "Choose a bot." })
      if (!await ownBot(user.id, parsed.data.botId)) return reply.code(400).send({ error: "Choose an enabled bot you own." })
      if (!await agent.setBot(request.params.organizationId, parsed.data.botId)) return reply.code(404).send({ error: "Linear workspace not found." })
      return { ok: true }
    })

    routes.delete<{ Params: { organizationId: string } }>("/api/integrations/linear/:organizationId", async (request, reply) => {
      const user = getRequestUser(request, config)!
      if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can remove Moyai from Linear." })
      if (!await agent.uninstall(request.params.organizationId)) return reply.code(404).send({ error: "Linear workspace not found." })
      return { ok: true }
    })
  })
}
