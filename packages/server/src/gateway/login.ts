import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  generateKeyPairSync, hkdfSync, randomBytes, sign,
} from "node:crypto"
import { z } from "zod"
import type { AuthUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { gatewayRoot, loopback, signInEndpoint } from "./url.js"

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
interface Grant {
  user: AuthUser
  revision: string
  senderRevision?: string
  expires: number
  privateKey: string
  clientId: string
  accessToken: string
  refreshToken: string
  bound: boolean
  renewAt: number
}
export interface LoginRef { userId: string; revision: string }

export interface SessionLogin {
  readonly skillsHubUrl?: string
  readonly publicUrl: string
  readonly sessionCookie: string
  readonly startPath: string
  readonly callbackPath: string
  begin(): Promise<{ url: string; flow: string; maxAge: number }>
  finish(cookie: string | undefined, state: unknown, code: unknown): Promise<string>
  identify(cookie?: string): Promise<AuthUser>
  logout(cookie?: string): Promise<void>
}

export interface DelegatedGatewayLogin extends SessionLogin {
  readonly mcpDashboardUrl?: string
  seal(purpose: string, value: object): string
  open<T>(purpose: string, sealed?: string | null): T | null
  account(userId: string, expectedRevision?: string, scope?: "sender"): Promise<{ user: AuthUser; revision: string; senderRevision?: string; runRevision?: string }>
  /** Resolve a sealed, active run's OIDC session. Null means waiting for a fresh sign-in. */
  resolveRunRevision?(userId: string, runRevision: string): Promise<string | null>
  /** Whether a saved sign-in is still valid, without renewing it. */
  hasActiveGrant(userId: string, expectedRevision?: string, scope?: "sender"): Promise<boolean>
  request(userId: string, path: string, init?: RequestInit, revision?: string, onUpstreamRequest?: () => AbortSignal | void): Promise<Response>
}

export class RenewalUnavailable extends Error {
  statusCode = 503
  constructor() { super("OIDC token renewal is temporarily unavailable.") }
}

export class SignInRequired extends Error {
  statusCode = 401
  constructor(message = "Sign in to LiteLLM Gateway again.") { super(message) }
}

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
  private readonly issuer: string
  private readonly key: Buffer
  private readonly configured?: Registration
  private cached?: { registration: Registration; until: number }

  constructor(config: AppConfig, private readonly store: Store) {
    if (config.sessionSecret.trim().length < 32) throw new Error("LiteLLM sign-in requires MOYAI_SESSION_SECRET with at least 32 characters.")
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
    this.key = Buffer.from(hkdfSync("sha256", config.sessionSecret, "moyai-gateway-v2", JSON.stringify([this.root, this.issuer, this.callback]), 32))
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

  // Use the browser-facing issuer, which can differ from the API address.
  get skillsHubUrl() { return this.issuer + "/ui/skills" }
  get mcpDashboardUrl() { return this.issuer + "/ui/mcp-servers" }

  private async registration(): Promise<Registration> {
    if (this.configured) return this.configured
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
      if (response.status === 400) {
        const { error } = z.object({ error: z.string() }).parse(await response.json())
        if (error === "invalid_grant") throw new SignInRequired()
      }
      throw new Error("LiteLLM token exchange failed")
    }
    const token = Token.parse(await response.json())
    const teamId = token.team_id ?? null
    // Team-scoped identities prevent an old automation from spending on a newly selected team.
    const user: AuthUser = {
      id: `litellm-${digest(JSON.stringify([this.issuer, token.user_id, teamId]))}`,
      email: token.user_email ?? "", name: (token.user_alias?.trim() || token.user_email || token.user_id).slice(0, 160),
      teamId, role: token.user_role === "proxy_admin" ? "admin" : "member",
      subject: `litellm-${digest(JSON.stringify([this.issuer, token.user_id]))}`,
    }
    const bound = token.token_type === "DPoP"
    if (!bound && !loopback(new URL(this.callback))) throw new SignInRequired()
    return {
      user, bound, accessToken: token.access_token, refreshToken: token.refresh_token,
      renewAt: Date.now() + (token.expires_in - Math.min(60, token.expires_in / 2)) * 1000,
    }
  }

  async finish(cookie: string | undefined, state: unknown, code: unknown): Promise<string> {
    const flow = this.open<Flow>("flow", cookie)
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
    const grant: Grant = { ...token, privateKey, clientId, revision, expires: Date.now() + SESSION_SECONDS * 1000 }
    let previous: Grant | null = null
    await this.store.updateGatewayGrant(userId, async (current) => {
      previous = this.open<Grant>(`grant:${userId}`, current)
      if (previous?.user.subject && previous.user.subject === grant.user.subject && previous.expires > Date.now()) {
        grant.senderRevision = previous.senderRevision ?? previous.revision
      }
      return this.seal(`grant:${userId}`, grant)
    })
    if (previous) await this.revoke(previous)
    return this.seal("session", { userId, revision })
  }

  private async grant(userId: string, revision?: string, scope?: "sender"): Promise<Grant> {
    const purpose = `grant:${userId}`
    const current = this.open<Grant>(purpose, await this.store.getGatewayGrant(userId))
    if (!current?.user.subject || current.expires <= Date.now() ||
      (revision && (scope === "sender" ? current.senderRevision ?? current.revision : current.revision) !== revision)) throw new SignInRequired()
    if (current.renewAt > Date.now()) return current
    let refreshed: Grant | null = null
    await this.store.updateGatewayGrant(userId, async (encrypted) => {
      const saved = this.open<Grant>(purpose, encrypted)
      if (!saved || saved.revision !== current.revision || saved.expires <= Date.now()) return encrypted
      if (saved.renewAt > Date.now()) {
        refreshed = saved
        return encrypted
      }
      try {
        const token = await this.exchange(saved.clientId, saved.privateKey, {
          grant_type: "refresh_token", refresh_token: saved.refreshToken,
        })
        if (token.user.id !== userId || (saved.bound && !token.bound)) return null
        refreshed = { ...saved, ...token }
        return this.seal(purpose, refreshed)
      } catch (error) {
        if (error instanceof SignInRequired) return null
        throw new Error("LiteLLM Gateway renewal is temporarily unavailable.")
      }
    })
    if (!refreshed) throw new SignInRequired()
    return refreshed
  }

  async identify(cookie?: string): Promise<AuthUser> {
    const ref = this.open<LoginRef>("session", cookie)
    if (!ref) throw new SignInRequired()
    return (await this.grant(ref.userId, ref.revision)).user
  }

  async account(userId: string, expectedRevision?: string, scope?: "sender") {
    const { user, revision, senderRevision } = await this.grant(userId, expectedRevision, scope)
    return { user, revision, ...(scope === "sender" && { senderRevision: senderRevision ?? revision }) }
  }

  async hasActiveGrant(userId: string, expectedRevision?: string, scope?: "sender"): Promise<boolean> {
    const current = this.open<Grant>(`grant:${userId}`, await this.store.getGatewayGrant(userId))
    return Boolean(current?.user.subject && current.expires > Date.now() &&
      (!expectedRevision || (scope === "sender" ? current.senderRevision ?? current.revision : current.revision) === expectedRevision))
  }

  async request(userId: string, path: string, init: RequestInit = {}, revision?: string, onUpstreamRequest?: () => AbortSignal | void) {
    const grant = await this.grant(userId, revision)
    const headers = new Headers(init.headers)
    const token = grant.accessToken
    headers.set("authorization", `${grant.bound ? "DPoP" : "Bearer"} ${token}`)
    if (grant.bound) headers.set("dpop", dpopProof(grant.privateKey, init.method ?? "GET", this.issuer + path.split("?")[0], token))
    const signal = onUpstreamRequest?.() ?? init.signal
    return fetch(this.root + path, { ...init, headers, signal, redirect: "error" })
  }

  private async revoke(grant: Grant) {
    await fetch(`${this.root}/revoke`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(4000),
      body: new URLSearchParams({ token: grant.refreshToken, client_id: grant.clientId }),
    }).catch(() => {})
  }

  async logout(cookie?: string) {
    const ref = this.open<LoginRef>("session", cookie)
    if (!ref) return
    let removed: Grant | null = null
    await this.store.updateGatewayGrant(ref.userId, async (encrypted) => {
      const saved = this.open<Grant>(`grant:${ref.userId}`, encrypted)
      if (saved?.revision !== ref.revision) return encrypted
      removed = saved
      return null
    })
    if (removed) await this.revoke(removed)
  }
}
