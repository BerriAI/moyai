import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import { applicationOrigin, getRequestUser } from "../auth/auth.js"
import { GitHubAccessError, type GitHubAccess } from "../github.js"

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

  app.post("/api/github/manifest/start", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const body = z.object({ organization: z.string().trim().max(100).optional() }).parse(request.body ?? {})
    return service.manifest(user, requestOrigin(request, config), body.organization)
  })

  app.get("/api/github/manifest/callback", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    try {
      const query = querySchema.parse(request.query)
      if (!query.code) throw new GitHubAccessError("GitHub App creation was not completed.", 400)
      return reply.redirect(await service.convertManifest(query.code, query.state, user, requestOrigin(request, config)))
    } catch (error) {
      return reply.redirect(errorLocation(error))
    }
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
      service.assertAdmin(user)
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
