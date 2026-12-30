import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  generateKeyPairSync, hkdfSync, randomBytes, sign,
} from "node:crypto"
import { z } from "zod"
import type { AuthUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { GatewayAppOptions } from "./app-options.js"
import { gatewayRoot, loopback, signInEndpoint } from "./url.js"
import { SubjectIndex } from "./subject-index.js"
import { withUpstreamRequest, type UpstreamRequestHook } from "./upstream.js"

const FLOW_SECONDS = 600
export const SESSION_SECONDS = 7 * 86400
const random = () => randomBytes(32).toString("base64url")
const digest = (value: string) => createHash("sha256").update(value).digest("base64url")

const Registration = z.object({
  gateway: z.string(), callback: z.string(), issuer: z.string(), authorize: z.string(),
  client_id: z.string().min(1).max(16384),
})
type Registration = z.infer<typeof Registration>
interface Flow {
  clientId: string
  state: string
  verifier: string
  expires: number
}
const Token = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1),
  token_type: z.enum(["DPoP", "Bearer"]), expires_in: z.number().int().positive(),
  user_id: z.string().min(1).max(255), team_id: z.string().min(1).nullish(),
  user_alias: z.string().nullish(), user_email: z.string().nullish(), user_role: z.string().nullish(),
})
export interface BrowserRevision {
  revision: string
  expires: number
}

export interface GrantIdentity {
  user: AuthUser
  revision: string
  senderRevision?: string
  /** Revisions of earlier sign-ins whose browser sessions stay signed in until their own deadline. */
  browserRevisions?: BrowserRevision[]
  /** Browser session deadline. Zero means the browser signed out. */
  expires: number
  /** When this account last completed an interactive sign-in. */
  signedInAt?: number
}

export type ParkReason = "rejected" | "interrupted" | "expired"

/** Why gateway work for an account is blocked, for a sign-in prompt that explains itself. */
export interface GrantStatus {
  active: boolean
  signedInAt?: number
  parkedAt?: number
  reason?: ParkReason
}

/** An account whose credentials were refused upstream. Only the identity is kept, never the credentials. */
export interface ParkedGrant extends GrantIdentity {
  awaitingSignIn: true
  parkedAt?: number
  parkReason?: ParkReason
}

/** How many earlier sign-ins keep their browser sessions; explicit logout ends them all. */
export const MAX_BROWSER_SESSIONS = 10

/** Earlier sign-ins stay signed in only while a browser session is still open, never after logout. */
export function carryBrowserRevisions(
  previous: GrantIdentity,
  excludeRevision?: string,
  now = Date.now(),
): BrowserRevision[] | undefined {
  if (previous.expires <= now) return undefined
  const entries: BrowserRevision[] = [
    { revision: previous.revision, expires: previous.expires },
    ...(previous.browserRevisions ?? []),
  ]
  const retained = entries
    .filter(entry => entry.expires > now && entry.revision !== excludeRevision)
    .slice(0, MAX_BROWSER_SESSIONS)
  return retained.length > 0 ? retained : undefined
}

function matchesBrowserSession(grant: GrantIdentity, revision: string, now = Date.now()): boolean {
  if (grant.expires <= now) return false
  if (revision === grant.revision) return true
  return Boolean(grant.browserRevisions?.some(entry => entry.revision === revision && entry.expires > now))
}

type SavedGrant = Grant | ParkedGrant

interface Grant extends GrantIdentity {
  awaitingSignIn?: false
  privateKey: string
  clientId: string
  accessToken: string
  refreshToken: string
  bound: boolean
  renewAt: number
  /** Set before the single-use refresh token is spent, so a replay after a crash reads as an interrupted refresh. */
  refreshingAt?: number
}
export interface LoginRef { userId: string; revision: string }

export type AccountScope = "sender" | "task" | "queue"

// Browser authentication always checks the session deadline. A linked sender
// or sealed run carries a revision. Scheduled and delegated tasks have their
// own server-side admission checks before a runner credential is issued.
export function matchesGrant(
  grant: GrantIdentity, userId: string, revision?: string, scope?: AccountScope | "browser" | "binding",
) {
  if (!grant.user.subject || grant.user.id !== userId) return false
  if (scope === "browser") return !!revision && matchesBrowserSession(grant, revision)
  if (revision === undefined) return scope === "task" || (scope !== "binding" && grant.expires > Date.now())
  const expected = scope === "sender" || scope === "binding" ? grant.senderRevision ?? grant.revision : grant.revision
  return !!revision && revision === expected
}

