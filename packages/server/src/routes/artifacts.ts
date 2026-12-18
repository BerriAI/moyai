import type { FastifyInstance } from "fastify"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import { isDirectProvider } from "../gateway/identity.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"

export const GATEWAY_ARTIFACT_ID = /^[0-9a-f](?:[0-9a-f-]{6,62})[0-9a-f]$/

/**
 * Resolve a gateway artifact id to the page's gateway address. The Moyai UI
 * embeds that page directly, so the gateway keeps hosting the content and
 * decides whether the signed-in viewer may see it.
 */
export function registerArtifactRoutes(app: FastifyInstance, config: AppConfig, gateway: LiteLLMGateway) {
  app.get<{ Params: { id: string } }>("/api/artifacts/:id", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    const id = request.params.id.toLowerCase()
    if (!GATEWAY_ARTIFACT_ID.test(id)) return reply.code(404).send({ error: "Unknown artifact." })
    const root = await gateway.gatewayUiRoot()
    if (!root || isDirectProvider(root)) return reply.code(404).send({ error: "Gateway artifacts are unavailable." })
    return { url: `${root.replace(/\/+$/, "")}/ui/artifact?id=${encodeURIComponent(id)}` }
  })
}
