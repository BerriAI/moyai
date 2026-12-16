import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { z } from "zod"
import type { AuthUser } from "./auth/auth.js"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "./config.js"
import { MemoryStore, type Store } from "./db/store.js"
import { SecretBox } from "./workspace/messages.js"

const slug = z.string().regex(/^[a-zA-Z0-9-]+$/)
const identifier = z.number().int().positive()
const AppSchema = z.object({
  id: identifier,
  slug,
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  pem: z.string().min(1),
  webhook_secret: z.string().nullable(),
})
const OAuthTokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: identifier.optional(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: identifier.optional(),
})
const OAuthUserSchema = z.object({ login: z.string().min(1) })
const StateSchema = z.object({
  kind: z.enum(["manifest", "install", "link", "verify-install"]),
  userId: z.string(),
  origin: z.string(),
  exp: z.number(),
  installationId: identifier.optional(),
})

type State = z.infer<typeof StateSchema>
type GitHubApp = z.infer<typeof AppSchema>
export type AppKey = { id: string; slug: string; pem: string }
type OAuthClient = { id: string; secret: string }
export type Install = { id: number; organization: string }
type AppSettings = { app: GitHubApp; installations: Install[]; ownerId?: string }
type Link = { clientId: string; login: string; token: string; expires?: number; refreshToken?: string; refreshExpires?: number }

const appKey = "workspace:github:app"
const developmentSecret = randomBytes(32).toString("base64url")
const linkKey = (userId: string) => `workspace:github:link:${userId}`
const api = "https://api.github.com"
const oauth = "https://github.com/login/oauth"
const callbackPath = "/api/github/oauth/callback"

export class GitHubAccessError extends Error {
  constructor(message: string, readonly statusCode = 502) {
    super(message)
  }
}

export class GitHubConnections {
  private readonly secret: string
  private readonly box: SecretBox

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly fetcher: typeof fetch,
    private readonly now: () => number,
  ) {
    this.secret = this.config.sessionSecret !== DEFAULT_SESSION_SECRET && this.config.sessionSecret.length >= 32
      ? this.config.sessionSecret
      : this.config.authMode === "proxy" ? this.config.authProxySecret ?? ""
      : this.config.authMode === "dev" && this.store instanceof MemoryStore ? developmentSecret : ""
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

  get overrideConfigured(): boolean {
    return Boolean(this.legacyApp || this.legacyClient)
  }

  private requireSecret(): void {
    if (!this.secret) {
      throw new GitHubAccessError("GitHub credentials require a secure deployment session secret.", 503)
    }
  }

  canManage(userId: string | undefined, admin: boolean, settings: AppSettings | null): boolean {
    return Boolean(userId && (admin || (settings
      ? settings.ownerId === userId
      : this.config.authMode === "accounts" && !this.overrideConfigured)))
  }

  private assertCanManage(user: AuthUser, settings: AppSettings | null): void {
    if (!this.canManage(user.id, user.role === "admin", settings)) {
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

  async manifest(user: AuthUser, origin: string, organization?: string): Promise<{ action: string; manifest: string }> {
    const settings = await this.settings()
    this.assertCanManage(user, settings)
    if (this.overrideConfigured || settings) throw new GitHubAccessError("A GitHub App is already configured.", 409)
    if (organization && !slug.safeParse(organization).success) throw new GitHubAccessError("Enter a valid GitHub organization name.", 400)
    const action = new URL(organization ? `/organizations/${encodeURIComponent(organization)}/settings/apps/new` : "/settings/apps/new", "https://github.com")
    action.searchParams.set("state", this.signState(user, origin, "manifest"))
    return {
      action: action.toString(),
      manifest: JSON.stringify({
        name: `Moyai ${randomBytes(4).toString("hex")}`,
        url: origin,
        callback_urls: [new URL(callbackPath, origin).href],
        setup_url: new URL("/api/github/install/callback", origin).href,
        redirect_url: new URL("/api/github/manifest/callback", origin).href,
        public: true,
        default_permissions: { metadata: "read", contents: "write", pull_requests: "write" },
      }),
    }
  }

  async convertManifest(code: string, state: string | undefined, user: AuthUser, origin: string): Promise<string> {
    this.state(state, user, origin, ["manifest"])
    if (this.overrideConfigured) throw new GitHubAccessError("A GitHub App is already configured.", 409)
    await this.store.updateGatewayGrant(appKey, async raw => {
      const settings = this.decode<AppSettings>(appKey, raw)
      this.assertCanManage(user, settings)
      if (settings) throw new GitHubAccessError("A GitHub App is already configured.", 409)
      const app = await this.request(`${api}/app-manifests/${encodeURIComponent(code)}/conversions`, AppSchema, {
        method: "POST", body: "{}",
      })
      return this.box.seal(appKey, { app, installations: [], ownerId: user.id } satisfies AppSettings)
    })
    return this.installUrl(user, origin)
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
    const key = linkKey(user.id)
    await this.store.updateGatewayGrant(key, async () => this.box.seal(key, this.linkFrom(client.id, profile.login, response)))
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
    if (!existing.expires || existing.expires > this.now() + 30_000) return existing
    const key = linkKey(userId)
    let result: Link | null = null
    await this.store.updateGatewayGrant(key, async raw => {
      const current = this.decode<Link>(key, raw)
      if (!current || current.clientId !== client.id) return raw
      if (!current.expires || current.expires > this.now() + 30_000) {
        result = current
        return raw
      }
      if (!current.refreshToken || (current.refreshExpires && current.refreshExpires <= this.now())) return null
      try {
        result = this.linkFrom(client.id, current.login, await this.exchange(client, {
          grant_type: "refresh_token", refresh_token: current.refreshToken,
        }))
        return this.box.seal(key, result)
      } catch (error) {
        if (error instanceof GitHubAccessError && error.statusCode === 401) return null
        throw error
      }
    })
    return result
  }

  async disconnect(userId: string): Promise<void> {
    await this.store.updateGatewayGrant(linkKey(userId), async () => null)
  }

  private linkFrom(clientId: string, login: string, response: z.infer<typeof OAuthTokenSchema>): Link {
    return {
      clientId, login, token: response.access_token, refreshToken: response.refresh_token,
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
    let response: Response
    let raw: unknown
    try {
      response = await this.fetcher(url, {
        ...init, redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": "Moyai", ...init.headers },
      })
      raw = await response.json()
    } catch {
      throw new GitHubAccessError("GitHub could not be reached or returned an unreadable response. Try again shortly.")
    }
    if (refresh && z.object({ error: z.enum(["bad_refresh_token", "expired_token", "invalid_grant"]) }).safeParse(raw).success) {
      throw new GitHubAccessError("Your GitHub account authorization expired. Connect it again.", 401)
    }
    const parsed = schema.safeParse(raw)
    if (!response.ok || !parsed.success) throw new GitHubAccessError("GitHub could not complete authorization. Please try connecting again.")
    return parsed.data
  }
}
