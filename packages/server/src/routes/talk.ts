import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { talkSession } from "../runtime/talk.js"

const Offer = z.object({ sdp: z.string().min(1).max(20000) }).strict()

/**
 * Talk: the browser sends a WebRTC offer and gets the realtime model's answer.
 * Audio then flows between the browser and the model. Work still goes through
 * the session's own message route, so nothing here can start or steer a turn.
 */
export function registerTalkRoutes(app: FastifyInstance, config: AppConfig, store: Pick<Store, "getSession">, gateway: Pick<LiteLLMGateway, "realtimeCall">) {
  app.post("/api/sessions/:id/talk", { bodyLimit: 32768, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    const model = config.talkModel
    if (!model) return reply.code(404).send({ error: "Talk is not set up on this deployment." })
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    // A bot speaks for itself and a teammate's session belongs to its owner.
    if (!session || session.userId !== user.id || session.botId) return reply.code(404).send({ error: "Session not found" })
    const { sdp } = Offer.parse(request.body)
    reply.header("cache-control", "private, no-store")
    return { sdp: await gateway.realtimeCall(user.id, sdp, talkSession(model, session.title)) }
  })
}
