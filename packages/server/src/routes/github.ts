import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import type { AppConfig } from "../config.js"
import { canManageIntegrations, getRequestUser } from "../auth/auth.js"
import type { GitHubAccess } from "../github.js"
import { manifestCallback, manifestLifetime } from "../github-manifest.js"

export function registerGitHubRoutes(app: FastifyInstance, config: AppConfig, github: GitHubAccess): void {
  const cookie = "moyai_github_flow"
  const options = {
    httpOnly: true, secure: config.publicUrl.startsWith("https:"), sameSite: "lax" as const,
    path: "/api/github/oauth/callback",
  }
  function authenticate(request: FastifyRequest, reply: FastifyReply, admin = false) {
    reply.header("cache-control", "no-store")
    const user = getRequestUser(request, config)
    if (!user) {
      reply.status(401).send({ error: "Not authenticated" })
      return null
    }
    if (admin && !canManageIntegrations(config, user)) {
      reply.status(403).send({ error: "Only a GitHub integration administrator can change these settings." })
      return null
    }
    return user
  }

  app.get("/api/github/settings", async (request, reply) => {
    if (!authenticate(request, reply, true)) return reply
    return github.credentials.view()
  })

  app.put("/api/github/settings", async (request, reply) => {
    const user = authenticate(request, reply, true)
    if (!user) return reply
    await github.configure(request.body, user.id, false)
    return { ok: true }
  })

  const manifestCookie = "moyai_github_manifest"
  const manifestOptions = { ...options, path: manifestCallback }
  app.post("/api/github/settings/manifest", async (request, reply) => {
    const user = authenticate(request, reply, true)
    if (!user) return reply
    const { flow, url, manifest } = await github.manifest.begin(user.id, request.body)
    reply.setCookie(manifestCookie, flow, { ...manifestOptions, maxAge: manifestLifetime })
    return { url, manifest }
  })

  app.get(manifestCallback, async (request, reply) => {
    const user = authenticate(request, reply, true)
    if (!user) return reply
    reply.clearCookie(manifestCookie, manifestOptions)
    reply.header("referrer-policy", "no-referrer")
    try {
      await github.manifest.finish(user.id, request.cookies[manifestCookie], request.query)
      return reply.redirect("/admin/integrations?github=registered")
    } catch {
      return reply.redirect("/admin/integrations?github=registration_failed")
    }
  })

  app.post("/api/github/settings/test", async (request, reply) => {
    const user = authenticate(request, reply, true)
    if (!user) return reply
    const result = await github.configure(request.body, user.id, true)
    if ("flow" in result) {
      reply.setCookie(cookie, result.flow, { ...options, maxAge: 600 })
      return { url: result.url }
    }
    return result
  })

  app.get("/api/github/status", async (request, reply) => {
    const user = authenticate(request, reply)
    if (!user) return reply
    return github.status(user.id)
  })

  app.get("/api/github/repositories", async (request, reply) => {
    const user = authenticate(request, reply)
    if (!user) return reply
    return github.catalog(user.id)
  })

  app.get("/api/github/oauth/start", async (request, reply) => {
    const user = authenticate(request, reply)
    if (!user) return reply
    const { flow, url } = await github.oauth.begin(user.id)
    reply.setCookie(cookie, flow, { ...options, maxAge: 600 })
    return reply.redirect(url)
  })

  app.get("/api/github/oauth/callback", async (request, reply) => {
    const user = authenticate(request, reply)
    if (!user) return reply
    reply.clearCookie(cookie, options)
    reply.header("referrer-policy", "no-referrer")
    try {
      const result = await github.oauth.finish(user.id, request.cookies[cookie], request.query, canManageIntegrations(config, user))
      return reply.redirect(`/?github=${result}`)
    } catch {
      return reply.redirect("/?github=failed")
    }
  })

  app.post("/api/github/disconnect", async (request, reply) => {
    const user = authenticate(request, reply)
    if (!user) return reply
    await github.oauth.disconnect(user.id)
    return { ok: true }
  })
}
