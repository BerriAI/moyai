import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import {
  ACCESS_COOKIE, BASELINE_PERMISSIONS, builtInPermissions, DEFAULT_HARNESSES, DesktopSignInRequest, FollowUpModeSchema, gatewayUsageUrl, KnowledgeSkip, SessionPreferenceSchema,
  type AuthOptions,
} from "@moyai/shared"
import { sealSignIn } from "@moyai/shared/desktop-sign-in"
import { DEFAULT_LITELLM_API_BASE, type AppConfig } from "../config.js"
import { SESSION_SECONDS, type SessionLogin } from "../gateway/login.js"
import { clearSessionCookie, getRequestUser, setSessionCookie } from "../auth/auth.js"
import { AccountError, directoryId, MIN_PASSWORD_LENGTH, publicUser, type Accounts } from "../auth/accounts.js"
import type { SsoConfiguration } from "../auth/sso.js"
import type { Store } from "../db/store.js"
import { supportsPasswordSkills, type GatewaySettings } from "../gateway/settings.js"
import { stripTrailingSlashes } from "../gateway/url.js"
import { readFollowUpMode, readSessionPreference, writeFollowUpMode, writeSessionPreference } from "../session-defaults.js"
import {
  readKnowledgeSkips, readResponsePreference, ResponsePreferenceText, writeKnowledgeSkip, writeResponsePreference,
} from "../response-preferences.js"
import type { ProfileStore } from "../profiles.js"
import { teamAlias } from "../team-aliases.js"

