import { randomUUID } from "node:crypto"
import { z } from "zod"
import type { GatewaySettingsView } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { AccountError, personalKey } from "../auth/accounts.js"
import { SecretBox } from "../workspace/messages.js"
import { gatewayRoot } from "./url.js"
import { gatewayIdentityHeaders, isDirectProvider } from "./identity.js"
import type { GatewayAppOptions } from "./app-options.js"

const key = "ai_gateway"
const seedKey = "ai_gateway_seed"
const cacheMs = 10_000
const method = z.enum(["service-account", "token-exchange", "personal-key"])
const modelList = z.object({ data: z.array(z.object({ id: z.string().min(1) })) })

export const GatewayInput = z.object({
  url: z.string().trim().min(1).max(2048),
  method,
  token: z.string().trim().min(1).max(8192).regex(/^[!-~]+$/).optional(),
})
type GatewayInput = z.infer<typeof GatewayInput>

const storedConnection = z.object({
  url: z.string(),
  method,
  token: z.string().optional(),
  original: z.boolean().optional(),
  revision: z.string().optional(),
})
type Connection = z.infer<typeof storedConnection>

export function supportsPasswordSkills(connection: Connection | null): boolean {
  return Boolean(connection && (connection.method !== "token-exchange" || connection.original))
}

