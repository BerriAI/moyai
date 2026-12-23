import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { z } from "zod"
import { isActiveDirectoryUser } from "./auth/accounts.js"
import { usesDirectory, type AuthUser } from "./auth/auth.js"
import { can } from "./auth/roles.js"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "./config.js"
import { MemoryStore, type Store } from "./db/store.js"
import { SecretBox } from "./workspace/messages.js"

const identifier = z.number().int().positive()
const OAuthTokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: identifier.optional(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: identifier.optional(),
})
const OAuthUserSchema = z.object({ login: z.string().min(1) })
const StateSchema = z.object({
  kind: z.enum(["install", "link", "verify-install"]),
  userId: z.string(),
  origin: z.string(),
  exp: z.number(),
  installationId: identifier.optional(),
})

type State = z.infer<typeof StateSchema>
type GitHubApp = { id: number; slug: string; client_id: string; client_secret: string; pem: string }
export type AppKey = { id: string; slug: string; pem: string }
type OAuthClient = { id: string; secret: string }
export type Install = { id: number; organization: string }
type AppSettings = { app: GitHubApp; installations: Install[]; ownerId?: string }
type Link = { clientId: string; login: string; linkId?: string; token: string; expires?: number; refreshToken?: string; refreshExpires?: number }

const appKey = "workspace:github:app"
const webhookKey = "workspace:github:webhook"
const developmentSecret = randomBytes(32).toString("base64url")

export function githubDeploymentSecret(config: AppConfig, store: Store): string {
  return config.sessionSecret !== DEFAULT_SESSION_SECRET && config.sessionSecret.length >= 32
    ? config.sessionSecret
    : config.authMode === "proxy" ? config.authProxySecret ?? ""
    : config.authMode === "dev" && store instanceof MemoryStore ? developmentSecret : ""
}
const linkKey = (userId: string) => `workspace:github:link:${userId}`
const loginKey = (login: string) => `workspace:github:login:${login.toLowerCase()}`
const loginIndexVersion = "workspace:github:login-index:v1"
const api = "https://api.github.com"
const oauth = "https://github.com/login/oauth"
const callbackPath = "/api/github/oauth/callback"

export function needsTokenRefresh(expires: number | undefined, now: number): boolean {
  return expires !== undefined && expires <= now + 30_000
}

export class GitHubAccessError extends Error {
  constructor(message: string, readonly statusCode = 502, readonly reason?: string,
    readonly upstream?: { errorClass: "http" | "timeout" | "transport" | "invalid_response" | "identity_mismatch"; statusCode?: number }) {
    super(message)
  }
}