export async function endBrowserSession(
  store: Store,
  login: Pick<DelegatedGatewayLogin, "open" | "seal">,
  prefix: "grant" | "oidc-grant",
  cookie?: string,
  exceptCookie?: string,
) {
  const ref = login.open<LoginRef>("session", cookie)
  if (!ref?.revision) return
  const except = exceptCookie ? login.open<LoginRef>("session", exceptCookie) : null
  if (except && except.userId === ref.userId) return
  const purpose = `${prefix}:${ref.userId}`
  await store.updateGatewayGrant(ref.userId, async encrypted => {
    const saved = login.open<GrantIdentity>(purpose, encrypted)
    if (!saved || !matchesBrowserSession(saved, ref.revision) || !saved.expires) return encrypted
    return login.seal(purpose, { ...saved, expires: 0, browserRevisions: undefined })
  })
}

export interface SessionLogin {
  readonly skillsHubUrl?: string
  /** Browser-facing gateway UI root, for deep links such as the usage dashboard. */
  readonly gatewayUiRoot?: string
  readonly publicUrl: string
  readonly sessionCookie: string
  readonly startPath: string
  readonly callbackPath: string
  begin(): Promise<{ url: string; flow: string; maxAge: number }>
  finish(cookie: string | undefined, state: unknown, code: unknown, previousSession?: string): Promise<string>
  identify(cookie?: string): Promise<AuthUser>
  logout(cookie?: string, exceptSession?: string): Promise<void>
  revokeGrant(cookie: string): Promise<void>
}

export interface DelegatedGatewayLogin extends SessionLogin {
  readonly mcpDashboardUrl?: string
  readonly mcpConnectUrl?: string
  /** Send with the user's own grant only. Shared credentials are never eligible. */
  connectorRequest?(userId: string, path: string, init?: RequestInit, revision?: string): Promise<Response>
  readonly gatewayUiRoot?: string
  seal(purpose: string, value: object): string
  open<T>(purpose: string, sealed?: string | null): T | null
  account(userId: string, expectedRevision?: string, scope?: AccountScope): Promise<{ user: AuthUser; revision: string; senderRevision?: string; runRevision?: string; queuedRevision?: string }>
  /** Resolve a sealed, active run's OIDC session. Null means waiting for a fresh sign-in. */
  resolveRunRevision?(userId: string, runRevision: string): Promise<string | null>
  /** Return the request identity only when the current grant needs no renewal. */
  freshRequestIdentity?(userId: string, revision: string): Promise<AuthUser | undefined>
  /** Check without renewal. "binding" checks only the sender identity, never permission to work. */
  hasActiveGrant(userId: string, expectedRevision?: string, scope?: "sender" | "binding"): Promise<boolean>
  /** Why this account cannot work right now, for a sign-in prompt that explains itself. */
  grantStatus?(userId: string): Promise<GrantStatus | undefined>
  /** The person's most recent usable sign-in, which may live under a different team-scoped account. */
  accountForSubject?(subject: string): Promise<{ user: AuthUser; revision: string; senderRevision?: string } | undefined>
  request(userId: string, path: string, init?: RequestInit, revision?: string, onUpstreamRequest?: UpstreamRequestHook): Promise<Response>
  /** Whether the gateway itself keeps this login off its key, team and user management routes. */
  routeLimited?(userId: string, revision?: string): Promise<boolean>
  /**
   * Tells whether a gateway user id is this signed-in account. Undefined when requests are not
   * sent with the person's own gateway sign-in, so authorship on the gateway says nothing about them.
   */
  gatewayUserMatcher?(user: AuthUser): Promise<((gatewayUserId: string) => boolean) | undefined>
}

export class RenewalUnavailable extends Error {
  statusCode = 503
  constructor() { super("OIDC token renewal is temporarily unavailable.") }
}

export class SignInRequired extends Error {
  statusCode = 401
  constructor(message = "Sign in to LiteLLM Gateway again.") { super(message) }
}

class RefreshRejected extends SignInRequired {}

export function dpopProof(pem: string, method: string, url: string, token?: string): string {
  const key = createPrivateKey(pem)
  const jwk = createPublicKey(key).export({ format: "jwk" })
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const header = encode({ typ: "dpop+jwt", alg: "ES256", jwk })
  const claims = encode({
    jti: random(), iat: Math.floor(Date.now() / 1000), htm: method, htu: url,
    ...(token ? { ath: digest(token) } : {}),
  })
  const input = `${header}.${claims}`
  const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" })
  return `${input}.${signature.toString("base64url")}`
}

