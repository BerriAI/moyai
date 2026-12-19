import { createHmac, randomBytes, randomUUID } from "node:crypto"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { PullRequestReviewLoop } from "../runtime/pr-review-loop.js"
import { applicationOrigin, getRequestUser } from "../auth/auth.js"
import { GitHubAccessError, type GitHubAccess } from "../github.js"
import type { GitHubConnections } from "../github-connections.js"
import { equalSecret, hookVerificationRequired } from "./integrations.js"

const webhookPath = "/hooks/github"
const webhookSettingsPath = "/api/admin/integrations/github/webhook"
const webhookSettingsSchema = z.object({ secret: z.string().trim().min(1).max(1024).nullable() })

function requestOrigin(request: FastifyRequest, config: AppConfig): string {
  const origin = applicationOrigin(config)
  if (config.authMode === "dev" && new URL(origin).hostname === "localhost"
      && /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(request.host)) {
    return `${request.protocol}://${request.host}`
  }
  return origin
}

const querySchema = z.object({
  code: z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/).optional(),
  state: z.string().max(4096).optional(),
  installation_id: z.coerce.number().int().positive().optional(),
  setup_action: z.string().optional(),
  error: z.string().optional(),
})

const errorLocation = (error: unknown) => `/?github_error=${encodeURIComponent(error instanceof GitHubAccessError
  ? error.message : "GitHub connection failed. Please try again.")}`

export function registerGitHubRoutes(app: FastifyInstance, config: AppConfig, github: GitHubAccess): void {
  const service = github.connections

  app.post("/api/internal/github/credential", async (request, reply) => {
    reply.header("cache-control", "no-store")
    const input = z.object({
      capability: z.string().min(1),
      repository: z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/),
    }).safeParse(request.body)
    if (!input.success) return reply.code(403).send({ error: "GitHub credential refresh denied" })
    const credential = await github.refreshTurnCredential(input.data.capability, input.data.repository).catch(() => null)
    if (!credential) return reply.code(403).send({ error: "GitHub credential refresh denied" })
    return credential
  })

  app.get("/api/github/status", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return github.status(user.id, user.role === "admin")
  })

  app.get("/api/github/repositories", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return github.repositoryCatalog(user.id)
  })

  app.put("/api/admin/integrations/github", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: "Only a Moyai administrator can configure GitHub." })
    const body = z.object({
      clientId: z.string().trim().min(1).max(128),
      clientSecret: z.string().trim().min(1).max(256),
      privateKey: z.string().trim().min(1).max(16_384),
    }).safeParse(request.body)
    if (!body.success) {
      return reply.status(400).send({ error: "Enter the GitHub App Client ID, client secret, and private key." })
    }
    await github.configureApp(user, body.data)
    return { ok: true }
  })

  const subscriptionsPath = "/api/admin/integrations/github/issues"
  app.get(subscriptionsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only a Moyai administrator can configure GitHub." })
    const [repos, subscriptions] = await Promise.all([github.issueRepositories(), service.issueSubscriptions()])
    return { repositories: repos.map(({ id, name, installationId }) => ({
      id, name, subscribed: subscriptions[id] === installationId,
    })) }
  })

  app.put(subscriptionsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.code(403).send({ error: "Only a Moyai administrator can configure GitHub." })
    const input = z.object({ id: z.string().regex(/^[1-9]\d{0,19}$/), subscribed: z.boolean() }).safeParse(request.body)
    if (!input.success) return reply.code(400).send({ error: "Choose a repository and subscription state." })
    const { id, subscribed } = input.data
    if (!subscribed) {
      await service.subscribeToIssues(id, null)
    } else {
      if (!await service.webhookConfigured()) return reply.code(409).send({ error: "Set up the GitHub webhook first." })
      const repo = (await github.issueRepositories()).find(repo => repo.id === id)
      if (!repo) return reply.code(403).send({ error: "This repository is unavailable. Check GitHub App issue access." })
      await service.subscribeToIssues(id, repo.installationId)
    }
    return { id, subscribed }
  })

  app.get(webhookSettingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: "Only a Moyai administrator can configure GitHub." })
    return { configured: await service.webhookConfigured(), url: `${requestOrigin(request, config)}${webhookPath}` }
  })

  app.put(webhookSettingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: "Only a Moyai administrator can configure GitHub." })
    const body = webhookSettingsSchema.safeParse(request.body)
    if (!body.success) return reply.status(400).send({ error: "Enter a GitHub webhook signing secret or explicitly clear it." })
    await service.saveWebhookSecret(body.data.secret)
    return { configured: body.data.secret !== null, url: `${requestOrigin(request, config)}${webhookPath}` }
  })

  app.post(webhookSettingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: "Only a Moyai administrator can configure GitHub." })
    const secret = randomBytes(32).toString("hex")
    await service.saveWebhookSecret(secret)
    return reply.header("Cache-Control", "no-store").send({ configured: true, url: `${requestOrigin(request, config)}${webhookPath}`, secret })
  })

  app.get("/api/github/install/start", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    try {
      return reply.redirect(await service.installUrl(user, requestOrigin(request, config)))
    } catch (error) {
      return reply.redirect(errorLocation(error))
    }
  })

  app.get("/api/github/install/callback", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    try {
      const query = querySchema.parse(request.query)
      const origin = requestOrigin(request, config)
      service.state(query.state, user, origin, ["install"])
      if (query.setup_action === "request") {
        throw new GitHubAccessError("A GitHub organization owner needs to approve the installation. After approval, choose Connect GitHub to finish.", 400)
      }
      if (!query.installation_id) throw new GitHubAccessError("GitHub did not return an app installation.", 400)
      return reply.redirect(await service.authorizeUrl(user, origin, query.installation_id))
    } catch (error) {
      return reply.redirect(errorLocation(error))
    }
  })

  app.get("/api/github/oauth/start", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    try {
      return reply.redirect(await service.authorizeUrl(user, requestOrigin(request, config)))
    } catch (error) {
      return reply.redirect(errorLocation(error))
    }
  })

  app.get("/api/github/oauth/callback", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    try {
      const query = querySchema.parse(request.query)
      if (query.error || !query.code) throw new GitHubAccessError("GitHub authorization was not completed.", 400)
      const installation = await github.completeOAuth(query.code, query.state, user, requestOrigin(request, config))
      return reply.redirect(installation ? "/?github=installed" : "/?github=connected")
    } catch (error) {
      return reply.redirect(errorLocation(error))
    }
  })

  app.post("/api/github/disconnect", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    await service.disconnect(user.id)
    return { ok: true }
  })
}

