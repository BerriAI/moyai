import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify"
import { SignInRequired, type SessionLogin } from "../gateway/login.js"
import type { AppConfig } from "../config.js"
import { z } from "zod"
import type { Permission, UserRole } from "@moyai/shared"
import { AccountError, type Accounts } from "./accounts.js"

export interface AuthUser {
  id: string
  email: string
  name: string
  role: UserRole
  teamId: string | null
  /** Resolved for directory identities. Absent on built-in-role identities; `can` falls back to the built-in mapping. */
  permissions?: Permission[]
  /** Stable key for the person across teams; the directory stores one row per person. Defaults to `id`. */
  subject?: string
  /** Whether the identity provider vouches for `email`: the ID token's `email_verified` claim is not `false`. */
  emailVerified?: boolean
}

const verifiedUsers = new WeakMap<FastifyRequest, AuthUser>()
const ACTING_USER_HEADER = "x-moyai-acting-user"
const actingUsers = new Map<string, AuthUser>()

/**
 * Runs one in-process request (`app.inject`) as `user`. The token is random,
 * lives only for the duration of the call, and never leaves this process.
 */
export async function injectAsUser<T>(user: AuthUser, send: (headers: Record<string, string>) => Promise<T>): Promise<T> {
  const token = randomBytes(32).toString("hex")
  actingUsers.set(token, user)
  try {
    return await send({ [ACTING_USER_HEADER]: token })
  } finally {
    actingUsers.delete(token)
  }
}

export function actingUser(request: FastifyRequest): AuthUser | null {
  const token = request.headers[ACTING_USER_HEADER]
  return typeof token === "string" ? actingUsers.get(token) ?? null : null
}

const COOKIE_NAME = "moyai_session"
const devCookieName = (config: AppConfig) => config.previewDomain && config.publicUrl.startsWith("https:") ? "__Host-" + COOKIE_NAME : COOKIE_NAME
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

export function isUserScopedAuth(config: AppConfig): boolean {
  return config.authMode === "litellm" || config.authMode === "accounts"
}

/** Deployments whose roles and teams come from Moyai's user directory. */
export function usesDirectory(config: AppConfig): boolean {
  return isUserScopedAuth(config) || config.authMode === "proxy"
}

export type Authenticator = (request: FastifyRequest) => Promise<AuthUser | null>

/** Identifies a request from a password session, the identity provider session, or the access proxy. */
export function createAuthenticator(config: AppConfig, accounts?: Accounts, login?: SessionLogin): Authenticator {
  return async (request) => {
    if (config.authMode === "proxy") {
      const user = getProxyUser(request, config)
      return user && accounts ? accounts.resolve(user) : user
    }
    if (!isUserScopedAuth(config)) return getRequestUser(request, config)
    const local = await accounts?.identify(request.cookies[accounts.cookie])
    if (local) return local
    if (!login) return null
    let user: AuthUser
    try {
      user = await login.identify(request.cookies[login.sessionCookie])
    } catch (error) {
      if (error instanceof SignInRequired) return null
      throw error
    }
    if (!accounts) return user
    try {
      return await accounts.resolve(user)
    } catch (error) {
      if (error instanceof AccountError && error.statusCode === 403) return null
      throw error
    }
  }
}

/** Paths that complete sign-in or setup without an existing session. */
const PUBLIC_POST_PATHS = new Set(["/api/auth/logout", "/api/auth/password", "/api/auth/setup"])
/** External MCP clients authenticate with their own tokens, never the browser's cookies. */
const MCP_CLIENT_PATHS = new Set(["/api/mcp", "/api/mcp/oauth/register", "/api/mcp/oauth/token", "/api/mcp/oauth/revoke"])

export function registerProxyOriginProtection(app: FastifyInstance, config: AppConfig): void {
  if (config.authMode !== "proxy" && !isUserScopedAuth(config)) return
  const allowedOrigin = applicationOrigin(config)
  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin
    // No cookie is read on these, so another origin cannot borrow anyone's session through them.
    if (MCP_CLIENT_PATHS.has(request.url.split("?", 1)[0])) return
    if (request.url.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(request.method)
      && origin !== undefined && origin !== allowedOrigin) {
      return reply.status(403).send({ error: "This request must come from the Moyai application origin." })
    }
  })
}

/** Browser routes of a connector's sign-in. Both check the signed-in user themselves and answer with a page. */
const CONNECTOR_SIGN_IN_PATHS = new Set([
  "/api/integrations/connectors/:serverId/oauth/start", "/api/integrations/connectors/oauth/callback",
])