export class GatewaySettings {
  private readonly box: SecretBox
  private readonly seedBox: SecretBox
  private cached?: { result: Promise<Connection | null>; until: number }

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly options?: GatewayAppOptions,
  ) {
    this.box = new SecretBox(config.sessionSecret, "moyai-ai-gateway-v1")
    this.seedBox = new SecretBox(config.sessionSecret, "moyai-ai-gateway-seed-v1")
  }

  current({ fresh = false } = {}): Promise<Connection | null> {
    if (!fresh && this.cached && this.cached.until > Date.now()) return this.cached.result
    const result = this.store.getSetting(key).then(row => this.read(row?.value))
    this.cached = { result, until: Date.now() + cacheMs }
    void result.catch(() => { if (this.cached?.result === result) this.cached = undefined })
    return result
  }

  // Native LiteLLM login uses deployment configuration, not the accounts settings row.
  async botConnection() {
    return this.config.authMode === "litellm" ? this.seedInput() : this.current()
  }

  /** Agent registration is administration, not a user request. Only use the deployment
   * credential at its original destination, even when users supply personal keys. */
  async agentRegistrationConnection() {
    const current = await this.botConnection()
    if (!current || current.token) return current
    const seed = this.seedInput()
    return seed?.url === current.url ? seed : null
  }

  async seed(): Promise<void> {
    const seed = this.seedInput()
    if (!seed) return
    await this.store.withDirectoryLock(async store => {
      const marker = this.seedBox.open<typeof seed>(seedKey, (await store.getSetting(seedKey))?.value.marker as string | undefined)
      if (marker && marker.url === seed.url && marker.method === seed.method && marker.token === seed.token) return
      const row = await store.getSetting(key)
      const previous = this.read(row?.value)
      if (!row || row.value.original === true) {
        const same = previous?.url === seed.url && previous.method === seed.method
        await store.putSetting(key, this.encode({
          ...seed, original: true,
          revision: !row ? undefined : same ? previous.revision : randomUUID(),
        }))
      }
      await store.putSetting(seedKey, { marker: this.seedBox.seal(seedKey, seed) })
    })
    this.cached = undefined
  }

  /** The deployment's gateway values: LITELLM_API_URL as before, or an accounts-only LITELLM_API_BASE with its key as a service account. */
  private seedInput(): Connection | null {
    const { litellmApiUrl, litellmSeedBase, litellmApiKey } = this.config
    const token = litellmApiKey || undefined
    try {
      if (litellmApiUrl) return { url: gatewayRoot(litellmApiUrl, "LITELLM_API_URL", { allowHttp: true }), method: "token-exchange", token }
      if (litellmSeedBase && token) return { url: gatewayRoot(litellmSeedBase, "LITELLM_API_BASE", { allowHttp: true }), method: "service-account", token }
    } catch (error) {
      console.warn(`The AI gateway was not seeded from the deployment: ${error instanceof Error ? error.message : "invalid URL"}`)
    }
    return null
  }

  async view(): Promise<GatewaySettingsView> {
    const row = await this.store.getSetting(key)
    const value = this.read(row?.value)
    return {
      url: value?.url ?? "", method: value?.method ?? "service-account",
      hasToken: value?.method === "service-account" && Boolean(value.token),
      supportsPasswordSkills: supportsPasswordSkills(value),
      updatedAt: row?.updatedAt ?? null,
    }
  }

  async save(input: GatewayInput): Promise<GatewaySettingsView> {
    await this.store.withDirectoryLock(async store => {
      const previous = this.read((await store.getSetting(key))?.value)
      const connection = this.resolve(input, previous)
      const unchanged = previous?.url === connection.url && previous.method === connection.method
      // An unchanged save keeps the revision (and a seeded connection's legacy credential), so signed-in users stay signed in.
      const keep = unchanged && previous.original && (connection.method === "token-exchange" || !input.token)
      const next: Connection = {
        ...connection,
        ...(keep && { token: previous.token, original: true }),
        // Keep the exact prior revision, even none: OidcLogin only mixes a revision into its grant key when one exists.
        revision: unchanged ? previous.revision : randomUUID(),
      }
      // A genuinely unchanged save writes nothing, so the stored credential is not re-encrypted.
      if (unchanged && next.token === previous.token && next.original === previous.original) return
      await store.putSetting(key, this.encode(next))
    })
    this.cached = undefined
    return this.view()
  }

  // A key belongs to a single local account and one saved gateway revision.
  // Never carry it over when an admin changes the destination or auth method.
  async personal(userId: string, connection: Connection) {
    if (connection.method !== "personal-key" || !connection.revision) return null
    const id = personalKey(userId)
    const saved = this.box.open<{ token: string; revision: string; gateway: string }>(id, await this.store.getGatewayGrant(id))
    return saved?.gateway === connection.revision ? saved : null
  }

  async savePersonal(userId: string, revision: string, token?: string) {
    const connection = await this.current({ fresh: true })
    if (connection?.method !== "personal-key" || !connection.revision) {
      throw new AccountError("Gateway settings changed. Reload this page.", 409)
    }
    const id = personalKey(userId)
    const previous = await this.store.getGatewayGrant(id)
    const saved = this.box.open<{ revision: string; gateway: string }>(id, previous)
    const active = saved?.gateway === connection.revision ? saved : null
    const changed = () => new AccountError("Gateway or key changed. Reload before saving.", 409)
    if (revision !== (active?.revision ?? connection.revision)) throw changed()
    // Serialize the final write with gateway changes, never the upstream validation.
    const commit = (entry: string | null) => this.store.withDirectoryLock(async store => {
      const latest = this.read((await store.getSetting(key))?.value)
      if (latest?.method !== "personal-key" || latest.revision !== connection.revision) throw changed()
      const user = await store.getUser(userId)
      if (!user?.passwordHash || user.disabled) throw new AccountError("Sign in again.", 403)
      await store.updateGatewayGrant(id, async current => {
        if (current !== previous) throw changed()
        return entry
      })
    })
    if (!token) {
      if (!active) throw changed()
      await commit(null)
      return { connected: false }
    }
    let modelCount: number
    try {
      const response = await this.request({ ...connection, token }, "/v1/models", { signal: AbortSignal.timeout(5000) })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error()
      }
      modelCount = modelList.parse(await response.json()).data.length
    } catch {
      throw new AccountError("Couldn’t list models. Check your virtual key and gateway access.", 400)
    }
    const entry = this.box.seal(id, { gateway: connection.revision, revision: randomUUID(), token })
    await commit(entry)
    return { connected: true, modelCount }
  }

  async test(delegated: (path: string, init: RequestInit) => Promise<Response>): Promise<{ modelCount: number }> {
    const connection = await this.current({ fresh: true })
    if (!connection) throw new AccountError("Save the gateway settings before testing this connection.", 400)
    try {
      const init = {
        headers: isDirectProvider(connection.url) ? {} : gatewayIdentityHeaders(this.options?.snapshot() ?? this.config),
        signal: AbortSignal.timeout(4000),
      }
      const response = connection.method === "service-account"
        ? await this.request(connection, "/v1/models", init)
        : await delegated("/v1/models", init)
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error()
      }
      const { data } = modelList.parse(await response.json())
      return { modelCount: data.length }
    } catch (error) {
      if (error instanceof AccountError) throw error
      throw new AccountError("Could not list models. Check the gateway URL and credential permissions.", 502)
    }
  }

  request(connection: Connection, path: string, init: RequestInit, onUpstreamRequest?: () => AbortSignal | void): Promise<Response> {
    if (!connection.token) throw new AccountError("No service account token is configured for the AI gateway.", 503)
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${connection.token}`)
    let target: URL
    try {
      target = this.destination(connection, path)
    } catch {
      throw new AccountError("The AI gateway URL is not valid.", 503)
    }
    const signal = onUpstreamRequest?.() ?? init.signal
    return fetch(target, { ...init, headers, signal, redirect: "error" })
  }

  /** Resolves a relative request path under the validated gateway root, keeping any configured path prefix and never leaving it. */
  private destination(connection: Connection, path: string): URL {
    const base = new URL(this.normalizeRoot(connection.url) + "/")
    if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error("Invalid gateway root.")
    const relative = path.replace(/^\//, "")
    if (relative.startsWith("/") || relative.includes("\\") || /^[a-z][a-z\d+.-]*:/i.test(relative)) throw new Error("Invalid gateway path.")
    const target = new URL(relative, base)
    if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname) || target.username || target.password) {
      throw new Error("Gateway path escapes the gateway root.")
    }
    return target
  }

  private normalizeRoot(value: string): string {
    return gatewayRoot(value, "AI gateway URL", { allowHttp: true })
  }

  private resolve(input: GatewayInput, previous: Connection | null): Connection {
    let url: string
    try {
      url = this.normalizeRoot(input.url)
    } catch {
      throw new AccountError("Enter an HTTP or HTTPS AI gateway URL without credentials, a query, or a fragment.", 400)
    }
    if (input.method === "personal-key" && isDirectProvider(url)) throw new AccountError("Use a LiteLLM gateway URL.", 400)
    if (input.method !== "service-account") return { url, method: input.method }
    const token = input.token ?? (previous?.url === url && previous.method === input.method ? previous.token : undefined)
    if (!token) throw new AccountError("Enter a service account token for this gateway URL.", 400)
    return { url, method: input.method, token }
  }

  private encode(connection: Connection): Record<string, unknown> {
    const { token, ...settings } = connection
    return token ? { ...settings, token: this.box.seal(key, { token }) } : settings
  }

  private read(value: unknown): Connection | null {
    const result = storedConnection.safeParse(value)
    if (!result.success) return null
    const { token, ...settings } = result.data
    try {
      settings.url = this.normalizeRoot(settings.url)
    } catch {
      return null
    }
    return { ...settings, token: this.box.open<{ token: string }>(key, token)?.token }
  }
}
