import type { FastifyInstance } from "fastify"
import type { AppConfig } from "../config.js"
import { SESSION_SECONDS, type SessionLogin } from "../gateway/login.js"
import { clearSessionCookie, getRequestUser, setSessionCookie } from "../auth/auth.js"

export function registerAuthRoutes(app: FastifyInstance, config: AppConfig, login?: SessionLogin, skillsEnabled = false): void {
  app.get("/api/health", async () => ({
    status: "ok",
    version: "2.0.0",
    runtimeProfile: config.runtimeProfile,
  }))

  app.get("/api/auth/config", async () => ({
    mode: config.authMode,
    oidcEnabled: Boolean(config.oidcIssuer && config.oidcClientId),
    oidcIssuer: config.oidcIssuer ?? null,
  }))

  app.get("/api/me", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return { user, skillsEnabled, skillsHubUrl: login?.skillsHubUrl }
  })

  app.post("/api/auth/login", async (request, reply) => {
    if (config.authMode !== "dev") {
      return reply.status(403).send({ error: "Development login is disabled. Sign in through your organization's access provider." })
    }
    const body = (request.body ?? {}) as { email?: string; name?: string }
    const email = body.email?.trim() || "dev@moyai.local"
    const user = {
      id: `user-${Buffer.from(email).toString("hex").slice(0, 12)}`,
      email,
      name: body.name?.trim() || email.split("@")[0] || "Moyai User",
      role: "admin" as const,
      teamId: "team-default",
    }
    const csrf = setSessionCookie(reply, user, config)
    return { user, csrf }
  })

  if (login) {
    const options = { path: "/", httpOnly: true, sameSite: "lax" as const, secure: login.publicUrl.startsWith("https:") }
    const flowBase = config.authMode === "oidc" ? "moyai_oidc_login" : "moyai_gateway_login"
    const cookie = options.secure ? `__Host-${flowBase}` : flowBase
    const unavailableError = config.authMode === "oidc"
      ? "OIDC sign-in is temporarily unavailable."
      : "LiteLLM Gateway sign-in is temporarily unavailable."
    app.post(login.startPath, { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (_request, reply) => {
      try {
        const { url, flow, maxAge } = await login.begin()
        reply.header("cache-control", "no-store").setCookie(cookie, flow, { ...options, maxAge })
        return { url }
      } catch {
        return reply.status(503).send({ error: unavailableError })
      }
    })
    app.get(login.callbackPath, async (request, reply) => {
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer").clearCookie(cookie, options)
      const { code, state, error } = request.query as Record<string, unknown>
      if (error) return reply.redirect("/?signin=cancelled", 303)
      try {
        const session = await login.finish(request.cookies[cookie], state, code)
        await login.logout(request.cookies[login.sessionCookie])
        reply.setCookie(login.sessionCookie, session, { ...options, maxAge: SESSION_SECONDS })
        return reply.redirect("/", 303)
      } catch {
        return reply.redirect("/?signin=failed", 303)
      }
    })
  }

  app.post("/api/auth/logout", async (request, reply) => {
    if (login) {
      await login.logout(request.cookies[login.sessionCookie])
      reply.clearCookie(login.sessionCookie, { path: "/", secure: login.publicUrl.startsWith("https:") })
    } else {
      clearSessionCookie(reply)
    }
    return { ok: true }
  })
}
