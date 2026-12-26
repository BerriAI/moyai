import {
  constants, createCipheriv, createDecipheriv, createHash, createPublicKey,
  hkdfSync, randomBytes, verify, type JsonWebKey,
} from "node:crypto"
import { z } from "zod"
import type { AuthUser } from "./auth.js"
import { TEAM_HEADER, confirmedTeam, gatewayTeams, keepsTeam, pickTeam } from "./team-choice.js"
import type { SavedLoginReader, Store } from "../db/store.js"
import { gatewayBearerExpiry, readGatewayErrorText, sanitizeGatewayError } from "../gateway/errors.js"
import {
  SESSION_SECONDS, SignInRequired, RenewalUnavailable, carryBrowserRevisions, matchesGrant, endBrowserSession,
  type AccountScope, type DelegatedGatewayLogin, type GrantIdentity, type GrantStatus, type LoginRef, type ParkReason,
} from "../gateway/login.js"
import { gatewayRoot, signInEndpoint, stripTrailingSlashes } from "../gateway/url.js"
import { SubjectIndex } from "../gateway/subject-index.js"
import { withUpstreamRequest, type UpstreamRequestHook } from "../gateway/upstream.js"
import { getActiveRecordingSpan } from "../telemetry.js"

// A rejected refresh or an unusable bearer needs a fresh interactive login.
// Failed signature, issuer, subject or team checks invalidate the whole grant.
class ReauthenticationRequired extends SignInRequired {}

const FLOW_SECONDS = 600
const CLOCK_SKEW_SECONDS = 60
const DISCOVERY_TTL_MS = 300_000
const JWKS_TTL_MS = 300_000
const JWKS_MIN_REFRESH_MS = 10_000
const modelRequestPaths = new Set(["/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/messages/count_tokens"])
const geminiModelRequestPath = /^\/v1beta\/models\/[^/:?#]+:streamGenerateContent$/

const random = () => randomBytes(32).toString("base64url")
const digest = (value: string) => createHash("sha256").update(value).digest("base64url")

const OidcDiscoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  jwks_uri: z.string(),
  revocation_endpoint: z.string().optional(),
  scopes_supported: z.array(z.string()).optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  revocation_endpoint_auth_methods_supported: z.array(z.string()).optional(),
})

const OidcTokenResponseSchema = z.object({
  id_token: z.string().min(1).optional(),
  access_token: z.string().min(1).optional(),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().int().positive().optional(),
  token_type: z.string().optional(),
})

const JwksSchema = z.object({
  keys: z.array(z.record(z.unknown())),
})

interface OidcDiscovery {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  jwksUri: string
  revocationEndpoint?: string
  scopesSupported?: string[]
  tokenEndpointAuthMethods?: string[]
  revocationEndpointAuthMethods?: string[]
}

interface OidcFlow {
  state: string
  nonce: string
  verifier: string
  scopes?: string
  /** The team the person asked for, when they switch teams. */
  teamId?: string
  expires: number
}

interface OidcTokenState {
  bearerToken: string
  refreshToken: string | null
  renewAt: number
  rejectedByGateway?: true
}

interface OidcGrant extends GrantIdentity {
  sub: string
  accessSub?: string | null
  accessIss?: string | null
  accessHasTeamClaim?: boolean
  runRevision?: string
  awaitingSignIn?: boolean
  tokens: OidcTokenState | null
  /** Set before a rotating refresh token is spent, so a replay after a crash reads as an interrupted refresh. */
  refreshingAt?: number
  parkedAt?: number
  parkReason?: ParkReason
}

// Retain the identity binding when the provider needs interactive sign-in.
function signInReason(grant: OidcGrant) {
  const { tokens } = grant
  if (grant.awaitingSignIn) return "grant_needs_sign_in"
  if (tokens && !tokens.refreshToken && tokens.renewAt <= Date.now()) return "no_refresh_token"
}

function needsSignIn(grant: OidcGrant): boolean {
  return signInReason(grant) !== undefined
}

function gatewayRejected(tokens: OidcTokenState, rejectedBearer?: string): boolean {
  return tokens.rejectedByGateway === true || (rejectedBearer !== undefined && tokens.bearerToken === rejectedBearer)
}

function needsRenewal(tokens: OidcTokenState, checkGateway: boolean, rejectedBearer?: string): boolean {
  return tokens.renewAt <= Date.now() || (checkGateway && gatewayRejected(tokens, rejectedBearer))
}

type GrantRejection = NonNullable<ReturnType<typeof signInReason>> |
  "grant_missing" | "grant_unusable" | "revision_mismatch" | "revision_mismatch_other_subject" | "refresh_rejected"

function rejectedGrant(reason: GrantRejection) {
  getActiveRecordingSpan()?.setAttribute("moyai.oidc.grant_rejection_reason", reason)
  console.warn("OIDC grant rejected", { reason })
  return new SignInRequired("Sign in with your organization identity provider again.")
}

const QUEUED_REVISION_PREFIX = "oidc-queue:"
type QueuedIdentity = { sub: string; teamId: string | null }

interface VerifiedIdToken {
  sub: string
  email: string | null
  emailVerified: boolean
  name: string | null
  groups: string[]
  exp: number
}