/** LiteLLM's hosted authorization-code client. Only the control plane opens grants. */
export class GatewayLogin implements DelegatedGatewayLogin {
  readonly root: string
  readonly publicUrl: string
  readonly sessionCookie: string
  readonly startPath = "/api/auth/litellm/start"
  readonly callbackPath = "/auth/litellm/callback"
  private readonly callback: string
  private readonly sessionSecret: string
  private issuer: string
  private key: Buffer
  private readonly configured?: Registration
  private readonly subjects: SubjectIndex
  private cached?: { registration: Registration; until: number }

  constructor(config: AppConfig, private readonly store: Store, private readonly options?: GatewayAppOptions) {
    if (config.sessionSecret.trim().length < 32) throw new Error("LiteLLM sign-in requires MOYAI_SESSION_SECRET with at least 32 characters.")
    this.sessionSecret = config.sessionSecret
    this.publicUrl = signInEndpoint(config.publicUrl, "MOYAI_PUBLIC_URL")
    this.sessionCookie = this.publicUrl.startsWith("https:") ? "__Host-moyai_session" : "moyai_session"
    this.callback = `${this.publicUrl}/auth/litellm/callback`
    this.root = gatewayRoot(config.litellmApiBase, "LITELLM_API_URL")
    let issuer = this.root
    if (config.gatewayLoginRegistration) {
      const registration = Registration.parse(JSON.parse(config.gatewayLoginRegistration))
      issuer = signInEndpoint(registration.issuer, "LiteLLM issuer")
      if (registration.gateway !== this.root || registration.callback !== this.callback
        || registration.authorize !== `${issuer}/authorize`) {
        throw new Error("The LiteLLM registration must match this gateway and Moyai callback.")
      }
      this.configured = registration
    }
    this.issuer = issuer
    this.key = this.deriveKey(issuer)
    this.subjects = new SubjectIndex(store, this)
    this.syncRegistration(options?.snapshot().gatewayLoginRegistration)
    options?.onChange(effective => this.syncRegistration(effective.gatewayLoginRegistration))
  }

  private deriveKey(issuer: string): Buffer {
    return Buffer.from(hkdfSync("sha256", this.sessionSecret, "moyai-gateway-v2", JSON.stringify([this.root, issuer, this.callback]), 32))
  }

  private setIssuer(issuer: string): void {
    if (issuer === this.issuer) return
    this.issuer = issuer
    this.key = this.deriveKey(issuer)
  }

  private syncRegistration(raw?: string): void {
    if (!raw) {
      this.setIssuer(this.root)
      return
    }
    try {
      const registration = Registration.parse(JSON.parse(raw))
      const issuer = signInEndpoint(registration.issuer, "LiteLLM issuer")
      if (registration.gateway === this.root && registration.callback === this.callback
        && registration.authorize === `${issuer}/authorize`) {
        this.setIssuer(issuer)
      }
    } catch {
      // Ignore invalid stored registration here; registration() will surface the error on sign-in.
    }
  }

