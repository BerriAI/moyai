import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import type { AuthOptions } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { SESSION_SECONDS, type SessionLogin } from "../gateway/login.js"
import { clearSessionCookie, getRequestUser, setSessionCookie } from "../auth/auth.js"
import { AccountError, directoryId, MIN_PASSWORD_LENGTH, publicUser, type Accounts } from "../auth/accounts.js"
import type { SsoConfiguration } from "../auth/sso.js"
import type { Store } from "../db/store.js"
import { supportsPasswordSkills, type GatewaySettings } from "../gateway/settings.js"
import { ModelPreferenceInput, modelPreferenceKey, StoredModelPreference } from "../session-defaults.js"
import { teamAlias } from "../team-aliases.js"

export const Password = z.string().min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters.`).max(256)
export const Email = z.string().trim().toLowerCase().email().max(254)
export const DisplayName = z.string().trim().min(1).max(160)

const Setup = z.object({ name: DisplayName, email: Email, password: Password })
const SignIn = z.object({ email: z.string().max(254), password: z.string().max(256) })

export interface AuthRouteOptions {
  login?: SessionLogin
  accounts?: Accounts
  sso?: SsoConfiguration
  skillsEnabled?: boolean
  gatewaySettings?: GatewaySettings
  store?: Pick<Store, "getSetting" | "putSettingIfNewer">
}

export function registerAuthRoutes(app: FastifyInstance, config: AppConfig, { login, accounts, sso, skillsEnabled = false, gatewaySettings, store }: AuthRouteOptions = {}): void {
  app.get("/api/health", async () => ({
    status: "ok",
    version: "2.0.0",
    runtimeProfile: config.runtimeProfile,
  }))

  app.get("/api/auth/config", async (): Promise<AuthOptions> => ({
    mode: config.authMode,
    setupRequired: accounts ? await accounts.setupRequired() : false,
    passwordSignIn: Boolean(accounts && config.authMode !== "proxy"),
    ssoSignIn: config.authMode === "litellm" || Boolean(await sso?.login()),
  }))

  app.get("/api/me", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const account = await accounts?.me(user)
    const [gateway, alias, setting] = await Promise.all([
      gatewaySettings?.current(),
      store && teamAlias(store, user.teamId),
      store?.getSetting(modelPreferenceKey(account?.id ?? directoryId(user))),
    ])
    const preference = StoredModelPreference.safeParse(setting?.value).data
    // A password account can also sign in through SSO; capabilities follow the session, not the stored account.
    const signIn = account ? (user.subject ? "sso" as const : account.signIn) : null
    return {
      user,
      directoryId: account?.id ?? null,
      teamAlias: alias ?? null,
      preferredModelId: preference?.modelId,
      modelPreferenceVersion: preference?.version,
      signIn,
      // A service account can supply models and skills without delegating the user's own tools.
      gatewaySignIn: Boolean(user.subject && (config.authMode === "litellm" || gateway?.method === "token-exchange")),
      skillsEnabled: gatewaySettings
        ? Boolean(gateway && (signIn === "sso" || supportsPasswordSkills(gateway)))
        : skillsEnabled,
      skillsHubUrl: gatewaySettings ? (gateway ? gateway.url + "/ui/skills" : undefined) : login?.skillsHubUrl,
    }
  })

  if (store) app.put("/api/me/model-preference", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { accountId, ...preference } = ModelPreferenceInput.parse(request.body)
    const account = await accounts?.me(user)
    const owner = account?.id ?? directoryId(user)
    // A different tab may have switched the browser's sign-in since this page loaded.
    if (accountId !== owner) return reply.status(409).send({ error: "Account changed. Reload to save your model." })
    const key = modelPreferenceKey(owner)
    await store.putSettingIfNewer(key, preference)
    // A higher version tells the browser its pick lost to a clock that runs ahead of its own.
    return { version: StoredModelPreference.parse((await store.getSetting(key))?.value).version }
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
      let session: string
      try {
        session = await login.finish(request.cookies[cookie], state, code)
      } catch {
        return reply.redirect("/?signin=failed", 303)
      }
      try {
        await accounts?.recordSignIn(await login.identify(session))
      } catch (error) {
        await login.revokeGrant(session)
        return reply.redirect(error instanceof AccountError && error.statusCode === 403 ? "/?signin=disabled" : "/?signin=failed", 303)
      }
      await login.logout(request.cookies[login.sessionCookie])
      if (accounts) reply.clearCookie(accounts.cookie, { path: "/", secure: ssoOptions.secure })
      reply.setCookie(login.sessionCookie, session, { ...ssoOptions, maxAge: SESSION_SECONDS })
      return reply.redirect("/", 303)
    })
  }

  app.post("/api/auth/logout", async (request, reply) => {
    if (accounts) reply.clearCookie(accounts.cookie, { path: "/", secure: accounts.cookieOptions.secure })
    if (login) await endSsoSession(request, reply)
    else if (!accounts) clearSessionCookie(reply)
    return { ok: true }
  })
}
