import type { FastifyInstance } from "fastify"
import type { AppConfig } from "../config.js"
import { clearSessionCookie, getRequestUser, setSessionCookie } from "../auth/auth.js"

export function registerAuthRoutes(app: FastifyInstance, config: AppConfig): void {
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
    return { user }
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

  app.post("/api/auth/logout", async (_request, reply) => {
    clearSessionCookie(reply)
    return { ok: true }
  })
}
