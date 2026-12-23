import { randomBytes, randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { GitProvider, GitProviderId } from "../git-providers/types.js"
import { GitHubAccessError } from "../github.js"
import type { PullRequestEvents } from "../runtime/pr-review-loop.js"
import { requestOrigin } from "./github.js"
import { captureWebhookBodies } from "./integrations.js"

const callbackQuery = z.object({
  code: z.string().regex(/^[\w-]{1,512}$/).optional(),
  state: z.string().max(4096).optional(),
  error: z.string().optional(),
})

const adminSettingsSchema = z.object({
  url: z.string().trim().min(1).max(512),
  clientId: z.string().trim().max(256).nullable().optional(),
  clientSecret: z.string().trim().max(512).nullable().optional(),
  botToken: z.string().trim().max(512).nullable().optional(),
})

const webhookSettingsSchema = z.object({
  secret: z.string().trim().min(1).max(1024).nullable(),
})

/** Account linking and admin configuration for a non-GitHub provider. */
export function registerGitProviderRoutes(app: FastifyInstance, config: AppConfig, id: GitProviderId, provider: GitProvider | undefined): void {
  const account = provider?.account
  app.get(`/api/${id}/status`, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return account ? account.status(user.id) : { configured: false }
  })

  if (!provider || !account) return
  const failed = (error: unknown) => `/settings/git?${id}_error=${encodeURIComponent(error instanceof GitHubAccessError
    ? error.message : `${provider.label} connection failed. Please try again.`)}`

  app.get(`/api/${id}/repositories`, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return provider.repositories.catalog(user.id)
  })

  app.get(`/api/${id}/oauth/start`, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    try {
      return reply.redirect(await account.authorizeUrl(user, requestOrigin(request, config)))
    } catch (error) {
      return reply.redirect(failed(error))
    }
  })

  app.get(`/api/${id}/oauth/callback`, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    try {
      const query = callbackQuery.parse(request.query)
      if (query.error || !query.code) throw new GitHubAccessError(`${provider.label} authorization was not completed.`, 400)
      await account.completeOAuth(query.code, query.state, user, requestOrigin(request, config))
      return reply.redirect(`/settings/git?${id}=connected`)
    } catch (error) {
      return reply.redirect(failed(error))
    }
  })

  app.post(`/api/${id}/disconnect`, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    await account.disconnect(user.id)
    return { ok: true }
  })

  const admin = provider.admin
  if (!admin) return
  const settingsPath = `/api/admin/integrations/${id}`
  const webhookSettingsPath = `${settingsPath}/webhook`

  app.get(settingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: `Only a Moyai administrator can configure ${provider.label}.` })
    return {
      ...await admin.settings(),
      oauthCallbackUrl: `${requestOrigin(request, config)}/api/${id}/oauth/callback`,
    }
  })

  app.put(settingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: `Only a Moyai administrator can configure ${provider.label}.` })
    const body = adminSettingsSchema.safeParse(request.body)
    if (!body.success) {
      return reply.status(400).send({ error: `Enter the ${provider.label} instance URL and either an OAuth application or a bot token.` })
    }
    try {
      const saved = await admin.saveSettings(body.data)
      return {
        ...saved,
        oauthCallbackUrl: `${requestOrigin(request, config)}/api/${id}/oauth/callback`,
      }
    } catch (error) {
      if (error instanceof GitHubAccessError) return reply.status(error.statusCode).send({ error: error.message })
      throw error
    }
  })

  app.delete(settingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: `Only a Moyai administrator can configure ${provider.label}.` })
    try {
      await admin.clearSettings()
      return { ok: true }
    } catch (error) {
      if (error instanceof GitHubAccessError) return reply.status(error.statusCode).send({ error: error.message })
      throw error
    }
  })

  app.get(webhookSettingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: `Only a Moyai administrator can configure ${provider.label}.` })
    return {
      configured: Boolean(await provider.webhookSecret()),
      url: `${requestOrigin(request, config)}${provider.webhooks.path}`,
    }
  })

  app.put(webhookSettingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: `Only a Moyai administrator can configure ${provider.label}.` })
    const body = webhookSettingsSchema.safeParse(request.body)
    if (!body.success) return reply.status(400).send({ error: `Enter a ${provider.label} webhook secret or explicitly clear it.` })
    try {
      await admin.saveWebhookSecret(body.data.secret)
      return {
        configured: body.data.secret !== null,
        url: `${requestOrigin(request, config)}${provider.webhooks.path}`,
      }
    } catch (error) {
      if (error instanceof GitHubAccessError) return reply.status(error.statusCode).send({ error: error.message })
      throw error
    }
  })

  app.post(webhookSettingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: `Only a Moyai administrator can configure ${provider.label}.` })
    const secret = randomBytes(32).toString("hex")
    try {
      await admin.saveWebhookSecret(secret)
      return reply.header("Cache-Control", "no-store").send({
        configured: true,
        url: `${requestOrigin(request, config)}${provider.webhooks.path}`,
        secret,
      })
    } catch (error) {
      if (error instanceof GitHubAccessError) return reply.status(error.statusCode).send({ error: error.message })
      throw error
    }
  })
}

/** Webhook for change tracking and session watches on a non-GitHub provider, e.g. POST /hooks/gitlab. */
export function registerGitProviderHook(app: FastifyInstance, store: Store, events: PullRequestEvents, provider: GitProvider): void {
  const { id, label, webhooks } = provider
  void app.register(async hooks => {
    const rawBodies = captureWebhookBodies(hooks)
    hooks.post(webhooks.path, async (request, reply) => {
      const binding = provider.webhookBinding ? await provider.webhookBinding() : null
      const secret = binding?.secret ?? (provider.webhookBinding ? null : await provider.webhookSecret())
      if (!secret) return reply.status(503).send({ error: "This trigger's request verification is not configured." })
      if (!webhooks.verify(request.headers, rawBodies.get(request), secret)) {
        return reply.status(401).send({ error: "Invalid trigger credentials or signature." })
      }
      const event = webhooks.eventName(request.headers)
      const body = request.body
      if (!event || body === null || typeof body !== "object" || Array.isArray(body)) {
        return reply.status(400).send({ error: `Expected a ${label} webhook event with a JSON object payload.` })
      }
      const deliveryId = webhooks.deliveryId(request.headers) ?? randomUUID()
      const deliveryKey = `${id}:${deliveryId}`
      if (!await store.recordWebhookDelivery(deliveryKey, id)) {
        return reply.status(200).send({ ok: true, deduplicated: true, deliveryId })
      }
      try {
        const result = await events.handleEvents(await webhooks.normalize(event, body as Record<string, unknown>, binding?.host), deliveryId)
        return { ok: true, deduplicated: false, deliveryId, ...result }
      } catch {
        // Release the claim so a redelivery is processed, not deduplicated.
        await store.deleteWebhookDelivery(deliveryKey).catch(() => {})
        return reply.status(503).send({ error: `The webhook could not be processed. Redeliver it from ${label}.` })
      }
    })
  })
}
