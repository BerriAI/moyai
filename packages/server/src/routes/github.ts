import type { FastifyInstance, FastifyRequest } from "fastify"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import type { GitHubAccess } from "../github.js"

function requestOrigin(request: FastifyRequest, config: AppConfig): string {
  const host = request.headers["x-forwarded-host"] ?? request.headers.host
  const proto = request.headers["x-forwarded-proto"] ?? (request.protocol || "http")
  if (typeof host === "string" && host.trim()) {
    const scheme = typeof proto === "string" ? proto.split(",")[0]!.trim() : "http"
    return `${scheme}://${host.split(",")[0]!.trim()}`
  }
  if (config.publicUrl) {
    try {
      return new URL(config.publicUrl).origin
    } catch {
      // fall through
    }
  }
  return `http://localhost:${config.port}`
}

export function registerGitHubRoutes(app: FastifyInstance, config: AppConfig, github: GitHubAccess): void {
  app.get("/api/github/status", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return github.status(user.id)
  })

  app.get("/api/github/repositories", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return {
      organization: github.organizationForUser(user.id),
      repositories: await github.listRepositories(user.id),
    }
  })

  app.get("/api/github/oauth/start", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (!github.oauthConfigured) {
      return reply.status(400).send({ error: "GitHub OAuth is not configured on this server." })
    }
    const url = github.authorizeUrl(user.id, requestOrigin(request, config))
    return reply.redirect(url)
  })

  app.get("/api/github/oauth/callback", async (request, reply) => {
    const query = request.query as { code?: string; state?: string; error?: string; error_description?: string }
    if (query.error) {
      return reply.redirect(`/?github_error=${encodeURIComponent(query.error_description || query.error)}`)
    }
    if (!query.code || !query.state) {
      return reply.status(400).send({ error: "Missing OAuth code or state parameter." })
    }
    await github.handleOAuthCallback(query.code, query.state, requestOrigin(request, config))
    return reply.redirect("/?github=connected")
  })

  app.post("/api/github/disconnect", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    await github.disconnect(user.id)
    return { ok: true }
  })
}