export function registerProxyApiAuthentication(
  app: FastifyInstance, config: AppConfig, authenticate: Authenticator, login?: SessionLogin,
  limitAnonymous?: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
): void {
  if (!usesDirectory(config)) return
  app.addHook("onRequest", async (request, reply) => {
    const path = request.routeOptions.url ?? request.url.split("?")[0]
    if (!path.startsWith("/api/")) return
    if (["GET", "HEAD"].includes(request.method) && ["/api/health", "/api/auth/config"].includes(path)) return
    // These relay handlers authenticate a signature bound to the key, method, and expiry.
    if (path.startsWith("/api/internal/checkpoints/")) return
    // Slack relays check the current run grant, including during input staging.
    if (request.method === "POST" && [
      "/api/internal/slack", "/api/internal/slack/download", "/api/internal/slack/avatar",
      "/api/internal/slack/upload", "/api/internal/slack/attachments",
    ].includes(path)) return
    if (request.method === "POST" && path === "/api/internal/uploads") return
    if (request.method === "POST" && ["/api/internal/publications/:runId", "/api/internal/publications/:runId/media"].includes(path)) return
    if (request.method === "POST" && path === "/api/internal/onepassword") return
    // These MCP handlers authenticate their own run-scoped tokens.
    if (request.method === "POST" && path === "/api/internal/knowledge/:runId") return
    if (request.method === "POST" && path === "/api/internal/session-lookup/:runId") return
    if (request.method === "POST" && path === "/api/internal/orchestration/:runId") return
    if (path === "/api/internal/delegation/:runId") return
    // External MCP clients sign in with OAuth: the endpoint checks its own access tokens.
    if (MCP_CLIENT_PATHS.has(path)) return
    if (request.method === "POST" && path === "/api/internal/github/credential") return
    // The gh CLI relay authenticates the turn's sealed run grant; its handler rejects a missing or unknown one.
    if (path === "/api/internal/github/api/*") return
    if (request.method === "GET" && path === "/api/internal/git/:owner/:repo/info/refs") return
    if (request.method === "POST" && path === "/api/internal/git/:owner/:repo/git-upload-pack") return
    if (request.method === "POST" && path === "/api/internal/git/:owner/:repo/git-receive-pack") return
    // Host-qualified (GitLab) relay paths; the handler rejects anything but the three git services.
    if ((request.method === "GET" || request.method === "POST") && path === "/api/internal/git/*") return
    // The workload identity token endpoint authenticates its own sealed per-turn capability.
    if (request.method === "POST" && path === "/api/internal/workload-identity/token") return
    // Model and MCP relays authenticate a run capability separately from browser sessions.
    if (isUserScopedAuth(config) && path.startsWith("/api/internal/gateway/")) return
    if (request.method === "POST" && (PUBLIC_POST_PATHS.has(path) || path === login?.startPath) && config.authMode !== "proxy") return
    reply.header("cache-control", "no-store")
    const user = actingUser(request) ?? await authenticate(request)
    if (user) verifiedUsers.set(request, user)
    else {
      // A person lands on these two in a browser window, so they render their own signed-out page. The
      // rate limit hook that runs next counts the request, so it is not counted here as well.
      if (request.method === "GET" && CONNECTOR_SIGN_IN_PATHS.has(path)) return
      await limitAnonymous?.(request, reply)
      if (!reply.sent) return reply.status(401).send({ error: "Not authenticated" })
    }
  })
}

/** Organization credentials require an identity-aware proxy, never the dev login. */
export function validateDeploymentAuth(config: AppConfig): void {
  if (config.localWorkspace) {
    const loopback = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])
    if (!loopback.has(config.host) || !loopback.has(new URL(applicationOrigin(config)).hostname)
      || !["dev", "litellm"].includes(config.authMode)) {
      throw new Error("MOYAI_LOCAL_WORKSPACE requires a loopback host and public URL with dev or litellm authentication.")
    }
  }
  const githubConfigured = [config.githubOrganization, config.githubAppId, config.githubAppSlug, config.githubAppPrivateKey]
    .every((value) => Boolean(value?.trim()))
  if (githubConfigured && config.authMode !== "proxy") {
    throw new Error("GitHub organization access requires MOYAI_AUTH_MODE=proxy and an organization-restricted identity proxy.")
  }
  if (config.authMode === "proxy" && (!config.authProxySecret || config.authProxySecret.length < 32)) {
    throw new Error("Proxy authentication requires MOYAI_AUTH_PROXY_SECRET with at least 32 characters.")
  }
  if (config.authMode === "proxy") applicationOrigin(config)
}

export function proxyTeamId(config: Pick<AppConfig, "githubOrganization">): string {
  return config.githubOrganization ? `github-org:${config.githubOrganization.trim().toLowerCase()}` : "team-default"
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
    // The authenticated access proxy asserts the email itself.
    emailVerified: true,
    name: email.split("@")[0],
    role: "member",
    teamId: proxyTeamId(config),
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
  const acting = actingUser(request)
  if (acting) return acting
  // Do not accept browser-supplied cookies, bearer sessions, or dev fallback in proxy mode.
  if (usesDirectory(config)) return verifiedUsers.get(request) ?? null
  const cookie = (request.cookies as Record<string, string> | undefined)?.[devCookieName(config)]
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
  reply.setCookie(devCookieName(config), token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: config.publicUrl.startsWith("https://"),
    maxAge: 60 * 60 * 24 * 7,
  })
  return csrf
}

export function clearSessionCookie(reply: FastifyReply, config: AppConfig): void {
  reply.clearCookie(devCookieName(config), { path: "/", secure: config.publicUrl.startsWith("https:") })
}
