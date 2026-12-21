import { randomUUID } from "node:crypto"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { GitLabProvider } from "../git-providers/gitlab.js"
import { GitHubAccessError } from "../github.js"
import type { PullRequestEvents } from "../runtime/pr-review-loop.js"
import { requestOrigin } from "./github.js"
import { hookVerificationRequired } from "./integrations.js"

const callbackQuery = z.object({
  code: z.string().regex(/^[\w-]{1,512}$/).optional(),
  state: z.string().max(4096).optional(),
  error: z.string().optional(),
})

const errorLocation = (error: unknown) => `/settings/gitlab?gitlab_error=${encodeURIComponent(error instanceof GitHubAccessError
  ? error.message : "GitLab connection failed. Please try again.")}`

/** GitLab user linking. Registered whether or not GitLab is configured so the UI can show its status. */
export function registerGitLabRoutes(app: FastifyInstance, config: AppConfig, gitlab: GitLabProvider | undefined): void {
  app.get("/api/gitlab/status", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return gitlab ? gitlab.status(user.id) : { configured: false }
  })

  if (!gitlab) return

  app.get("/api/gitlab/repositories", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return gitlab.repositories.catalog(user.id)
  })

  app.get("/api/gitlab/oauth/start", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    try {
      return reply.redirect(gitlab.authorizeUrl(user, requestOrigin(request, config)))
    } catch (error) {
      return reply.redirect(errorLocation(error))
    }
  })

  app.get("/api/gitlab/oauth/callback", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    try {
      const query = callbackQuery.parse(request.query)
      if (query.error || !query.code) throw new GitHubAccessError("GitLab authorization was not completed.", 400)
      await gitlab.completeOAuth(query.code, query.state, user, requestOrigin(request, config))
      return reply.redirect("/settings/gitlab?gitlab=connected")
    } catch (error) {
      return reply.redirect(errorLocation(error))
    }
  })

  app.post("/api/gitlab/disconnect", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    await gitlab.disconnect(user.id)
    return { ok: true }
  })
}

/** GitLab project or group webhook for MR tracking and session watches (POST /hooks/gitlab). */
export function registerGitLabHook(app: FastifyInstance, config: AppConfig, store: Store, events: PullRequestEvents,
  gitlab: GitLabProvider | undefined): void {
  if (!gitlab) return
  const hooks = gitlab.webhooks
  app.post(hooks.path, async (request: FastifyRequest, reply) => {
    const secret = gitlab.webhookSecret
    if (!secret && hookVerificationRequired(config)) {
      return reply.status(503).send({ error: "This trigger's request verification is not configured." })
    }
    if (secret && !hooks.verify(request.headers, undefined, secret)) {
      return reply.status(401).send({ error: "Invalid trigger credentials or signature." })
    }
    const event = hooks.eventName(request.headers)
    const body = request.body
    if (!event || body === null || typeof body !== "object" || Array.isArray(body)) {
      return reply.status(400).send({ error: "Expected a GitLab webhook event with a JSON object payload." })
    }
    const deliveryId = hooks.deliveryId(request.headers) ?? randomUUID()
    const deliveryKey = `gitlab:${deliveryId}`
    if (!await store.recordWebhookDelivery(deliveryKey, "gitlab")) {
      return reply.status(200).send({ ok: true, deduplicated: true, deliveryId })
    }
    try {
      const result = await events.handleEvents(hooks.normalize(event, body as Record<string, unknown>), deliveryId)
      return { ok: true, deduplicated: false, deliveryId, ...result }
    } catch {
      // Release the claim so GitLab's retry of this delivery is processed, not deduplicated.
      await store.deleteWebhookDelivery(deliveryKey).catch(() => {})
      return reply.status(503).send({ error: "The webhook could not be processed. GitLab retries the delivery." })
    }
  })
}
