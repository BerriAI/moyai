import { createPublicKey, verify as verifySignature, type JsonWebKey, type KeyObject } from "node:crypto"

// Microsoft Bot Framework authentication.
// Inbound: the Bot Connector signs each request with an RS256 JWT whose keys
// are published at a well-known OpenID document.
// Outbound: the bot gets an app token through the client credentials flow.

export const botFrameworkOpenId = "https://login.botframework.com/v1/.well-known/openidconfiguration"
const botFrameworkIssuer = "https://api.botframework.com"
const keyRefreshMs = 24 * 60 * 60_000
const unknownKeyRetryMs = 5 * 60_000
const clockSkewSeconds = 300

export interface TeamsCredentials {
  appId: string
  appPassword: string
  /** Single-tenant bots get tokens from their own tenant. Unset uses the multi-tenant authority. */
  tenantId?: string
}

type Fetch = typeof fetch

interface SigningKey {
  key: KeyObject
  endorsements?: string[]
}

function decodeSegment(segment: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"))
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** Verifies the bearer token the Bot Connector sends with every activity. */
export class TeamsTokenVerifier {
  private keys = new Map<string, SigningKey>()
  private loadedAt = 0
  private attemptedAt = 0
  private loading?: Promise<void>

  constructor(
    private readonly appId: string,
    private readonly options: { fetch?: Fetch; now?: () => number; openIdUrl?: string } = {},
  ) {}

  private now() {
    return this.options.now?.() ?? Date.now()
  }

  /**
   * Returns true only for a token Microsoft signed for this bot. When the
   * token carries a service URL, it must match the activity's, so a replayed
   * token cannot point replies at another host.
   */
  async verify(authorization: string | undefined, activity: { serviceUrl?: unknown; channelId?: unknown }): Promise<boolean> {
    const match = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(authorization ?? "")
    if (!match) return false
    const [, rawHeader, rawPayload, rawSignature] = match
    const header = decodeSegment(rawHeader)
    const payload = decodeSegment(rawPayload)
    if (header?.alg !== "RS256" || typeof header.kid !== "string" || !payload) return false
    const key = await this.key(header.kid)
    if (!key) return false
    // An endorsed key is only valid for its channels, so an activity must name one.
    if (key.endorsements?.length && (typeof activity.channelId !== "string" || !key.endorsements.includes(activity.channelId))) {
      return false
    }
    const signed = verifySignature("RSA-SHA256", Buffer.from(`${rawHeader}.${rawPayload}`), key.key, Buffer.from(rawSignature, "base64url"))
    if (!signed) return false
    const now = this.now() / 1000
    if (payload.iss !== botFrameworkIssuer) return false
    if (Array.isArray(payload.aud) ? !payload.aud.includes(this.appId) : payload.aud !== this.appId) return false
    if (typeof payload.exp !== "number" || payload.exp + clockSkewSeconds < now) return false
    if (typeof payload.nbf === "number" && payload.nbf - clockSkewSeconds > now) return false
    const claimed = payload.serviceurl ?? payload.serviceUrl
    if (claimed !== undefined && claimed !== activity.serviceUrl) return false
    return true
  }

  private async key(kid: string) {
    // A failed refresh keeps the cached keys and waits before trying again, so an
    // outage at Microsoft doesn't put a metadata fetch in front of every webhook.
    // A request that arrives during a load waits for it rather than reading the old cache.
    if (this.loading) await this.loading.catch(() => {})
    const sinceAttempt = this.now() - this.attemptedAt
    const stale = this.now() - this.loadedAt > keyRefreshMs && sinceAttempt > unknownKeyRetryMs
    const unknownRetry = !this.keys.has(kid) && sinceAttempt > unknownKeyRetryMs
    if (stale || unknownRetry) {
      this.loading ??= this.load().finally(() => { this.loading = undefined })
      await this.loading.catch(() => {})
    }
    return this.keys.get(kid)
  }

  private async load() {
    this.attemptedAt = this.now()
    const fetcher = this.options.fetch ?? fetch
    const openId = await fetcher(this.options.openIdUrl ?? botFrameworkOpenId, { signal: AbortSignal.timeout(10_000) })
    if (!openId.ok) throw new Error(`Bot Framework OpenID metadata returned ${openId.status}.`)
    const { jwks_uri: jwksUri } = await openId.json() as { jwks_uri?: unknown }
    if (typeof jwksUri !== "string" || !jwksUri.startsWith("https://")) throw new Error("Bot Framework OpenID metadata has no key set.")
    const response = await fetcher(jwksUri, { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`Bot Framework key set returned ${response.status}.`)
    const { keys } = await response.json() as { keys?: (JsonWebKey & { kid?: string; endorsements?: string[] })[] }
    const next = new Map<string, SigningKey>()
    for (const jwk of keys ?? []) {
      if (typeof jwk.kid !== "string" || jwk.kty !== "RSA") continue
      try {
        next.set(jwk.kid, { key: createPublicKey({ key: jwk, format: "jwk" }), endorsements: jwk.endorsements })
      } catch {
        // Skip a malformed key; the rest of the set is still usable.
      }
    }
    this.keys = next
    this.loadedAt = this.now()
  }
}

/** Fetches and caches the bot's outbound token for the Bot Connector API. */
export class TeamsTokenClient {
  private cached?: { token: string; expiresAt: number }
  private pending?: Promise<string>

  constructor(
    private readonly credentials: TeamsCredentials,
    private readonly options: { fetch?: Fetch; now?: () => number } = {},
  ) {}

  async token(): Promise<string> {
    const now = this.options.now?.() ?? Date.now()
    if (this.cached && this.cached.expiresAt > now) return this.cached.token
    this.pending ??= this.request().finally(() => { this.pending = undefined })
    return this.pending
  }

  private async request() {
    const { appId, appPassword, tenantId } = this.credentials
    const authority = encodeURIComponent(tenantId ?? "botframework.com")
    const response = await (this.options.fetch ?? fetch)(`https://login.microsoftonline.com/${authority}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials", client_id: appId, client_secret: appPassword,
        scope: "https://api.botframework.com/.default",
      }),
      signal: AbortSignal.timeout(10_000),
    })
    // Never include the response body: it can echo request details.
    if (!response.ok) throw new Error(`Microsoft sign-in returned ${response.status} for the Teams bot.`)
    const { access_token: token, expires_in: expiresIn } = await response.json() as { access_token?: unknown; expires_in?: unknown }
    if (typeof token !== "string") throw new Error("Microsoft sign-in returned no token for the Teams bot.")
    const lifetime = typeof expiresIn === "number" ? expiresIn : Number(expiresIn) || 3600
    this.cached = { token, expiresAt: (this.options.now?.() ?? Date.now()) + Math.max(60, lifetime - 300) * 1000 }
    return token
  }
}