const ALG_SPECS: Record<string, {
  kty: "RSA" | "EC" | "OKP"
  hash: string | null
  padding?: number
  saltLength?: number
  dsaEncoding?: "ieee-p1363"
}> = {
  RS256: { kty: "RSA", hash: "sha256" },
  RS384: { kty: "RSA", hash: "sha384" },
  RS512: { kty: "RSA", hash: "sha512" },
  PS256: { kty: "RSA", hash: "sha256", padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
  PS384: { kty: "RSA", hash: "sha384", padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 },
  PS512: { kty: "RSA", hash: "sha512", padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 },
  ES256: { kty: "EC", hash: "sha256", dsaEncoding: "ieee-p1363" },
  ES384: { kty: "EC", hash: "sha384", dsaEncoding: "ieee-p1363" },
  ES512: { kty: "EC", hash: "sha512", dsaEncoding: "ieee-p1363" },
  EdDSA: { kty: "OKP", hash: null },
}

function isJwtShape(value: string): boolean {
  const parts = value.split(".")
  return parts.length === 3 && parts.every((part) => part.length > 0)
}

function decodeJwtPart<T>(segment: string): T {
  const json = Buffer.from(segment, "base64url").toString("utf8")
  const parsed = JSON.parse(json) as unknown
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SignInRequired("Sign in with your organization identity provider again.")
  }
  return parsed as T
}

function readJwtExp(token: string): number | null {
  if (!isJwtShape(token)) return null
  try {
    const claims = decodeJwtPart<Record<string, unknown>>(token.split(".")[1])
    return typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp : null
  } catch {
    return null
  }
}

function normalizeScopes(raw: string): string {
  const parts = raw.trim().split(/\s+/).filter(Boolean)
  if (!parts.includes("openid")) parts.unshift("openid")
  return parts.join(" ")
}

/** Every group in the claim, sorted so the first one does not depend on the provider's order. */
function claimedGroups(claims: Record<string, unknown>, claimName: string): string[] {
  const value = claims[claimName]
  const groups = (Array.isArray(value) ? value : [value])
    .flatMap(entry => typeof entry === "string" && entry.trim() ? [entry.trim()] : [])
  return [...new Set(groups)].sort()
}

function computeRenewAt(nowMs: number, expiresAtMs: number): number {
  const ttlMs = Math.max(0, expiresAtMs - nowMs)
  return nowMs + Math.max(0, ttlMs - Math.min(60_000, ttlMs / 2))
}

export const DEFAULT_SCOPES = "openid profile email offline_access"
export const DEFAULT_TEAM_CLAIM = "groups"

export interface OidcOptions {
  publicUrl: string
  sessionSecret: string
  issuer: string
  clientId: string
  clientSecret?: string | null
  scopes?: string | null
  teamClaim?: string | null
  audience?: string | null
  litellmApiUrl?: string
  gatewayRevision?: string
  /** Changes whenever the connection is replaced, so sessions from an earlier connection stop opening. */
  connectionId?: string
}

/** OIDC authorization-code client that forwards IdP-issued JWTs directly to LiteLLM. */
export class OidcLogin implements DelegatedGatewayLogin {
  readonly publicUrl: string
  readonly sessionCookie: string
  readonly startPath = "/api/auth/oidc/start"
  readonly callbackPath = "/auth/oidc/callback"
  readonly hasGatewayExchange: boolean
  private readonly callback: string
  private readonly issuer: string
  private readonly clientId: string
  private readonly clientSecret?: string
  private readonly scopes: string
  private readonly teamClaim: string
  private readonly audience?: string
  private readonly gatewayRoot?: string
  private readonly key: Buffer
  private cachedDiscovery?: { metadata: OidcDiscovery; until: number }
  private cachedJwks?: { keys: Record<string, unknown>[]; fetchedAt: number; until: number }
  private resolvedClientAuthMethod?: "client_secret_basic" | "client_secret_post"

  private readonly subjects: SubjectIndex