export const Password = z.string().min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters.`).max(256)
export const Email = z.string().trim().toLowerCase().email().max(254)
export const DisplayName = z.string().trim().min(1).max(160)

const Setup = z.object({ name: DisplayName, email: Email, password: Password })
const SignIn = z.object({ email: z.string().max(254), password: z.string().max(256) })
const ResponsePreferenceInput = z.object({ accountId: z.string().min(1), text: ResponsePreferenceText.nullable() }).strict()
const KnowledgeSkipInput = z.object({ accountId: z.string().min(1), change: KnowledgeSkip }).strict()
const SessionPreferenceInput = z.object({ accountId: z.string().min(1), choice: SessionPreferenceSchema.nullable() }).strict()
const FollowUpModeInput = z.object({ accountId: z.string().min(1), mode: FollowUpModeSchema }).strict()

export interface AuthRouteOptions {
  login?: SessionLogin
  accounts?: Accounts
  sso?: SsoConfiguration
  skillsEnabled?: boolean
  gatewaySettings?: GatewaySettings
  store?: Store
  profiles?: ProfileStore
}

/**
 * Without admin gateway settings or a gateway login (dev, local, proxy modes), an explicitly
 * configured API base still names the gateway; the unset in-cluster default does not. Only the
 * origin and path reach the browser, so credentials or query secrets in the base stay server-side.
 */
function usageFallbackRoot(config: AppConfig): string | undefined {
  if (!config.litellmApiBase || config.litellmApiBase === DEFAULT_LITELLM_API_BASE) return undefined
  let url: URL
  try {
    url = new URL(config.litellmApiBase.trim())
  } catch {
    return undefined
  }
  return url.origin + stripTrailingSlashes(url.pathname).replace(/\/v1$/, "")
}

export function registerAuthRoutes(app: FastifyInstance, config: AppConfig, { login, accounts, sso, skillsEnabled = false, gatewaySettings, store, profiles }: AuthRouteOptions = {}): void {
  app.get("/api/health", async () => ({
    status: "ok",
    version: "2.0.0",
    runtimeProfile: config.runtimeProfile,
  }))

  app.get("/api/auth/config", async (): Promise<AuthOptions> => ({
    mode: config.authMode,
    ...(config.localWorkspace && { localWorkspace: true }),
    setupRequired: accounts ? await accounts.setupRequired() : false,
    passwordSignIn: Boolean(accounts && config.authMode !== "proxy"),
    ssoSignIn: config.authMode === "litellm" || Boolean(await sso?.login()),
  }))

  app.get("/api/me", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const account = await accounts?.me(user)
    const gateway = await gatewaySettings?.current()
    // A password account can also sign in through SSO; capabilities follow the session, not the stored account.
    const signIn = account ? (user.subject ? "sso" as const : account.signIn) : null
    return {
      user: { ...user, permissions: user.permissions ?? builtInPermissions(user.role) ?? [...BASELINE_PERMISSIONS] },
      directoryId: account?.id ?? null,
      teamAlias: store ? await teamAlias(store, user.teamId) : null,
      sessionPreference: store && await readSessionPreference(store, account?.id ?? directoryId(user)),
      followUpMode: store && await readFollowUpMode(store, account?.id ?? directoryId(user)),
      responsePreference: store && await readResponsePreference(store, account?.id ?? directoryId(user)),
      knowledgeSkips: store && await readKnowledgeSkips(store, account?.id ?? directoryId(user)),
      signIn,
      // A service account can supply models and skills without delegating the user's own tools.
      gatewaySignIn: Boolean(user.subject && (config.authMode === "litellm" || gateway?.method === "token-exchange")),
      ...(gateway?.method === "personal-key" && !user.subject && { personalGateway: true }),
      skillsEnabled: gatewaySettings
        ? Boolean(gateway && (signIn === "sso" ? gateway.method !== "personal-key" : supportsPasswordSkills(gateway)))
        : skillsEnabled,
      skillsHubUrl: gatewaySettings ? (gateway ? gateway.url + "/ui/skills" : undefined) : login?.skillsHubUrl,
      usageUrl: (() => {
        const root = gatewaySettings ? gateway?.url : login?.gatewayUiRoot ?? usageFallbackRoot(config)
        return (root && gatewayUsageUrl(root)) || undefined
      })(),
    }
  })

  if (store && profiles) app.put("/api/me/session-preference", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { accountId, choice } = SessionPreferenceInput.parse(request.body)
    const owner = (await accounts?.me(user))?.id ?? directoryId(user)
    if (accountId !== owner) return reply.status(409).send({ error: "Account changed. Reload to save your default." })
    const harnessId = choice?.kind === "harness" ? choice.id : choice?.kind === "pair" ? choice.harnessId : undefined
    if (harnessId !== undefined && !DEFAULT_HARNESSES.some(harness => harness.id === harnessId)) {
      return reply.status(400).send({ error: "Choose a known harness." })
    }
    if (choice?.kind === "profile" && !await profiles.get(user.id, choice.id)) {
      return reply.status(400).send({ error: "Choose one of your saved profiles." })
    }
    await writeSessionPreference(store, owner, choice)
    return { sessionPreference: choice }
  })

  if (store) app.put("/api/me/follow-up-mode", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { accountId, mode } = FollowUpModeInput.parse(request.body)
    const owner = (await accounts?.me(user))?.id ?? directoryId(user)
    if (accountId !== owner) return reply.status(409).send({ error: "Account changed. Reload to save your preference." })
    await writeFollowUpMode(store, owner, mode)
    return { followUpMode: mode }
  })

  if (store) app.put("/api/me/response-preference", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { accountId, text } = ResponsePreferenceInput.parse(request.body)
    const owner = (await accounts?.me(user))?.id ?? directoryId(user)
    if (accountId !== owner) return reply.status(409).send({ error: "Account changed. Reload to save your preferences." })
    return { responsePreference: await writeResponsePreference(store, owner, text) }
  })

  if (store) app.put("/api/me/knowledge-skips", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { accountId, change } = KnowledgeSkipInput.parse(request.body)
    const owner = (await accounts?.me(user))?.id ?? directoryId(user)
    if (accountId !== owner) return reply.status(409).send({ error: "Account changed. Reload to save your choice." })
    return { knowledgeSkips: await writeKnowledgeSkip(store, owner, change) }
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

  const ssoOptions = login && { path: "/", httpOnly: true, sameSite: "lax" as const, secure: login.publicUrl.startsWith("https:") }
  const endSsoSession = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!login || !ssoOptions) return
    await login.logout(request.cookies[login.sessionCookie])
    reply.clearCookie(login.sessionCookie, { path: "/", secure: ssoOptions.secure })
  }

  if (accounts) {
    const rateLimit = { rateLimit: { max: 10, timeWindow: "1 minute" } }
    app.post("/api/auth/setup", { config: rateLimit }, async (request, reply) => {
      if (config.authMode === "proxy" || config.authMode === "litellm") {
        const user = config.authMode === "proxy"
          ? getRequestUser(request, config)
          : await login?.identify(request.cookies[login.sessionCookie]).catch(() => null)
        if (!user) return reply.status(401).send({ error: "Not authenticated" })
        return { user: publicUser(await accounts.claimAdmin(user)) }
      }
      const admin = await accounts.setup(Setup.parse(request.body))
      await endSsoSession(request, reply)
      reply.setCookie(accounts.cookie, accounts.issue(admin.id, admin.sessionEpoch), accounts.cookieOptions)
      return { user: publicUser(admin) }
    })

    if (config.authMode !== "proxy") {
      app.post("/api/auth/password", { config: rateLimit }, async (request, reply) => {
        const { email, password } = SignIn.parse(request.body)
        const user = await accounts.signIn(email, password)
        await endSsoSession(request, reply)
        reply.header("cache-control", "no-store").setCookie(accounts.cookie, accounts.issue(user.id, user.sessionEpoch), accounts.cookieOptions)
        return { user: publicUser(user) }
      })
    }
  }

  if (login && ssoOptions) {
    const flowBase = config.authMode === "litellm" ? "moyai_gateway_login" : "moyai_oidc_login"
    const cookie = ssoOptions.secure ? `__Host-${flowBase}` : flowBase
    const unavailableError = config.authMode === "litellm"
      ? "LiteLLM Gateway sign-in is temporarily unavailable."
      : "Single sign-on is unavailable. Ask an admin to check the SSO settings."
    app.post(login.startPath, { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (_request, reply) => {
      try {
        const { url, flow, maxAge } = await login.begin()
        reply.header("cache-control", "no-store").setCookie(cookie, flow, { ...ssoOptions, maxAge })
        return { url }
      } catch {
        return reply.status(503).send({ error: unavailableError })
      }
    })
    app.get(login.callbackPath, async (request, reply) => {
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer").clearCookie(cookie, ssoOptions)
      const { code, state, error } = request.query as Record<string, unknown>
      if (error) return reply.redirect("/?signin=cancelled", 303)
      const previousSession = request.cookies[login.sessionCookie]
      let session: string
      try {
        session = await login.finish(request.cookies[cookie], state, code, previousSession)
      } catch {
        return reply.redirect("/?signin=failed", 303)
      }
      try {
        await accounts?.recordSignIn(await login.identify(session))
      } catch (error) {
        await login.revokeGrant(session)
        return reply.redirect(error instanceof AccountError && error.statusCode === 403 ? "/?signin=disabled" : "/?signin=failed", 303)
      }
      await login.logout(previousSession, session)
      if (accounts) reply.clearCookie(accounts.cookie, { path: "/", secure: ssoOptions.secure })
      reply.setCookie(login.sessionCookie, session, { ...ssoOptions, maxAge: SESSION_SECONDS })
      return reply.redirect("/", 303)
    })
  }

  // Copies this browser's sign-in to the desktop app that asked for it. The reply only ever goes to
  // a loopback address, encrypted to the app's one-time key.
  app.post("/api/auth/desktop", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!getRequestUser(request, config)) return reply.status(401).send({ error: "Not authenticated" })
    const { key, port, state } = DesktopSignInRequest.parse(request.body)
    const accessToken = request.headers["cf-access-jwt-assertion"]
    const cookies = [accounts?.cookie, login?.sessionCookie, ACCESS_COOKIE].flatMap(name => {
      const value = name && (request.cookies[name]
        ?? (name === ACCESS_COOKIE && typeof accessToken === "string" ? accessToken : undefined))
      return name && value ? [{ name, value }] : []
    })
    let session: string
    try { session = sealSignIn(cookies, key, state) }
    catch { return reply.status(400).send({ error: "This sign-in link isn’t valid. Start again from the Moyai app." }) }
    const url = new URL(`http://127.0.0.1:${port}/signed-in`)
    url.search = new URLSearchParams({ state, session }).toString()
    return reply.header("cache-control", "no-store").send({ url: url.href })
  })

  app.post("/api/auth/logout", async (request, reply) => {
    if (accounts) reply.clearCookie(accounts.cookie, { path: "/", secure: accounts.cookieOptions.secure })
    if (login) await endSsoSession(request, reply)
    else if (!accounts) clearSessionCookie(reply, config)
    return { ok: true }
  })
}
