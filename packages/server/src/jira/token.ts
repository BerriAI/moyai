import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto"

const JWKS_URL = "https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json"
const KEY_RETRY_MS = 60_000
const SKEW_SECONDS = 30

export interface ForgeCaller {
  installationId: string
  cloudId: string
  /** Base URL for this site's REST API. Taken from the signed token only. */
  apiBaseUrl: string
}

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const text = (value: unknown) => typeof value === "string" && value ? value : undefined
const segment = (value: string) => {
  try { return record(JSON.parse(Buffer.from(value, "base64url").toString("utf8"))) } catch { return undefined }
}

/** The app's Atlassian token goes to this address, so only accept Atlassian's own hosts. */
function atlassianUrl(value: unknown) {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined
  const url = new URL(value)
  return url.protocol === "https:" && /(^|\.)atlassian\.(com|net)$/.test(url.hostname) ? value.replace(/\/$/, "") : undefined
}

/** Verifies the Forge Invocation Token Atlassian signs every request to a Forge remote with. */
export class ForgeTokenVerifier {
  private keys = new Map<string, KeyObject>()
  private attemptedAt = -Infinity
  private loading?: Promise<void>

  constructor(private readonly appId: string, private readonly fetcher: typeof fetch = fetch, private readonly now = Date.now) {}

  async verify(authorization: unknown): Promise<ForgeCaller | undefined> {
    const match = typeof authorization === "string" ? /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/i.exec(authorization) : null
    if (!match) return undefined
    const [, head, body, signature] = match as unknown as [string, string, string, string]
    const header = segment(head)
    const claims = segment(body)
    if (header?.alg !== "RS256" || typeof header.kid !== "string" || !claims) return undefined
    const key = await this.key(header.kid)
    if (!key || !verify("RSA-SHA256", Buffer.from(`${head}.${body}`), key, Buffer.from(signature, "base64url"))) return undefined
    const seconds = this.now() / 1000
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    const app = record(claims.app)
    if (claims.iss !== "forge/invocation-token" || !audience.includes(this.appId) || app?.id !== this.appId) return undefined
    if (typeof claims.exp !== "number" || claims.exp + SKEW_SECONDS < seconds) return undefined
    if (typeof claims.nbf === "number" && claims.nbf - SKEW_SECONDS > seconds) return undefined
    const installationId = text(app.installationId)
    const cloudId = text(record(claims.context)?.cloudId)
    const apiBaseUrl = atlassianUrl(app.tenantApiBaseUrl) ?? atlassianUrl(app.apiBaseUrl)
    return installationId && cloudId && apiBaseUrl ? { installationId, cloudId, apiBaseUrl } : undefined
  }

  private async key(kid: string) {
    if (!this.keys.has(kid) && this.now() - this.attemptedAt > KEY_RETRY_MS) {
      this.loading ??= this.load().finally(() => { this.loading = undefined })
    }
    await this.loading
    return this.keys.get(kid)
  }

  private async load() {
    this.attemptedAt = this.now()
    const response = await this.fetcher(JWKS_URL, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
    if (!response?.ok) return
    const { keys } = await response.json() as { keys?: (JsonWebKey & { kid?: string })[] }
    this.keys = new Map((keys ?? []).filter(key => key.kty === "RSA" && key.kid)
      .map(key => [key.kid!, createPublicKey({ key, format: "jwk" })]))
  }
}