  constructor(options: OidcOptions, private readonly store: Store) {
    if (options.sessionSecret.trim().length < 32) {
      throw new Error("SSO requires MOYAI_SESSION_SECRET with at least 32 characters.")
    }
    if (!options.clientId.trim()) throw new Error("Enter the client ID from your identity provider.")
    this.publicUrl = signInEndpoint(options.publicUrl, "MOYAI_PUBLIC_URL")
    this.sessionCookie = this.publicUrl.startsWith("https:") ? "__Host-moyai_session" : "moyai_session"
    this.callback = `${this.publicUrl}${this.callbackPath}`
    this.issuer = signInEndpoint(options.issuer.trim(), "Issuer URL")
    this.clientId = options.clientId.trim()
    this.clientSecret = options.clientSecret?.trim() || undefined
    this.scopes = normalizeScopes(options.scopes?.trim() || DEFAULT_SCOPES)
    this.teamClaim = options.teamClaim?.trim() || DEFAULT_TEAM_CLAIM
    this.audience = options.audience?.trim() || undefined

    if (options.litellmApiUrl?.trim()) {
      this.gatewayRoot = gatewayRoot(options.litellmApiUrl, "LITELLM_API_URL", { allowHttp: true })
      this.hasGatewayExchange = true
    } else {
      this.hasGatewayExchange = false
    }

    this.key = Buffer.from(hkdfSync(
      "sha256",
      options.sessionSecret,
      "moyai-oidc-v2",
      JSON.stringify([
        this.issuer, this.clientId, this.callback, this.gatewayRoot ?? "", options.connectionId ?? "",
        ...(options.gatewayRevision ? [options.gatewayRevision] : []),
      ]),
      32,
    ))
    this.subjects = new SubjectIndex(store, this)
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

  /** Confirms the issuer publishes usable OpenID Connect discovery metadata. */
  async check(): Promise<void> {
    await this.discovery()
  }

  private async discovery(): Promise<OidcDiscovery> {
    if (this.cachedDiscovery && this.cachedDiscovery.until > Date.now()) return this.cachedDiscovery.metadata
    const response = await fetch(`${this.issuer}/.well-known/openid-configuration`, {
      redirect: "error", signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw new Error("OIDC discovery failed")
    const parsed = OidcDiscoverySchema.parse(await response.json())
    if (stripTrailingSlashes(parsed.issuer) !== this.issuer) {
      throw new Error("OIDC discovery issuer mismatch")
    }
    if (parsed.code_challenge_methods_supported && !parsed.code_challenge_methods_supported.includes("S256")) {
      throw new Error("OIDC provider does not advertise S256 PKCE")
    }
    const metadata: OidcDiscovery = {
      issuer: this.issuer,
      authorizationEndpoint: signInEndpoint(parsed.authorization_endpoint, "OIDC authorization_endpoint"),
      tokenEndpoint: signInEndpoint(parsed.token_endpoint, "OIDC token_endpoint"),
      jwksUri: signInEndpoint(parsed.jwks_uri, "OIDC jwks_uri"),
      revocationEndpoint: parsed.revocation_endpoint
        ? signInEndpoint(parsed.revocation_endpoint, "OIDC revocation_endpoint")
        : undefined,
      scopesSupported: parsed.scopes_supported,
      tokenEndpointAuthMethods: parsed.token_endpoint_auth_methods_supported,
      revocationEndpointAuthMethods: parsed.revocation_endpoint_auth_methods_supported,
    }
    this.cachedDiscovery = { metadata, until: Date.now() + DISCOVERY_TTL_MS }
    return metadata
  }

  private async jwks(jwksUri: string, forceRefresh = false): Promise<Record<string, unknown>[]> {
    const now = Date.now()
    if (!forceRefresh && this.cachedJwks && this.cachedJwks.until > now) {
      return this.cachedJwks.keys
    }
    if (forceRefresh && this.cachedJwks && now - this.cachedJwks.fetchedAt < JWKS_MIN_REFRESH_MS) {
      return this.cachedJwks.keys
    }
    const response = await fetch(jwksUri, {
      redirect: "error", signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw new Error("OIDC JWKS fetch failed")
    const parsed = JwksSchema.parse(await response.json())
    this.cachedJwks = { keys: parsed.keys, fetchedAt: now, until: now + JWKS_TTL_MS }
    return parsed.keys
  }

  private async verifyJwtClaims(
    token: string,
    jwksUri: string,
    expectedIssuer: string | null = this.issuer,
  ): Promise<Record<string, unknown>> {
    if (!isJwtShape(token)) {
      throw new SignInRequired("Invalid OIDC token.")
    }
    const [rawHeader, rawPayload, rawSignature] = token.split(".")
    const header = decodeJwtPart<{ alg?: unknown; kid?: unknown }>(rawHeader)
    const alg = typeof header.alg === "string" ? header.alg : ""
    const spec = ALG_SPECS[alg]
    if (!spec) throw new SignInRequired("Unsupported OIDC token algorithm.")
    const kid = typeof header.kid === "string" ? header.kid : undefined

    const signingInput = Buffer.from(`${rawHeader}.${rawPayload}`)
    const signature = Buffer.from(rawSignature, "base64url")

    const tryKeys = (keys: Record<string, unknown>[]): boolean => {
      const candidates = keys.filter((jwk) => {
        if (jwk.kty !== spec.kty) return false
        if (jwk.use && jwk.use !== "sig") return false
        if (typeof jwk.alg === "string" && jwk.alg !== alg) return false
        if (kid && jwk.kid !== kid) return false
        return true
      })
      for (const jwk of candidates) {
        try {
          const publicKey = createPublicKey({ key: jwk as JsonWebKey, format: "jwk" })
          const keyInput = spec.padding !== undefined
            ? { key: publicKey, padding: spec.padding, saltLength: spec.saltLength }
            : spec.dsaEncoding !== undefined
              ? { key: publicKey, dsaEncoding: spec.dsaEncoding }
              : publicKey
          if (verify(spec.hash, signingInput, keyInput, signature)) return true
        } catch {
          // Try next candidate key.
        }
      }
      return false
    }

    let verified = tryKeys(await this.jwks(jwksUri, false))
    if (!verified) {
      verified = tryKeys(await this.jwks(jwksUri, true))
    }
    if (!verified) throw new SignInRequired("OIDC token signature verification failed.")

    const claims = decodeJwtPart<Record<string, unknown>>(rawPayload)
    if (typeof claims.iss !== "string" || !claims.iss.trim()) {
      throw new SignInRequired("OIDC token missing issuer.")
    }
    if (expectedIssuer !== null && stripTrailingSlashes(claims.iss) !== expectedIssuer) {
      throw new SignInRequired("OIDC token issuer mismatch.")
    }
    if (typeof claims.sub !== "string" || !claims.sub.trim() || claims.sub.length > 255) {
      throw new SignInRequired("OIDC token missing subject.")
    }
    const nowSec = Math.floor(Date.now() / 1000)
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp + CLOCK_SKEW_SECONDS <= nowSec) {
      throw new SignInRequired("OIDC token expired.")
    }
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf - CLOCK_SKEW_SECONDS > nowSec)) {
      throw new SignInRequired("OIDC token not yet valid.")
    }
    if (claims.iat !== undefined && (typeof claims.iat !== "number" || !Number.isFinite(claims.iat) || claims.iat - CLOCK_SKEW_SECONDS > nowSec)) {
      throw new SignInRequired("OIDC token issued in the future.")
    }
    return claims
  }

  private async verifyIdToken(idToken: string, expectedNonce: string | null, jwksUri: string): Promise<VerifiedIdToken> {
    const claims = await this.verifyJwtClaims(idToken, jwksUri)
    const aud = claims.aud
    const validAud = aud === this.clientId || (Array.isArray(aud) && aud.includes(this.clientId))
    if (!validAud) throw new SignInRequired("OIDC ID token audience mismatch.")
    if (Array.isArray(aud) && aud.length > 1 && claims.azp !== this.clientId) {
      throw new SignInRequired("OIDC ID token authorized party mismatch.")
    }
    if (expectedNonce !== null && claims.nonce !== expectedNonce) {
      throw new SignInRequired("OIDC ID token nonce mismatch.")
    }

    const email = typeof claims.email === "string" && claims.email.trim() ? claims.email.trim() : null
    const name = typeof claims.name === "string" && claims.name.trim()
      ? claims.name.trim()
      : typeof claims.preferred_username === "string" && claims.preferred_username.trim()
        ? claims.preferred_username.trim()
        : null
    const groups = claimedGroups(claims, this.teamClaim)

    // The admin-configured organization IdP vouches for emails in its signed ID token unless it
    // marks one unverified. Many providers (for example Microsoft Entra ID) omit the claim entirely;
    // any value other than boolean true or an absent claim counts as unverified.
    const emailVerified = email !== null && (claims.email_verified === undefined || claims.email_verified === true)
    return { sub: (claims.sub as string).trim(), email, emailVerified, name, groups, exp: claims.exp as number }
  }

  private buildTokenState(
    tokenRes: z.infer<typeof OidcTokenResponseSchema>,
    fallbackIdTokenExpSec: number | null,
    existingTokens: OidcTokenState | null = null,
  ): OidcTokenState {
    const now = Date.now()
    const useAccessJwt = Boolean(tokenRes.access_token && isJwtShape(tokenRes.access_token))
    let bearerToken = useAccessJwt ? tokenRes.access_token! : tokenRes.id_token
    let reusedExisting = false
    if (!bearerToken && existingTokens?.bearerToken && isJwtShape(existingTokens.bearerToken)) {
      const existingExpSec = readJwtExp(existingTokens.bearerToken)
      if (existingExpSec !== null && existingExpSec * 1000 > now) {
        bearerToken = existingTokens.bearerToken
        reusedExisting = true
      }
    }
    if (!bearerToken) {
      if (existingTokens) throw new ReauthenticationRequired()
      throw new SignInRequired("OIDC provider did not return a JWT for LiteLLM authentication.")
    }
    const jwtExpSec = readJwtExp(bearerToken)
    const expiresAtMs = jwtExpSec !== null
      ? jwtExpSec * 1000
      : tokenRes.expires_in !== undefined
        ? now + tokenRes.expires_in * 1000
        : fallbackIdTokenExpSec !== null
          ? fallbackIdTokenExpSec * 1000
          : now + 300_000
    // JWT verification allows clock skew, but never send an already expired
    // bearer to the gateway or repeatedly renew it in a tight loop.
    if (expiresAtMs <= now) throw new ReauthenticationRequired("OIDC token expired.")
    const refreshToken = tokenRes.refresh_token ?? existingTokens?.refreshToken ?? null
    return {
      bearerToken,
      refreshToken,
      renewAt: reusedExisting || !refreshToken ? expiresAtMs : computeRenewAt(now, expiresAtMs),
    }
  }

  private preferredClientAuthMethods(supportedMethods?: string[]): ("client_secret_basic" | "client_secret_post")[] {
    if (!this.clientSecret) return ["client_secret_post"]
    const supportsBasic = !supportedMethods || supportedMethods.includes("client_secret_basic")
    const supportsPost = !supportedMethods || supportedMethods.includes("client_secret_post")
    const methods: ("client_secret_basic" | "client_secret_post")[] = []
    if (this.resolvedClientAuthMethod === "client_secret_basic" && supportsBasic) methods.push("client_secret_basic")
    if (this.resolvedClientAuthMethod === "client_secret_post" && supportsPost) methods.push("client_secret_post")
    if (supportsBasic && !methods.includes("client_secret_basic")) methods.push("client_secret_basic")
    if (supportsPost && !methods.includes("client_secret_post")) methods.push("client_secret_post")
    return methods.length > 0 ? methods : ["client_secret_basic", "client_secret_post"]
  }

  private clientAuth(
    params: Record<string, string>,
    method: "client_secret_basic" | "client_secret_post",
  ): { headers: Record<string, string>; body: URLSearchParams } {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" }
    const body = new URLSearchParams(params)
    if (!this.clientSecret) {
      body.set("client_id", this.clientId)
      return { headers, body }
    }
    if (method === "client_secret_basic") {
      const credentials = `${encodeURIComponent(this.clientId)}:${encodeURIComponent(this.clientSecret)}`
      headers.authorization = `Basic ${Buffer.from(credentials).toString("base64")}`
    } else {
      body.set("client_id", this.clientId)
      body.set("client_secret", this.clientSecret)
    }
    return { headers, body }
  }

  private async requestIdpToken(metadata: OidcDiscovery, params: Record<string, string>) {
    const methods = this.preferredClientAuthMethods(metadata.tokenEndpointAuthMethods)
    for (let i = 0; i < methods.length; i++) {
      const method = methods[i]
      const { headers, body } = this.clientAuth(params, method)
      const response = await fetch(metadata.tokenEndpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers,
        body,
      })
      if (response.ok) {
        if (this.clientSecret) this.resolvedClientAuthMethod = method
        return OidcTokenResponseSchema.parse(await response.json())
      }
      if (response.status === 400 || response.status === 401) {
        const parsed = z.object({ error: z.string() }).safeParse(await response.json().catch(() => null))
        if (parsed.success && (parsed.data.error === "invalid_grant" || parsed.data.error === "invalid_token")) {
          if (params.grant_type === "refresh_token") throw new ReauthenticationRequired()
          throw new SignInRequired("Sign in with your organization identity provider again.")
        }
        if (parsed.success && parsed.data.error === "invalid_client" && i + 1 < methods.length) {
          continue
        }
      }
      throw new Error("OIDC token request failed")
    }
    throw new Error("OIDC token request failed")
  }

  async begin(teamId?: string) {
    const metadata = await this.discovery()
    const scopes = metadata.scopesSupported?.includes(this.teamClaim) && !this.scopes.split(" ").includes(this.teamClaim)
      ? `${this.scopes} ${this.teamClaim}`
      : this.scopes
    const state = random()
    const nonce = random()
    const verifier = random()
    const flow = this.seal("oidc-flow", {
      state,
      nonce,
      verifier,
      scopes,
      teamId,
      expires: Date.now() + FLOW_SECONDS * 1000,
    } satisfies OidcFlow)
    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.clientId,
      redirect_uri: this.callback,
      scope: scopes,
      state,
      nonce,
      code_challenge: digest(verifier),
      code_challenge_method: "S256",
    })
    if (this.audience) params.set("audience", this.audience)
    return { url: `${metadata.authorizationEndpoint}?${params}`, flow, maxAge: FLOW_SECONDS }
  }

  async finish(cookie: string | undefined, state: unknown, code: unknown, previousSession?: string): Promise<string> {
    const flow = this.open<OidcFlow>("oidc-flow", cookie)
    if (!flow || flow.expires <= Date.now() || state !== flow.state || typeof code !== "string" || !code || code.length > 4096) {
      throw new SignInRequired("Sign in with your organization identity provider again.")
    }
    const metadata = await this.discovery()
    const tokenRes = await this.requestIdpToken(metadata, {
      grant_type: "authorization_code",
      code,
      redirect_uri: this.callback,
      code_verifier: flow.verifier,
    })
    if (!tokenRes.id_token) throw new SignInRequired("OIDC provider did not return an ID token.")
    const verified = await this.verifyIdToken(tokenRes.id_token, flow.nonce, metadata.jwksUri)
    if (!tokenRes.refresh_token && (flow.scopes ?? this.scopes).split(" ").includes("offline_access")) {
      console.warn("OIDC authorization code exchange did not return a refresh token despite requesting offline_access")
    }

    const revision = random()
    let accessSub: string | null = null
    let accessIss: string | null = null
    let accessGroups: string[] | undefined
    if (this.hasGatewayExchange && tokenRes.access_token && isJwtShape(tokenRes.access_token)) {
      const accessClaims = await this.verifyJwtClaims(tokenRes.access_token, metadata.jwksUri, null)
      accessSub = (accessClaims.sub as string).trim()
      accessIss = stripTrailingSlashes(accessClaims.iss as string)
      if (this.teamClaim in accessClaims) accessGroups = claimedGroups(accessClaims, this.teamClaim)
    }
    const groups = accessGroups ?? verified.groups
    if (!groups.length) {
      console.warn(`OIDC sign-in has no usable team claim ${JSON.stringify(this.teamClaim)} in the verified token (requested scopes: ${JSON.stringify(flow.scopes ?? this.scopes)}). Configure the identity provider to emit the team claim.`)
    }
    const tokens = this.hasGatewayExchange ? this.buildTokenState(tokenRes, verified.exp) : null
    const subject = `oidc-${digest(JSON.stringify([this.issuer, verified.sub]))}`
    const lastAccount = await this.subjects.resolve(subject)
    const { teamId, teams } = pickTeam({
      groups, lastAccount, wanted: flow.teamId,
      confirmed: await this.confirmedTeams(groups, tokens?.bearerToken, lastAccount),
      accountId: team => this.accountId(verified.sub, team),
    })
    const user: AuthUser = {
      id: this.accountId(verified.sub, teamId),
      email: verified.email ?? "",
      name: (verified.name ?? verified.email ?? verified.sub).slice(0, 160),
      role: "member",
      teamId,
      ...(teams && { teams }),
      subject,
      emailVerified: verified.emailVerified,
    }
    const grant: OidcGrant = {
      user,
      sub: verified.sub,
      accessSub,
      accessIss,
      accessHasTeamClaim: accessGroups !== undefined,
      revision,
      expires: Date.now() + SESSION_SECONDS * 1000,
      signedInAt: Date.now(),
      tokens,
    }

    const replaced = previousSession ? this.open<LoginRef>("session", previousSession) : null
    const excludeRevision = replaced?.userId === user.id ? replaced.revision : undefined

    let previous: OidcGrant | null = null
    await this.store.updateGatewayGrant(user.id, async (current) => {
      previous = this.open<OidcGrant>(`oidc-grant:${user.id}`, current)
      if (previous?.user.subject && previous.user.subject === user.subject
          && previous.user.id === user.id && previous.user.teamId === user.teamId) {
        const refreshToken = previous.tokens?.refreshToken
        if (tokens && !tokens.refreshToken && refreshToken) {
          grant.tokens = { ...tokens, refreshToken, renewAt: computeRenewAt(Date.now(), tokens.renewAt) }
        }
        grant.senderRevision = previous.senderRevision ?? previous.revision
        grant.runRevision = previous.runRevision ?? previous.revision
        grant.browserRevisions = carryBrowserRevisions(previous, excludeRevision)
      }
      return this.seal(`oidc-grant:${user.id}`, grant)
    })
    const prev = previous as OidcGrant | null
    if (prev?.tokens?.refreshToken && prev.tokens.refreshToken !== grant.tokens?.refreshToken) {
      await this.revoke(prev)
    }
    await this.subjects.save(user)
    return this.seal("session", { userId: user.id, revision } satisfies LoginRef)
  }

  private accountId(sub: string, teamId: string | null): string {
    return `oidc-${digest(JSON.stringify([this.issuer, sub, teamId]))}`
  }

  /** The groups LiteLLM accepts as teams, or none when the login has a single group and there is nothing to choose. */
  private async confirmedTeams(groups: string[], bearer: string | undefined, lastAccount: string | undefined): Promise<string[]> {
    if (!this.gatewayRoot || !bearer || groups.length < 2) return []
    const teams = await gatewayTeams(this.gatewayRoot, bearer, groups).catch(async () => {
      console.warn("LiteLLM did not answer which sign-in groups are teams. Moyai is using the teams from the last sign-in.")
      const last = lastAccount
        ? this.open<OidcGrant>(`oidc-grant:${lastAccount}`, await this.store.getGatewayGrant(lastAccount))
        : null
      return groups.filter(group => last?.user.teams?.includes(group))
    })
    if (!teams.length) console.warn("No group in this sign-in is confirmed as a LiteLLM team, so Moyai does not tell LiteLLM which team to use.")
    return teams
  }

  /**
   * Commits the renewal attempt before a rotating refresh token is spent, so a
   * replay after a crashed commit reads as an interrupted refresh rather than
   * a revoked account. Returns whether this is the first attempt; the exchange
   * itself still runs serialized under the grant lock.
   */
  private async claimRefresh(userId: string, current: OidcGrant, shouldRenew: (tokens: OidcTokenState) => boolean): Promise<boolean> {
    const purpose = `oidc-grant:${userId}`
    let firstAttempt = false
    await this.store.updateGatewayGrant(userId, async (encrypted) => {
      const saved = this.open<OidcGrant>(purpose, encrypted)
      if (!saved?.tokens || saved.awaitingSignIn || saved.revision !== current.revision || !shouldRenew(saved.tokens)) return encrypted
      firstAttempt = !saved.refreshingAt
      return firstAttempt ? this.seal(purpose, { ...saved, refreshingAt: Date.now() }) : encrypted
    })
    return firstAttempt
  }

  private async grant(userId: string, revision?: string, scope?: AccountScope | "browser", rejectedBearer?: string): Promise<OidcGrant> {
    const purpose = `oidc-grant:${userId}`
    const queuedRevision = scope === "task" && revision?.startsWith(QUEUED_REVISION_PREFIX) ? revision : undefined
    const queuedIdentity = queuedRevision
      ? this.open<QueuedIdentity>(`oidc-queue:${userId}`, queuedRevision.slice(QUEUED_REVISION_PREFIX.length))
      : null
    const rejection = (grant: OidcGrant): GrantRejection | undefined => {
      if (queuedRevision) {
        if (!queuedIdentity || !matchesGrant(grant, userId, undefined, "task") ||
            queuedIdentity.sub !== grant.sub || queuedIdentity.teamId !== grant.user.teamId) {
          return "revision_mismatch_other_subject"
        }
      } else if (!matchesGrant(grant, userId, revision, scope)) {
        return "revision_mismatch"
      }
      return signInReason(grant) ?? (this.hasGatewayExchange && !grant.tokens ? "grant_unusable" : undefined)
    }
    const current = this.open<OidcGrant>(purpose, await this.store.getGatewayGrant(userId))
    if (!current) throw rejectedGrant("grant_missing")
    const reason = rejection(current)
    if (reason) throw rejectedGrant(reason)
    const shouldRenew = (tokens: OidcTokenState) =>
      needsRenewal(tokens, scope !== "browser", rejectedBearer)
    if (!current.tokens || !shouldRenew(current.tokens)) return current

    const firstAttempt = await this.claimRefresh(userId, current, shouldRenew)
    let refreshed: OidcGrant | null = null
    let unavailable = false
    let renewalRejection: GrantRejection = "refresh_rejected"
    await this.store.updateGatewayGrant(userId, async (encrypted) => {
      const saved = this.open<OidcGrant>(purpose, encrypted)
      if (!saved) {
        renewalRejection = "grant_missing"
        return encrypted
      }
      const reason = !queuedRevision && saved.revision !== current.revision ? "revision_mismatch" : rejection(saved)
      if (reason) {
        renewalRejection = reason
        return encrypted
      }
      if (!saved.tokens || !shouldRenew(saved.tokens)) {
        refreshed = saved
        return encrypted
      }
      if (!saved.tokens.refreshToken) {
        renewalRejection = "no_refresh_token"
        return encrypted
      }
      try {
        const metadata = await this.discovery()
        const tokenRes = await this.requestIdpToken(metadata, {
          grant_type: "refresh_token",
          refresh_token: saved.tokens.refreshToken,
        })
        let idExp: number | null = null
        let idGroups: string[] | undefined
        if (tokenRes.id_token) {
          const verified = await this.verifyIdToken(tokenRes.id_token, null, metadata.jwksUri)
          if (verified.sub !== saved.sub) {
            return null
          }
          idGroups = verified.groups
          idExp = verified.exp
        }
        let accessGroups: string[] | undefined
        if (tokenRes.access_token && isJwtShape(tokenRes.access_token)) {
          const expectedAccessIss = saved.accessIss ?? this.issuer
          const accessClaims = await this.verifyJwtClaims(tokenRes.access_token, metadata.jwksUri, expectedAccessIss)
          const expectedAccessSub = saved.accessSub ?? saved.sub
          if ((accessClaims.sub as string).trim() !== expectedAccessSub) {
            return null
          }
          if (this.teamClaim in accessClaims) accessGroups = claimedGroups(accessClaims, this.teamClaim)
        }
        const groups = accessGroups ?? (saved.accessHasTeamClaim ? [] : idGroups)
        if (groups && !keepsTeam(saved.user, groups)) return null
        const nextTokens = this.buildTokenState(tokenRes, idExp, saved.tokens)
        if (gatewayRejected(saved.tokens, rejectedBearer) && nextTokens.bearerToken === saved.tokens.bearerToken) {
          throw new ReauthenticationRequired()
        }
        refreshed = { ...saved, tokens: nextTokens, refreshingAt: undefined }
        return this.seal(purpose, refreshed)
      } catch (error) {
        if (error instanceof ReauthenticationRequired) {
          // Retain only the identity binding for reauthentication. Neither the
          // browser nor the runner may use the rejected credentials again.
          return this.seal(purpose, {
            ...saved, tokens: null, awaitingSignIn: true, refreshingAt: undefined,
            parkedAt: Date.now(), parkReason: firstAttempt ? "rejected" : "interrupted",
          })
        }
        if (error instanceof SignInRequired) return null
        if (gatewayRejected(saved.tokens, rejectedBearer)) {
          unavailable = true
          return this.seal(purpose, {
            ...saved, refreshingAt: firstAttempt ? undefined : saved.refreshingAt,
            tokens: { ...saved.tokens, rejectedByGateway: true },
          })
        }
        throw new RenewalUnavailable()
      }
    })
    if (unavailable) throw new RenewalUnavailable()
    if (!refreshed) throw rejectedGrant(renewalRejection)
    return refreshed
  }

  async identify(cookie?: string): Promise<AuthUser> {
    const ref = this.open<LoginRef>("session", cookie)
    if (!ref) throw new SignInRequired("Sign in with your organization identity provider again.")
    return (await this.grant(ref.userId, ref.revision, "browser")).user
  }

  async hasActiveGrant(userId: string, expectedRevision?: string, scope?: "sender" | "binding"): Promise<boolean> {
    const current = this.open<OidcGrant>(`oidc-grant:${userId}`, await this.store.getGatewayGrant(userId))
    return Boolean(current && matchesGrant(current, userId, expectedRevision, scope) &&
      (scope === "binding" || !needsSignIn(current)))
  }

  readonly savedLogin: SavedLoginReader = async (accountId, store) => {
    if (!this.hasGatewayExchange) return
    const saved = this.open<OidcGrant>(`oidc-grant:${accountId}`, await store.getGatewayGrant(accountId))
    if (!saved || saved.awaitingSignIn) return null
    if (!saved.tokens || needsSignIn(saved)) return
    return { teamId: saved.user.teamId }
  }

  async freshRequestIdentity(userId: string, revision: string): Promise<AuthUser | undefined> {
    const current = this.open<OidcGrant>(`oidc-grant:${userId}`, await this.store.getGatewayGrant(userId))
    if (!current || !matchesGrant(current, userId, revision) || needsSignIn(current)) return
    if (current.tokens ? needsRenewal(current.tokens, true) : this.hasGatewayExchange) return
    return current.user
  }

  async grantStatus(userId: string): Promise<GrantStatus | undefined> {
    const current = this.open<OidcGrant>(`oidc-grant:${userId}`, await this.store.getGatewayGrant(userId))
    if (!current) return
    if (current.awaitingSignIn) return { active: false, signedInAt: current.signedInAt, parkedAt: current.parkedAt, reason: current.parkReason ?? "rejected" }
    if (needsSignIn(current)) return { active: false, signedInAt: current.signedInAt, parkedAt: current.tokens?.renewAt, reason: "expired" }
    return { active: true, signedInAt: current.signedInAt }
  }

  async accountForSubject(subject: string) {
    const userId = await this.subjects.resolve(subject)
    if (!userId) return
    const saved = this.open<OidcGrant>(`oidc-grant:${userId}`, await this.store.getGatewayGrant(userId))
    if (!saved || saved.user.subject !== subject || needsSignIn(saved)) return
    return this.account(userId, saved.senderRevision ?? saved.revision, "sender")
  }

  async account(userId: string, expectedRevision?: string, scope?: AccountScope) {
    const { user, revision, senderRevision, runRevision, sub } = await this.grant(userId, expectedRevision, scope)
    return {
      user, revision, runRevision: runRevision ?? revision,
      ...(scope === "sender" && { senderRevision: senderRevision ?? revision }),
      ...(scope === "queue" && {
        // The seal is scoped to this issuer and Moyai account.
        queuedRevision: QUEUED_REVISION_PREFIX + this.seal(`oidc-queue:${userId}`, { sub, teamId: user.teamId } satisfies QueuedIdentity),
      }),
    }
  }

  async resolveRunRevision(userId: string, runRevision: string) {
    const current = this.open<OidcGrant>(`oidc-grant:${userId}`, await this.store.getGatewayGrant(userId))
    if (!current?.user.subject || current.user.id !== userId ||
        (current.runRevision ?? current.revision) !== runRevision) {
      throw new SignInRequired("This run’s sign-in is no longer active.")
    }
    return needsSignIn(current) ? null : current.revision
  }

  async request(userId: string, path: string, init: RequestInit = {}, revision?: string, onUpstreamRequest?: UpstreamRequestHook) {
    if (!this.gatewayRoot) {
      throw new Error("LiteLLM gateway forwarding is not configured")
    }
    const grant = await this.grant(userId, revision)
    if (!grant.tokens) throw new SignInRequired("Sign in with your organization identity provider again.")
    const team = confirmedTeam(grant.user)
    const send = (bearer: string) => withUpstreamRequest(signal => {
      signal?.throwIfAborted()
      const headers = new Headers(init.headers)
      headers.set("authorization", `Bearer ${bearer}`)
      if (team) headers.set(TEAM_HEADER, team)
      return fetch(this.gatewayRoot + path, { ...init, headers, signal, redirect: "error" })
    }, init.signal, onUpstreamRequest)
    const response = await send(grant.tokens.bearerToken)
    if (response.status !== 401 || init.method !== "POST" || typeof init.body !== "string") return response

    const mcp = path === "/mcp"
    if (mcp) {
      if (await gatewayBearerExpiry(response) !== "oidc") return response
    } else {
      const [route] = path.split("?", 1)
      if (!grant.tokens.refreshToken || !(modelRequestPaths.has(route) || geminiModelRequestPath.test(route))) return response
      const rawError = await withUpstreamRequest(async signal => {
        const text = await readGatewayErrorText(response.clone().body)
        signal?.throwIfAborted()
        return text
      }, init.signal, onUpstreamRequest)
      const error = sanitizeGatewayError(rawError)
      if (error.message !== "Token Expired") return response
    }

    void response.body?.cancel().catch(() => {})
    if (!grant.tokens.refreshToken) throw new SignInRequired()
    init.signal?.throwIfAborted()
    const renewed = await this.grant(userId, grant.revision, undefined, grant.tokens.bearerToken)
    if (!renewed.tokens) throw new SignInRequired("Sign in with your organization identity provider again.")
    const retried = await send(renewed.tokens.bearerToken)
    if (mcp && await gatewayBearerExpiry(retried) === "oidc") {
      void retried.body?.cancel().catch(() => {})
      throw new SignInRequired()
    }
    return retried
  }

  private async revoke(grant: OidcGrant) {
    if (!grant.tokens?.refreshToken) return
    try {
      const metadata = await this.discovery()
      if (!metadata.revocationEndpoint) return
      const methods = this.preferredClientAuthMethods(
        metadata.revocationEndpointAuthMethods ?? metadata.tokenEndpointAuthMethods,
      )
      for (let i = 0; i < methods.length; i++) {
        const method = methods[i]
        const { headers, body } = this.clientAuth({ token: grant.tokens.refreshToken }, method)
        const response = await fetch(metadata.revocationEndpoint, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(4000),
          headers,
          body,
        })
        if (response.ok) {
          if (this.clientSecret) this.resolvedClientAuthMethod = method
          return
        }
        if ((response.status === 400 || response.status === 401) && i + 1 < methods.length) {
          const parsed = z.object({ error: z.string() }).safeParse(await response.json().catch(() => null))
          if (response.status === 401 || (parsed.success && parsed.data.error === "invalid_client")) {
            continue
          }
        }
        return
      }
    } catch {
      // Best-effort revocation of superseded or rejected grants.
    }
  }

  logout(cookie?: string, exceptSession?: string) {
    return endBrowserSession(this.store, this, "oidc-grant", cookie, exceptSession)
  }

  async revokeGrant(cookie: string) {
    const ref = this.open<LoginRef>("session", cookie)
    if (!ref) return
    let removed: OidcGrant | null = null
    await this.store.updateGatewayGrant(ref.userId, async (encrypted) => {
      const saved = this.open<OidcGrant>(`oidc-grant:${ref.userId}`, encrypted)
      if (saved?.revision !== ref.revision) return encrypted
      removed = saved
      return null
    })
    if (removed) await this.revoke(removed)
  }
}