function verifyGitHubSignature(rawBody: Buffer | undefined, signature: unknown, secret: string): boolean {
  if (!rawBody || typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false
  return equalSecret(signature, `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`)
}

/** Signed GitHub App deliveries for issue bots and pull request reviews. */
export function registerGitHubHook(
  app: FastifyInstance, config: AppConfig, store: Store, reviews: PullRequestReviewLoop, connections: GitHubConnections,
  onIssue?: (body: unknown, deliveryId: string) => Promise<boolean>,
): void {
  // Keep raw-body parsing local to this hook; all other API routes retain Fastify's parser.
  app.register(async (hooks) => {
    const rawBodies = new WeakMap<FastifyRequest, Buffer>()
    const parseJson = hooks.getDefaultJsonParser("error", "error")
    hooks.removeContentTypeParser("application/json")
    hooks.addContentTypeParser<Buffer>("application/json", { parseAs: "buffer" }, (request, body, done) => {
      rawBodies.set(request, body)
      parseJson(request, body.toString("utf8"), done)
    })

    hooks.post(webhookPath, async (request, reply) => {
      const secret = await connections.webhookSecret()
      if (!secret && hookVerificationRequired(config)) {
        return reply.status(503).send({ error: "This trigger's request verification is not configured." })
      }
      if (secret && !verifyGitHubSignature(rawBodies.get(request), request.headers["x-hub-signature-256"], secret)) {
        return reply.status(401).send({ error: "Invalid trigger credentials or signature." })
      }
      const event = request.headers["x-github-event"]
      const body = request.body
      if (typeof event !== "string" || !event || body === null || typeof body !== "object" || Array.isArray(body)) {
        return reply.status(400).send({ error: "Expected a GitHub webhook event with a JSON object payload." })
      }
      if (event === "issues" && !secret) return reply.code(503).send({ error: "Configure GitHub webhook signing first." })
      const deliveryId = String(request.headers["x-github-delivery"] ?? randomUUID())
      const deliveryKey = `github:${deliveryId}`
      if (!await store.recordWebhookDelivery(deliveryKey, "github")) {
        return reply.status(200).send({ ok: true, deduplicated: true, deliveryId })
      }
      try {
        const result = event === "issues" && onIssue
          ? { handled: await onIssue(body, deliveryId) }
          : await reviews.handleWebhook(event, body as Record<string, unknown>, deliveryId)
        return { ok: true, deduplicated: false, deliveryId, ...result }
      } catch {
        // Release the claim so GitHub's retry of this delivery is processed, not deduplicated.
        await store.deleteWebhookDelivery(deliveryKey).catch(() => {})
        return reply.status(503).send({ error: "The webhook could not be processed. GitHub retries the delivery." })
      }
    })
  })
}