  seal(purpose: string, value: object): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", this.key, iv)
    cipher.setAAD(Buffer.from(purpose))
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url")
  }

  open<T>(purpose: string, sealed?: string | null): T | null {
    if (!sealed) return null
    try {
      const data = Buffer.from(sealed, "base64url")
      const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12))
      decipher.setAAD(Buffer.from(purpose))
      decipher.setAuthTag(data.subarray(12, 28))
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString()) as T
    } catch {
      return null
    }
  }

  private async openFresh<T>(purpose: string, sealed?: string | null): Promise<T | null> {
    const opened = this.open<T>(purpose, sealed)
    if (opened || !sealed || !this.options) return opened
    const effective = await this.options.load().catch(() => null)
    if (!effective) return null
    this.syncRegistration(effective.gatewayLoginRegistration)
    return this.open<T>(purpose, sealed)
  }

  // Use the browser-facing issuer, which can differ from the API address.
  get skillsHubUrl() { return this.issuer + "/ui/skills" }
  get mcpDashboardUrl() { return this.issuer + "/ui/mcp-servers" }
  get mcpConnectUrl() { return this.issuer + "/ui/connect" }
  get gatewayUiRoot() { return this.issuer }

  private async registration(): Promise<Registration> {
    if (this.options) {
      const saved = await this.options.loginRegistration()
      if (saved) {
        const registration = Registration.parse(JSON.parse(saved))
        const issuer = signInEndpoint(registration.issuer, "LiteLLM issuer")
        if (registration.gateway !== this.root || registration.callback !== this.callback
          || registration.authorize !== `${issuer}/authorize`) {
          throw new Error("The LiteLLM registration must match this gateway and Moyai callback.")
        }
        this.setIssuer(issuer)
        return registration
      }
      this.setIssuer(this.root)
    } else if (this.configured) {
      return this.configured
    }
    if (this.cached && this.cached.until > Date.now()) return this.cached.registration
    const discovery = await fetch(`${this.root}/.well-known/litellm-cli-auth`, {
      redirect: "error", signal: AbortSignal.timeout(10000),
    })
    if (!discovery.ok) throw new Error("Gateway discovery failed")
    const metadata = z.object({
      issuer: z.string(), resource: z.string(), authorization_endpoint: z.string(),
      dpop_signing_alg_values_supported: z.array(z.string()), code_challenge_methods_supported: z.array(z.string()),
    }).parse(await discovery.json())
    if (metadata.issuer !== this.issuer || metadata.resource !== this.issuer
      || metadata.authorization_endpoint !== `${this.issuer}/authorize`
      || !metadata.dpop_signing_alg_values_supported.includes("ES256")
      || !metadata.code_challenge_methods_supported.includes("S256")) {
      throw new Error("Incompatible LiteLLM sign-in metadata")
    }
    const response = await fetch(`${this.root}/register`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [this.callback] }), redirect: "error", signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw new Error("Gateway registration failed")
    const registration = Registration.parse({
      gateway: this.root, callback: this.callback, issuer: this.issuer,
      authorize: metadata.authorization_endpoint, client_id: z.object({ client_id: z.string() }).parse(await response.json()).client_id,
    })
    this.cached = { registration, until: Date.now() + 300000 }
    return registration
  }

  async begin() {
    const registration = await this.registration()
    const state = random()
    const verifier = random()
    const flow = this.seal("flow", { state, verifier, clientId: registration.client_id, expires: Date.now() + FLOW_SECONDS * 1000 })
    if (flow.length > 3800) throw new Error("LiteLLM registration too large for sign-in")
    const params = new URLSearchParams({
      response_type: "code", client_id: registration.client_id, redirect_uri: this.callback, state,
      code_challenge: digest(verifier), code_challenge_method: "S256", resource: this.issuer,
    })
    return { url: `${registration.authorize}?${params}`, flow, maxAge: FLOW_SECONDS }
  }

  private async exchange(clientId: string, privateKey: string, params: Record<string, string>) {
    const response = await fetch(`${this.root}/token`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { DPoP: dpopProof(privateKey, "POST", `${this.issuer}/token`) },
      body: new URLSearchParams({ ...params, client_id: clientId, resource: this.issuer }),
    })
    if (!response.ok) {
      if (response.status === 400 || response.status === 401) {
        const { error } = z.object({ error: z.string() }).parse(await response.json())
        if (error === "invalid_grant" || error === "invalid_token") throw new RefreshRejected()
      }
      throw new Error("LiteLLM token exchange failed")
    }
    const token = Token.parse(await response.json())
    const teamId = token.team_id ?? null
    // Team-scoped identities prevent an old automation from spending on a newly selected team.
    const user: AuthUser = {
      id: `litellm-${digest(JSON.stringify([this.issuer, token.user_id, teamId]))}`,
      email: token.user_email ?? "", name: (token.user_alias?.trim() || token.user_email || token.user_id).slice(0, 160),
      // The gateway's user records are admin-managed; their emails are assigned, not self-chosen.
      emailVerified: Boolean(token.user_email),
      teamId, role: token.user_role === "proxy_admin" ? "admin" : "member",
      subject: this.subject(token.user_id),
    }
    const bound = token.token_type === "DPoP"
    if (!bound && !loopback(new URL(this.callback))) throw new SignInRequired()
    return {
      user, bound, accessToken: token.access_token, refreshToken: token.refresh_token,
      renewAt: Date.now() + (token.expires_in - Math.min(60, token.expires_in / 2)) * 1000,
    }
  }

  async finish(cookie: string | undefined, state: unknown, code: unknown, previousSession?: string): Promise<string> {
    const flow = await this.openFresh<Flow>("flow", cookie)
    if (!flow || flow.expires <= Date.now() || state !== flow.state || typeof code !== "string" || !code || code.length > 4096) {
      throw new SignInRequired()
    }
    const privateKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString()
    const clientId = flow.clientId
    const token = await this.exchange(clientId, privateKey, {
      grant_type: "authorization_code", redirect_uri: this.callback, code, code_verifier: flow.verifier,
    })
    const revision = random()
    const userId = token.user.id
    const replaced = previousSession ? this.open<LoginRef>("session", previousSession) : null
    const excludeRevision = replaced?.userId === userId ? replaced.revision : undefined
    const grant: Grant = { ...token, privateKey, clientId, revision, expires: Date.now() + SESSION_SECONDS * 1000, signedInAt: Date.now() }
    let previous: SavedGrant | null = null
    await this.store.updateGatewayGrant(userId, async (current) => {
      previous = this.open<SavedGrant>(`grant:${userId}`, current)
      if (previous?.user.subject && previous.user.subject === grant.user.subject
          && previous.user.id === userId && previous.user.teamId === grant.user.teamId) {
        grant.senderRevision = previous.senderRevision ?? previous.revision
        grant.browserRevisions = carryBrowserRevisions(previous, excludeRevision)
      }
      return this.seal(`grant:${userId}`, grant)
    })
    const prev = previous as SavedGrant | null
    if (prev && !prev.awaitingSignIn && prev.refreshToken !== grant.refreshToken) await this.revoke(prev)
    await this.subjects.save(grant.user)
    return this.seal("session", { userId, revision })
  }

  private async grant(userId: string, revision?: string, scope?: AccountScope | "browser"): Promise<Grant> {
    const purpose = `grant:${userId}`
    const current = await this.openFresh<SavedGrant>(purpose, await this.store.getGatewayGrant(userId))
    if (!current || !matchesGrant(current, userId, revision, scope) || current.awaitingSignIn) throw new SignInRequired()
    if (current.renewAt > Date.now()) return current
    const firstAttempt = await this.claimRefresh(userId, current)
    let refreshed: Grant | null = null
    await this.store.updateGatewayGrant(userId, async (encrypted) => {
      const saved = this.open<SavedGrant>(purpose, encrypted)
      if (!saved || saved.revision !== current.revision || !matchesGrant(saved, userId, revision, scope) || saved.awaitingSignIn) return encrypted
      if (saved.renewAt > Date.now()) {
        refreshed = saved
        return encrypted
      }
      try {
        const token = await this.exchange(saved.clientId, saved.privateKey, {
          grant_type: "refresh_token", refresh_token: saved.refreshToken,
        })
        if (token.user.id !== userId || (saved.bound && !token.bound)) return null
        refreshed = { ...saved, ...token, refreshingAt: undefined }
        return this.seal(purpose, refreshed)
      } catch (error) {
        if (error instanceof RefreshRejected) return this.park(saved, firstAttempt)
        if (error instanceof SignInRequired) return null
        throw new Error("LiteLLM Gateway renewal is temporarily unavailable.")
      }
    })
    if (!refreshed) throw new SignInRequired()
    return refreshed
  }

  /**
   * Commits the renewal attempt before the single-use refresh token is spent,
   * so a replay after a crashed commit reads as an interrupted refresh rather
   * than a revoked account. Returns whether this is the first attempt; the
   * exchange itself still runs serialized under the grant lock.
   */
  private async claimRefresh(userId: string, current: Grant): Promise<boolean> {
    const purpose = `grant:${userId}`
    let firstAttempt = false
    await this.store.updateGatewayGrant(userId, async (encrypted) => {
      const saved = this.open<SavedGrant>(purpose, encrypted)
      if (!saved || saved.awaitingSignIn || saved.revision !== current.revision || saved.renewAt > Date.now()) return encrypted
      firstAttempt = !saved.refreshingAt
      return firstAttempt ? this.seal(purpose, { ...saved, refreshingAt: Date.now() }) : encrypted
    })
    return firstAttempt
  }

  /** Retains only the identity needed to resume the sender, plus when and why work stopped. */
  private park(saved: Grant, firstAttempt: boolean): string {
    const { user, revision, senderRevision, signedInAt } = saved
    return this.seal(`grant:${user.id}`, {
      user, revision, senderRevision, signedInAt, expires: 0, awaitingSignIn: true,
      parkedAt: Date.now(), parkReason: firstAttempt ? "rejected" : "interrupted",
    } satisfies ParkedGrant)
  }

  async grantStatus(userId: string): Promise<GrantStatus | undefined> {
    const saved = await this.openFresh<SavedGrant>(`grant:${userId}`, await this.store.getGatewayGrant(userId))
    if (!saved) return
    if (saved.awaitingSignIn) return { active: false, signedInAt: saved.signedInAt, parkedAt: saved.parkedAt, reason: saved.parkReason ?? "rejected" }
    return { active: true, signedInAt: saved.signedInAt }
  }

  async accountForSubject(subject: string) {
    let userId = await this.subjects.resolve(subject)
    if (!userId && this.options) {
      const effective = await this.options.load().catch(() => null)
      if (effective) {
        this.syncRegistration(effective.gatewayLoginRegistration)
        userId = await this.subjects.resolve(subject)
      }
    }
    if (!userId) return
    const saved = await this.openFresh<SavedGrant>(`grant:${userId}`, await this.store.getGatewayGrant(userId))
    if (!saved || saved.user.subject !== subject || saved.awaitingSignIn) return
    return this.account(userId, saved.senderRevision ?? saved.revision, "sender")
  }

  async identify(cookie?: string): Promise<AuthUser> {
    const ref = await this.openFresh<LoginRef>("session", cookie)
    if (!ref) throw new SignInRequired()
    return (await this.grant(ref.userId, ref.revision, "browser")).user
  }

  async account(userId: string, expectedRevision?: string, scope?: AccountScope) {
    const { user, revision, senderRevision } = await this.grant(userId, expectedRevision, scope)
    return { user, revision, ...(scope === "sender" && { senderRevision: senderRevision ?? revision }) }
  }

  async hasActiveGrant(userId: string, expectedRevision?: string, scope?: "sender" | "binding"): Promise<boolean> {
    const current = await this.openFresh<SavedGrant>(`grant:${userId}`, await this.store.getGatewayGrant(userId))
    return Boolean(current && matchesGrant(current, userId, expectedRevision, scope) &&
      (scope === "binding" || !current.awaitingSignIn))
  }

  async freshRequestIdentity(userId: string, revision: string): Promise<AuthUser | undefined> {
    const current = await this.openFresh<SavedGrant>(`grant:${userId}`, await this.store.getGatewayGrant(userId))
    if (current && matchesGrant(current, userId, revision) && !current.awaitingSignIn && current.renewAt > Date.now()) {
      return current.user
    }
  }

  async request(userId: string, path: string, init: RequestInit = {}, revision?: string, onUpstreamRequest?: UpstreamRequestHook) {
    const grant = await this.grant(userId, revision)
    const headers = new Headers(init.headers)
    const token = grant.accessToken
    headers.set("authorization", `${grant.bound ? "DPoP" : "Bearer"} ${token}`)
    if (grant.bound) headers.set("dpop", dpopProof(grant.privateKey, init.method ?? "GET", this.issuer + path.split("?")[0], token))
    return withUpstreamRequest(signal => fetch(this.root + path, { ...init, headers, signal, redirect: "error" }), init.signal, onUpstreamRequest)
  }

  // LiteLLM limits a DPoP-bound login to inference and skill routes. The bearer
  // login it issues to a loopback callback is the user's full personal key.
  async routeLimited(userId: string, revision?: string) {
    return (await this.grant(userId, revision)).bound
  }

  private subject(gatewayUserId: string) {
    return `litellm-${digest(JSON.stringify([this.issuer, gatewayUserId]))}`
  }

  async gatewayUserMatcher(user: AuthUser) {
    const { subject } = user
    if (!subject?.startsWith("litellm-")) return undefined
    return (gatewayUserId: string) => this.subject(gatewayUserId) === subject
  }

  private async revoke(grant: Grant) {
    await fetch(`${this.root}/revoke`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(4000),
      body: new URLSearchParams({ token: grant.refreshToken, client_id: grant.clientId }),
    }).catch(() => {})
  }

  async logout(cookie?: string, exceptSession?: string) {
    if (cookie) await this.openFresh<LoginRef>("session", cookie)
    return endBrowserSession(this.store, this, "grant", cookie, exceptSession)
  }

  async revokeGrant(cookie: string) {
    const ref = await this.openFresh<LoginRef>("session", cookie)
    if (!ref) return
    let removed: Grant | null = null
    await this.store.updateGatewayGrant(ref.userId, async (encrypted) => {
      const saved = this.open<SavedGrant>(`grant:${ref.userId}`, encrypted)
      if (saved?.revision !== ref.revision) return encrypted
      if (!saved.awaitingSignIn) removed = saved
      return null
    })
    if (removed) await this.revoke(removed)
  }
}
