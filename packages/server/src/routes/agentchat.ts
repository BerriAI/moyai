import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { AgentChatRegistry } from "../agentchat/registry.js"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import { SignInRequired } from "../gateway/login.js"
import { invalidProfileLink, WorkspaceError } from "../workspace/messages.js"

// Codes are `<sender ID>.<32 hex>`, issued by the bot in a direct message.
const link = z.object({
  code: z.string().trim().max(256).regex(/^[^\s.]+\.[0-9a-f]{32}$/i),
  allowTools: z.boolean(),
  /** Channel and group requests. Defaults to `allowTools`, matching Slack's single checkbox. */
  allowChannelTools: z.boolean().optional(),
}).strict()
const isJsonObject = (body: string) => {
  try {
    const value: unknown = JSON.parse(body)
    return !!value && typeof value === "object" && !Array.isArray(value)
  } catch {
    return false
  }
}
const signIn = z.object({ token: z.string().max(1024).regex(/^[\w-]+$/) }).strict()

/**
 * Shared routes for every webhook surface (one that implements `verifyRequest`
 * and `parseRequest`). Slack keeps its own routes for OAuth and interactions.
 *
 * - `POST /hooks/<id>/messages`: the platform webhook, authenticated by the surface.
 * - `GET  /api/integrations/<id>`: whether the signed-in user is linked.
 * - `GET  /api/integrations/<id>/sessions/<session>`: whether the owner's web messages are shared there now.
 * - `POST /api/integrations/<id>/link`: confirms the private code the bot sent in a DM.
 * - `POST /api/integrations/<id>/sign-in`: confirms a "sign in to Moyai again" prompt.
 */
export function registerAgentChatRoutes(app: FastifyInstance, config: AppConfig, surfaces: AgentChatRegistry) {
  for (const surface of surfaces.list()) {
    if (!surface.receivesWebhooks) continue
    const { id, displayName } = surface
    // Read per request: an admin can connect or disconnect the bot while the server runs.
    const installation = async () => {
      const current = await surface.currentInstallation()
      if (!current) throw new WorkspaceError(`Ask an admin to connect ${displayName} first.`, 409)
      return current
    }

    // The platform authenticates with its own credentials, so the webhook skips user auth.
    app.register(async hooks => {
      // Keep the received bytes: a surface may verify a signature over the raw body.
      hooks.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => done(null, body))
      hooks.post(`/hooks/${id}/messages`, { bodyLimit: 262_144 }, async (request, reply) => {
        const body = request.body
        if (typeof body !== "string" || !isJsonObject(body)) return reply.code(400).send({ error: "Expected a JSON body." })
        const response = await surface.receive({ headers: request.headers, body })
        return reply.code(response.status).send(response.body ?? {})
      })
    })

    app.register(async routes => {
      routes.setErrorHandler((error, _request, reply) => {
        if (error instanceof WorkspaceError || error instanceof SignInRequired) return reply.code(error.statusCode).send({ error: error.message })
        return reply.code(500).send({ error: `${displayName} settings are unavailable.` })
      })
      routes.addHook("onRequest", async (request, reply) => {
        if (!getRequestUser(request, config)) return reply.code(401).send({ error: "Not authenticated" })
      })
      routes.get(`/api/integrations/${id}`, async request => {
        const user = getRequestUser(request, config)!
        const current = await surface.currentInstallation()
        if (!current) return { available: false, linked: false }
        const [linked, openUrl] = await Promise.all([surface.messages.isLinked(current, user.id), surface.openUrl?.()])
        return { available: true, linked, openUrl }
      })
      routes.get(`/api/integrations/${id}/sessions/:session`, async request => {
        const user = getRequestUser(request, config)!
        const { session } = request.params as { session: string }
        // Conversation bindings are looked up by owner, so another person's session is never shared.
        return { shared: await surfaces.sharesWebMessages(surface, { id: session, userId: user.id, teamId: user.teamId }) }
      })
      routes.post(`/api/integrations/${id}/link`, { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
        const parsed = link.safeParse(request.body)
        if (!parsed.success) throw new WorkspaceError(`Paste the private code from your ${displayName} chat with Moyai.`)
        const { allowOrganization } = await surface.messages.link(
          await installation(), parsed.data.code, getRequestUser(request, config)!, parsed.data.allowTools,
          parsed.data.allowChannelTools ?? parsed.data.allowTools)
        return { ok: true, allowOrganization }
      })
      routes.post(`/api/integrations/${id}/sign-in`, { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
        const parsed = signIn.safeParse(request.body)
        if (!parsed.success) throw invalidProfileLink(displayName)
        await surface.messages.confirmSignIn(await installation(), parsed.data.token, getRequestUser(request, config)!)
        return { ok: true, resuming: false }
      })
    })
  }
}
