import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { FeedbackStatusSchema } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import { can } from "../auth/roles.js"
import type { Store } from "../db/store.js"
import { harborBundle } from "../session-feedback.js"

const StatusChange = z.object({ status: FeedbackStatusSchema }).strict()

/** Admin review of /feedback reports, plus their Harbor eval export. */
export function registerFeedbackRoutes(app: FastifyInstance, config: AppConfig, store: Store): void {
  app.register(async routes => {
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (!can(user, "feedback.review")) return reply.code(403).send({ error: "Your role does not include reviewing feedback." })
    })

    routes.get("/api/admin/feedback", async () => ({ feedback: await store.listSessionFeedback() }))

    routes.patch<{ Params: { id: string } }>("/api/admin/feedback/:id", async (request, reply) => {
      const updated = await store.updateSessionFeedback(request.params.id, StatusChange.parse(request.body))
      if (!updated) return reply.code(404).send({ error: "Feedback not found" })
      return { feedback: updated }
    })

    // A Harbor-ready bundle as a path → contents map: trajectory.json plus a
    // runnable task directory (`harbor run --path <written-dir>/task`).
    routes.get<{ Params: { id: string } }>("/api/admin/feedback/:id/bundle", async (request, reply) => {
      const feedback = await store.getSessionFeedback(request.params.id)
      if (!feedback) return reply.code(404).send({ error: "Feedback not found" })
      reply.header("content-disposition", `attachment; filename="moyai-feedback-${feedback.id}.json"`)
      return { id: feedback.id, files: harborBundle(feedback) }
    })
  })
}
