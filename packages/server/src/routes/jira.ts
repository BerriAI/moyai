import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { JiraAgent } from "../jira/agent.js"
import type { ForgeTokenVerifier } from "../jira/token.js"

const BotChoice = z.object({ botId: z.string().trim().min(1).max(200) }).strict()

/**
 * - `POST /hooks/jira/a2a`: Jira's agent requests, signed by Atlassian.
 * - `POST /hooks/jira/installed`: a Jira admin installed the app.
 * - `GET /api/integrations/jira`, `PUT` and `DELETE /api/integrations/jira/:cloudId`: a Moyai admin finishes the setup.
 */
export function registerJiraRoutes(app: FastifyInstance, config: AppConfig, store: Store, agent: JiraAgent, verifier: Pick<ForgeTokenVerifier, "verify">) {
  app.post("/hooks/jira/a2a", { bodyLimit: 1_048_576 }, async (request, reply) => {
    const caller = await verifier.verify(request.headers.authorization)
    if (!caller) return reply.code(401).send({ error: "Invalid Atlassian token." })
    const token = request.headers["x-forge-oauth-system"]
    return agent.rpc(request.body, caller, typeof token === "string" ? token : undefined)
  })
  app.post("/hooks/jira/installed", async (request, reply) => {
    const caller = await verifier.verify(request.headers.authorization)
    if (!caller) return reply.code(401).send({ error: "Invalid Atlassian token." })
    const token = request.headers["x-forge-oauth-system"]
    await agent.installed(caller, typeof token === "string" ? token : undefined)
    return reply.code(204).send()
  })

  app.register(async routes => {
    routes.addHook("onRequest", async (request, reply) => {
      if (!getRequestUser(request, config)) return reply.code(401).send({ error: "Not authenticated" })
    })
    routes.get("/api/integrations/jira", async request => {
      const canManage = getRequestUser(request, config)!.role === "admin"
      const sites = await agent.sites()
      return {
        available: true, canManage, installUrl: canManage ? config.jira?.installUrl ?? null : null,
        sites: await Promise.all(sites.map(async ({ cloudId, installedAt, botId, siteUrl }) => {
          const bot = botId ? await store.getBot(botId) : null
          return { cloudId, installedAt, siteUrl: siteUrl ?? null, botId: botId ?? null, botName: bot?.name ?? null, botAvailable: !!bot?.enabled }
        })),
      }
    })
    routes.put<{ Params: { cloudId: string } }>("/api/integrations/jira/:cloudId", async (request, reply) => {
      const user = getRequestUser(request, config)!
      if (user.role !== "admin") return reply.code(403).send({ error: "Only admins can connect Jira." })
      const choice = BotChoice.safeParse(request.body)
      const bot = choice.success ? await store.getBot(choice.data.botId) : null
      // Tasks run as the bot's owner, so an admin can only pick their own.
      if (!bot?.enabled || bot.ownerId !== user.id) return reply.code(400).send({ error: "Choose an enabled bot you own." })
      if (!await agent.setBot(request.params.cloudId, bot.id)) return reply.code(404).send({ error: "Jira site not found." })
      return { ok: true }
    })
    routes.delete<{ Params: { cloudId: string } }>("/api/integrations/jira/:cloudId", async (request, reply) => {
      if (getRequestUser(request, config)!.role !== "admin") return reply.code(403).send({ error: "Only admins can disconnect Jira." })
      if (!await agent.setBot(request.params.cloudId, undefined)) return reply.code(404).send({ error: "Jira site not found." })
      return { ok: true }
    })
  })
}
