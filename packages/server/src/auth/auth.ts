import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify"
import type { GatewayLogin } from "../gateway/login.js"
import type { AppConfig } from "../config.js"
import { z } from "zod"

export interface AuthUser {
  id: string
  email: string
  name: string
  role: "admin" | "member"
  teamId: string | null
}

const gatewayUsers = new WeakMap<FastifyRequest, AuthUser>()
const COOKIE_NAME = "moyai_session"
const ProxyEmailSchema = z.string().trim().max(254).email()

export function applicationOrigin(config: AppConfig): string {
  try {
    const url = new URL(config.publicUrl)
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Invalid protocol")
    return url.origin
  } catch {
    throw new Error("MOYAI_PUBLIC_URL must be an absolute HTTP or HTTPS URL.")
  }
}

export function usesVerifiedIdentity(config: AppConfig) {
  return config.authMode === "litellm" || config.authMode === "proxy"
}

export function canManageIntegrations(config: AppConfig, user: AuthUser) {
  if (config.authMode === "litellm") return user.role === "admin"
  return config.authMode === "proxy" && Boolean(config.githubAdminEmails?.split(",").some(email => email.trim().toLowerCase() === user.email))
}

export function registerProxyOriginProtection(app: FastifyInstance, config: AppConfig): void {
  if (!usesVerifiedIdentity(config)) return
  const allowedOrigin = applicationOrigin(config)
  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin
    if (request.url.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(request.method)
      && origin !== undefined && origin !== allowedOrigin) {
      return reply.status(403).send({ error: "This request must come from the Moyai application origin." })
    }
  })
}

export function registerProxyApiAuthentication(app: FastifyInstance, config: AppConfig, login?: GatewayLogin): void {
  if (!usesVerifiedIdentity(config)) return
  app.addHook("onRequest", async (request, reply) => {
    const path = request.routeOptions.url ?? request.url.split("?")[0]
    if (!path.startsWith("/api/")) return
    if (["GET", "HEAD"].includes(request.method) && ["/api/health", "/api/auth/config"].includes(path)) return
    // These relay handlers authenticate a signature bound to the key, method, and expiry.
    if (path.startsWith("/api/internal/checkpoints/")) return
    if (login) {
      if (path === "/api/auth/litellm/start" || path === "/api/auth/logout") return
      // Model and MCP relays authenticate a run capability separately from browser sessions.
      if (path.startsWith("/api/internal/gateway/")) return
      reply.header("cache-control", "no-store")
      gatewayUsers.set(request, await login.identify(request.cookies[login.sessionCookie]))
    }
    if (!getRequestUser(request, config)) return reply.status(401).send({ error: "Not authenticated" })
  })
}

/** Shared organization credentials require verified sign-in. */
export function validateDeploymentAuth(config: AppConfig): void {
  const githubConfigured = [config.githubOrganization, config.githubAppId, config.githubAppSlug, config.githubAppPrivateKey]
    .every((value) => Boolean(value?.trim()))
  const shared = config.githubAuthMode === "app" || (!config.githubAuthMode && githubConfigured
    && !config.githubOAuthClientId && !config.githubUserAppClientId)
  if (shared && !usesVerifiedIdentity(config)) {
    throw new Error("GitHub organization access requires MOYAI_AUTH_MODE=proxy or authenticated LiteLLM sign-in.")
  }
  if (config.authMode === "proxy" && (!config.authProxySecret || config.authProxySecret.length < 32)) {
    throw new Error("Proxy authentication requires MOYAI_AUTH_PROXY_SECRET with at least 32 characters.")
  }
  if (config.authMode === "proxy") applicationOrigin(config)
}

function getProxyUser(request: FastifyRequest, config: AppConfig): AuthUser | null {
  const supplied = request.headers["x-moyai-auth-secret"]
  const expected = config.authProxySecret
  if (!expected || expected.length < 32 || typeof supplied !== "string") return null
  const suppliedBytes = Buffer.from(supplied)
  const expectedBytes = Buffer.from(expected)
  if (suppliedBytes.length !== expectedBytes.length || !timingSafeEqual(suppliedBytes, expectedBytes)) return null
  const parsedEmail = ProxyEmailSchema.safeParse(request.headers["x-moyai-user-email"])
  if (!parsedEmail.success) return null
  const email = parsedEmail.data.toLowerCase()
  return {
    id: `user-${createHash("sha256").update(email).digest("hex").slice(0, 32)}`,
    email,
    name: email.split("@")[0],
    role: "member",
    teamId: config.githubOrganization ? `github-org:${config.githubOrganization.trim().toLowerCase()}` : "team-default",
  }
}

export function signSessionToken(user: AuthUser, secret: string): string {
  const payload = Buffer.from(JSON.stringify(user)).toString("base64url")
  const sig = createHmac("sha256", secret).update(payload).digest("base64url")
  return `${payload}.${sig}`
}

export function verifySessionToken(token: string, secret: string): AuthUser | null {
  const [payload, sig] = token.split(".")
  if (!payload || !sig) return null
  const expected = createHmac("sha256", secret).update(payload).digest("base64url")
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as AuthUser
  } catch {
    return null
  }
}

export function getRequestUser(request: FastifyRequest, config: AppConfig): AuthUser | null {
  // Do not accept browser-supplied cookies, bearer sessions, or dev fallback in proxy mode.
  if (config.authMode === "litellm") return gatewayUsers.get(request) ?? null
  if (config.authMode === "proxy") return getProxyUser(request, config)
  const cookie = (request.cookies as Record<string, string> | undefined)?.[COOKIE_NAME]
  if (cookie) {
    const verified = verifySessionToken(cookie, config.sessionSecret)
    if (verified) return verified
  }
  const authHeader = request.headers.authorization
  if (authHeader?.startsWith("Bearer ")) {
    const verified = verifySessionToken(authHeader.slice(7), config.sessionSecret)
    if (verified) return verified
  }
  if (config.authMode === "dev") {
    return {
      id: "user-dev",
      email: "dev@moyai.local",
      name: "Moyai Developer",
      role: "admin",
      teamId: "team-default",
    }
  }
  return null
}

export function setSessionCookie(reply: FastifyReply, user: AuthUser, config: AppConfig): string {
  const token = signSessionToken(user, config.sessionSecret)
  const csrf = randomBytes(16).toString("hex")
  reply.setCookie(COOKIE_NAME, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: config.publicUrl.startsWith("https://"),
    maxAge: 60 * 60 * 24 * 7,
  })
  return csrf
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(COOKIE_NAME, { path: "/" })
}