export class GitHubConnections {
  private readonly secret: string
  private readonly box: SecretBox
  private loginIndexReady?: Promise<void>

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly fetcher: typeof fetch,
    private readonly now: () => number,
  ) {
    this.secret = githubDeploymentSecret(config, store)
    this.box = new SecretBox(this.secret, "moyai-github-v1")
  }

  get legacyApp(): AppKey | null {
    const { githubOrganization, githubAppId, githubAppSlug, githubAppPrivateKey } = this.config
    return githubOrganization?.trim() && githubAppId?.trim() && githubAppSlug?.trim() && githubAppPrivateKey?.trim()
      ? { id: githubAppId.trim(), slug: githubAppSlug.trim(), pem: githubAppPrivateKey.trim() }
      : null
  }

  get legacyClient(): OAuthClient | null {
    const { githubUserAppClientId, githubUserAppClientSecret } = this.config
    return githubUserAppClientId?.trim() && githubUserAppClientSecret?.trim()
      ? { id: githubUserAppClientId.trim(), secret: githubUserAppClientSecret.trim() }
      : null
  }

  private requireSecret(): void {
    if (!this.secret) {
      throw new GitHubAccessError("GitHub credentials require a secure deployment session secret.", 503)
    }
  }

  canManage(userId: string | undefined, admin: boolean, settings: AppSettings | null): boolean {
    return Boolean(userId && (admin || settings?.ownerId === userId))
  }

  private assertCanManage(user: AuthUser, settings: AppSettings | null): void {
    if (!this.canManage(user.id, can(user, "github.manage"), settings)) {
      throw new GitHubAccessError("Only the connection owner or a Moyai administrator can manage GitHub.", 403)
    }
  }

  private decode<T>(key: string, raw: string | null): T | null {
    if (!raw) return null
    this.requireSecret()
    const value = this.box.open<T>(key, raw)
    if (!value) throw new GitHubAccessError("Could not decrypt GitHub settings. Check the deployment session secret.", 503)
    return value
  }

  async settings(): Promise<AppSettings | null> {
    return this.decode<AppSettings>(appKey, await this.store.getGatewayGrant(appKey))
  }

  async webhookSecret(): Promise<string | null> {
    const settings = this.decode<{ secret: string }>(webhookKey, await this.store.getGatewayGrant(webhookKey))
    return settings?.secret ?? null
  }

  async webhookConfigured(): Promise<boolean> {
    try { return Boolean(await this.webhookSecret()) }
    catch (error) {
      if (!(error instanceof GitHubAccessError)) throw error
      return false
    }
  }

  async saveWebhookSecret(secret: string | null): Promise<void> {
    this.requireSecret()
    await this.store.updateGatewayGrant(webhookKey, async () => secret === null ? null : this.box.seal(webhookKey, { secret }))
  }

  async syncInstallations(previous: AppSettings, installations: Install[]): Promise<void> {
    const matchesPrevious = (list: Install[]) => list.length === previous.installations.length &&
      list.every((item, index) => item.id === previous.installations[index]?.id &&
        item.organization === previous.installations[index]?.organization)
    if (matchesPrevious(installations)) return
    await this.store.updateGatewayGrant(appKey, async raw => {
      const settings = this.decode<AppSettings>(appKey, raw)
      if (!settings || settings.app.id !== previous.app.id || settings.app.pem !== previous.app.pem ||
        !matchesPrevious(settings.installations)) return raw
      return this.box.seal(appKey, { ...settings, installations })
    })
  }

  async refreshOrganization(appId: string, previous: Install, organization: string): Promise<void> {
    if (previous.organization === organization) return
    await this.store.updateGatewayGrant(appKey, async raw => {
      const settings = this.decode<AppSettings>(appKey, raw)
      if (!settings || String(settings.app.id) !== appId) return raw
      const installations = settings.installations.map(item =>
        item.id === previous.id && item.organization === previous.organization ? { ...item, organization } : item)
      return this.box.seal(appKey, { ...settings, installations })
    })
  }

  client(settings: AppSettings | null, forInstall = false): OAuthClient | null {
    if (!forInstall && this.legacyClient) return this.legacyClient
    if (this.legacyApp) return this.legacyClient
    return settings ? { id: settings.app.client_id, secret: settings.app.client_secret } : null
  }

  app(settings: AppSettings | null): AppKey | null {
    return this.legacyApp ?? (settings && { id: String(settings.app.id), slug: settings.app.slug, pem: settings.app.pem })
  }

  private signState(user: AuthUser, origin: string, kind: State["kind"], installationId?: number): string {
    this.requireSecret()
    const payload = Buffer.from(JSON.stringify({
      kind, userId: user.id, origin, installationId, exp: this.now() + 30 * 60_000,
      nonce: randomBytes(16).toString("base64url"),
    })).toString("base64url")
    return `${payload}.${this.stateSignature(payload)}`
  }

  private stateSignature(payload: string): string {
    return createHmac("sha256", this.secret).update("moyai-github-state:").update(payload).digest("base64url")
  }

  state(value: string | undefined, user: AuthUser, origin: string, kinds: State["kind"][]): State {
    this.requireSecret()
    const invalid = () => new GitHubAccessError("This GitHub connection request is invalid or expired. Please try again.", 400)
    const [payload, signature, extra] = value?.split(".") ?? []
    if (!payload || !signature || extra !== undefined) throw invalid()
    const expected = Buffer.from(this.stateSignature(payload))
    const actual = Buffer.from(signature)
    if (expected.length !== actual.length || !timingSafeEqual(actual, expected)) throw invalid()
    let state: State
    try {
      state = StateSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString()))
    } catch {
      throw invalid()
    }
    if (state.userId !== user.id || state.origin !== origin || state.exp < this.now() || !kinds.includes(state.kind)) throw invalid()
    return state
  }

  async saveApp(user: AuthUser, loadApp: () => Promise<Pick<AppSettings, "app" | "installations">>): Promise<void> {
    if (!can(user, "github.manage")) throw new GitHubAccessError("Your role does not include configuring GitHub.", 403)
    if (this.legacyApp || this.legacyClient) {
      throw new GitHubAccessError("GitHub credentials are already configured by this deployment.", 409)
    }
    this.requireSecret()
    const { app, installations } = await loadApp()
    await this.store.updateGatewayGrant(appKey, async raw => {
      const settings = this.decode<AppSettings>(appKey, raw)
      if (settings && settings.app.id !== app.id) {
        throw new GitHubAccessError("These credentials belong to a different GitHub App.", 409)
      }
      return this.box.seal(appKey, { ...settings, app, installations } satisfies AppSettings)
    })
  }

  async installUrl(user: AuthUser, origin: string): Promise<string> {
    const settings = await this.settings()
    this.assertCanManage(user, settings)
    const app = this.app(settings)
    if (!app || !this.client(settings, true)) throw new GitHubAccessError("GitHub App installation is not configured.", 400)
    const url = new URL(`/apps/${encodeURIComponent(app.slug)}/installations/new`, "https://github.com")
    url.searchParams.set("state", this.signState(user, origin, "install"))
    return url.href
  }

  async authorizeUrl(user: AuthUser, origin: string, installationId?: number): Promise<string> {
    const settings = await this.settings()
    if (installationId !== undefined) this.assertCanManage(user, settings)
    const client = this.client(settings, installationId !== undefined)
    if (!client) throw new GitHubAccessError("GitHub account linking is not configured.", 400)
    const state = this.signState(user, origin, installationId === undefined ? "link" : "verify-install", installationId)
    const url = new URL(`${oauth}/authorize`)
    url.search = new URLSearchParams({ client_id: client.id, redirect_uri: new URL(callbackPath, origin).href, state }).toString()
    return url.href
  }

  async completeOAuth(code: string, state: State, user: AuthUser, installations: (token: string) => Promise<Install[]>): Promise<boolean> {
    const verifying = state.kind === "verify-install"
    const settings = await this.settings()
    if (verifying) this.assertCanManage(user, settings)
    const client = this.client(settings, verifying)
    if (!client) throw new GitHubAccessError("GitHub account linking is not configured.", 400)
    const response = await this.exchange(client, { code, redirect_uri: new URL(callbackPath, state.origin).href })
    if (verifying) {
      const install = (await installations(response.access_token)).find(item => item.id === state.installationId)
      if (!install) throw new GitHubAccessError("This GitHub account cannot access that app installation.", 403)
      await this.store.updateGatewayGrant(appKey, async raw => {
        const settings = this.decode<AppSettings>(appKey, raw)
        this.assertCanManage(user, settings)
        if (!settings || this.legacyApp || this.client(settings, true)?.id !== client.id) {
          throw new GitHubAccessError("The GitHub App configuration changed. Please try again.", 409)
        }
        return this.box.seal(appKey, { ...settings, installations: [...settings.installations.filter(item => item.id !== install.id), install] })
      })
      return true
    }
    const profile = await this.request(`${api}/user`, OAuthUserSchema, { headers: { authorization: `Bearer ${response.access_token}` } })
    await this.saveLink(user.id, this.linkFrom({
      clientId: client.id, login: profile.login, linkId: randomUUID(),
    }, response))
    return false
  }

  async link(userId: string | undefined, client: OAuthClient | null): Promise<Link | null> {
    if (!userId || !client) return null
    const value = this.decode<Link>(linkKey(userId), await this.store.getGatewayGrant(linkKey(userId)))
    return value?.clientId === client.id ? value : null
  }

  async token(userId: string | undefined, client: OAuthClient | null): Promise<Link | null> {
    const existing = await this.link(userId, client)
    if (!existing || !userId || !client) return null
    if (!needsTokenRefresh(existing.expires, this.now())) return existing
    const key = linkKey(userId)
    let result: Link | null = null
    let expired = false
    let expiredUpstream: GitHubAccessError["upstream"]
    await this.store.updateGatewayGrant(key, async raw => {
      const current = this.decode<Link>(key, raw)
      if (!current || current.clientId !== client.id) return raw
      if (!needsTokenRefresh(current.expires, this.now())) {
        result = current
        return raw
      }
      if (!current.refreshToken || (current.refreshExpires && current.refreshExpires <= this.now())) {
        expired = true
        return raw
      }
      try {
        result = this.linkFrom(current, await this.exchange(client, {
          grant_type: "refresh_token", refresh_token: current.refreshToken,
        }))
        return this.box.seal(key, result)
      } catch (error) {
        if (error instanceof GitHubAccessError && error.statusCode === 401) {
          expired = true
          expiredUpstream = error.upstream
          return this.box.seal(key, { ...current, refreshToken: undefined, refreshExpires: undefined })
        }
        throw error
      }
    })
    if (expired) throw new GitHubAccessError("Your GitHub account authorization expired. Connect it again.", 403, "github_auth_expired", expiredUpstream)
    return result
  }

  async disconnect(userId: string): Promise<void> {
    await this.saveLink(userId, null)
  }

  // Older deployments only stored links by user ID. The grant lock serializes
  // the first scan across replicas and commits its marker with the index.
  private ensureLoginIndex(): Promise<void> {
    return this.loginIndexReady ??= this.store.updateGatewayGrant(loginIndexVersion, async (raw, store) => {
      if (this.box.open(loginIndexVersion, raw)) return raw
      const prefix = linkKey("")
      for (const { key, encrypted } of await store.listGatewayGrants(prefix)) {
        const link = this.box.open<Link>(key, encrypted)
        if (link?.login) await this.updateLoginIndex(store, link.login, key.slice(prefix.length), true)
      }
      return this.box.seal(loginIndexVersion, { ready: true })
    }).catch(error => {
      this.loginIndexReady = undefined
      throw error
    })
  }

  private async saveLink(userId: string, next: Link | null): Promise<void> {
    this.requireSecret()
    await this.ensureLoginIndex()
    const key = linkKey(userId)
    await this.store.updateGatewayGrant(key, async (raw, store) => {
      const previous = this.box.open<Link>(key, raw)?.login.toLowerCase()
      const current = next?.login.toLowerCase()
      // Lock both logins in the same order even when two users swap accounts.
      for (const login of [...new Set([previous, current])].sort()) {
        if (login) await this.updateLoginIndex(store, login, userId, login === current)
      }
      return next && this.box.seal(key, next)
    })
  }

  private async updateLoginIndex(store: Store, login: string, userId: string, add: boolean): Promise<void> {
    const key = loginKey(login)
    await store.updateGatewayGrant(key, async raw => {
      const existing = this.decode<{ userIds: string[] }>(key, raw)?.userIds ?? []
      if (existing.includes(userId) === add) return raw
      const next = add ? [...existing, userId] : existing.filter(id => id !== userId)
      return next.length ? this.box.seal(key, { userIds: next }) : null
    })
  }

  async isRegisteredGitHubLogin(login: string): Promise<boolean> {
    return (await this.usersForLogin(login)).length > 0
  }

  /** Active Moyai users who linked this GitHub login. */
  async usersForLogin(login: string): Promise<string[]> {
    const normalized = login.trim().toLowerCase()
    if (!normalized || !this.secret) return []
    await this.ensureLoginIndex()
    const key = loginKey(normalized)
    let indexed: { userIds: string[] } | null
    try {
      indexed = this.decode<{ userIds: string[] }>(key, await this.store.getGatewayGrant(key))
    } catch {
      return []
    }
    if (!indexed?.userIds?.length) return []
    const client = this.client(await this.settings())
    if (!client) return []
    const users: string[] = []
    for (const userId of indexed.userIds) {
      const activeLink = await this.link(userId, client).catch(() => null)
      if (!activeLink || activeLink.login.toLowerCase() !== normalized) continue
      if (usesDirectory(this.config) && !await isActiveDirectoryUser(this.store, userId)) continue
      users.push(userId)
    }
    return users
  }

  private linkFrom({ clientId, login, linkId }: Pick<Link, "clientId" | "login" | "linkId">, response: z.infer<typeof OAuthTokenSchema>): Link {
    return {
      clientId, login, linkId, token: response.access_token, refreshToken: response.refresh_token,
      expires: response.expires_in ? this.now() + response.expires_in * 1000 : undefined,
      refreshExpires: response.refresh_token_expires_in ? this.now() + response.refresh_token_expires_in * 1000 : undefined,
    }
  }

  private async exchange(client: OAuthClient, params: Record<string, string>) {
    return this.request(`${oauth}/access_token`, OAuthTokenSchema, {
      method: "POST", body: JSON.stringify({ client_id: client.id, client_secret: client.secret, ...params }),
    }, params.grant_type === "refresh_token")
  }

  private async request<T>(url: string, schema: z.ZodType<T>, init: RequestInit, refresh = false): Promise<T> {
    let response: Response | undefined
    let raw: unknown
    try {
      response = await this.fetcher(url, {
        ...init, redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": "Moyai", ...init.headers },
      })
      raw = await response.json()
    } catch (error) {
      const timeout = error instanceof DOMException && error.name === "TimeoutError"
      throw new GitHubAccessError("GitHub could not be reached or returned an unreadable response. Try again shortly.", 502,
        timeout ? "github_timeout" : response ? "invalid_github_response" : "github_transport_error",
        { errorClass: timeout ? "timeout" : response ? "invalid_response" : "transport", statusCode: response?.status })
    }
    if (refresh && z.object({ error: z.enum(["bad_refresh_token", "expired_token", "invalid_grant"]) }).safeParse(raw).success) {
      throw new GitHubAccessError("Your GitHub account authorization expired. Connect it again.", 401, "github_auth_expired",
        { errorClass: "http", statusCode: response.status })
    }
    const parsed = schema.safeParse(raw)
    if (!response.ok || !parsed.success) throw new GitHubAccessError("GitHub could not complete authorization. Please try connecting again.",
      502, "github_oauth_failed", { errorClass: response.ok ? "invalid_response" : "http", statusCode: response.status })
    return parsed.data
  }
}
