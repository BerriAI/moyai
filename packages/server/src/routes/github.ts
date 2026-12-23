import { randomBytes, randomUUID } from "node:crypto"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { PullRequestEvents } from "../runtime/pr-review-loop.js"
import { applicationOrigin, getRequestUser } from "../auth/auth.js"
import { can } from "../auth/roles.js"
import { GitHubAccessError, type GitHubAccess } from "../github.js"
import type { GitHubConnections } from "../github-connections.js"
import { hookVerificationRequired } from "./integrations.js"
import { githubWebhooks } from "../git-providers/github.js"

const webhookPath = "/hooks/github"
const webhookSettingsPath = "/api/admin/integrations/github/webhook"
const webhookSettingsSchema = z.object({ secret: z.string().trim().min(1).max(1024).nullable() })

export function requestOrigin(request: FastifyRequest, config: AppConfig): string {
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

const errorLocation = (error: unknown, workspace = false) => `/?github_error=${encodeURIComponent(error instanceof GitHubAccessError
  ? error.message : "GitHub connection failed. Please try again.")}${workspace ? "&view=workspace" : ""}`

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
    return github.status(user.id, can(user, "github.manage"))
  })

  app.get("/api/github/repositories", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return github.repositoryCatalog(user.id)
  })

  app.put("/api/admin/integrations/github", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (!can(user, "github.manage")) return reply.status(403).send({ error: "Your role does not include configuring GitHub." })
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

  app.get(webhookSettingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (!can(user, "github.manage")) return reply.status(403).send({ error: "Your role does not include configuring GitHub." })
    return { configured: await service.webhookConfigured(), url: `${requestOrigin(request, config)}${webhookPath}` }
  })

  app.put(webhookSettingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (!can(user, "github.manage")) return reply.status(403).send({ error: "Your role does not include configuring GitHub." })
    const body = webhookSettingsSchema.safeParse(request.body)
    if (!body.success) return reply.status(400).send({ error: "Enter a GitHub webhook signing secret or explicitly clear it." })
    await service.saveWebhookSecret(body.data.secret)
    return { configured: body.data.secret !== null, url: `${requestOrigin(request, config)}${webhookPath}` }
  })

  app.post(webhookSettingsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (!can(user, "github.manage")) return reply.status(403).send({ error: "Your role does not include configuring GitHub." })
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
      return reply.redirect(errorLocation(error, true))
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
      return reply.redirect(errorLocation(error, true))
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
    const origin = requestOrigin(request, config)
    let state: string | undefined
    try {
      const query = querySchema.parse(request.query)
      state = query.state
      if (query.error || !query.code) throw new GitHubAccessError("GitHub authorization was not completed.", 400)
      const installation = await github.completeOAuth(query.code, state, user, origin)
      return reply.redirect(installation ? "/?github=installed" : "/?github=connected")
    } catch (error) {
      let workspace = false
      if (state) {
        try {
          service.state(state, user, origin, ["verify-install"])
          workspace = true
        } catch {
          // Invalid or personal OAuth state does not identify a workspace install.
        }
      }
      return reply.redirect(errorLocation(error, workspace))
    }
  })

  app.post("/api/github/disconnect", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    await service.disconnect(user.id)
    return { ok: true }
  })
}

/** GitHub App webhook for PR tracking, session watches and issue bots. */
export function registerGitHubHook(
  app: FastifyInstance, config: AppConfig, store: Store, events: PullRequestEvents, connections: GitHubConnections,
  onIssue?: (body: unknown, deliveryId: string) => Promise<boolean>,
  onMention?: (body: unknown) => Promise<boolean>,
  onAutomationEvent?: (event: string, body: Record<string, unknown>) => Promise<string[]>,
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
      const event = githubWebhooks.eventName(request.headers)
      if (!secret && (event === "issues" || hookVerificationRequired(config))) {
        return reply.status(503).send({ error: "This trigger's request verification is not configured." })
      }
      if (secret && !githubWebhooks.verify(request.headers, rawBodies.get(request), secret)) {
        return reply.status(401).send({ error: "Invalid trigger credentials or signature." })
      }
      const body = request.body
      if (!event || body === null || typeof body !== "object" || Array.isArray(body)) {
        return reply.status(400).send({ error: "Expected a GitHub webhook event with a JSON object payload." })
      }
      const deliveryId = githubWebhooks.deliveryId(request.headers) ?? randomUUID()
      const deliveryKey = `github:${deliveryId}`
      if (!await store.recordWebhookDelivery(deliveryKey, "github")) {
        return reply.status(200).send({ ok: true, deduplicated: true, deliveryId })
      }
      try {
        const result = event === "issues" && onIssue ? { handled: await onIssue(body, deliveryId) }
          : secret && event === "issue_comment" && onMention && await onMention(body) ? { handled: true }
          : await events.handleWebhook(event, body as Record<string, unknown>, deliveryId)
        // GitHub event automations start only from signed deliveries. A failure here
        // must not release the claim: redelivery would repeat the handling above.
        const automationSessions = secret && onAutomationEvent
          ? await onAutomationEvent(event, body as Record<string, unknown>).catch((error: unknown) => {
            request.log.error({ err: error }, "GitHub event automations failed")
            return []
          })
          : []
        return { ok: true, deduplicated: false, deliveryId, ...result,
          ...(automationSessions.length ? { triggeredSessions: automationSessions } : {}) }
      } catch {
        // Release the claim so a redelivery can be processed.
        await store.deleteWebhookDelivery(deliveryKey).catch(() => {})
        return reply.status(503).send({ error: "The webhook could not be processed. Redeliver it from GitHub." })
      }
    })
  })
}
