import { createHmac, randomUUID } from "node:crypto"
import { z } from "zod"
import type { GatewaySettingsView } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { AccountError } from "../auth/accounts.js"
import { SecretBox } from "../workspace/messages.js"
import { signInEndpoint } from "./url.js"

const key = "ai_gateway"
const seedKey = "ai_gateway_seed"
const cacheMs = 10_000
const method = z.enum(["service-account", "token-exchange"])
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

export class GatewaySettings {
  private readonly box: SecretBox
  private cached?: { result: Promise<Connection | null>; until: number }

  constructor(private readonly config: AppConfig, private readonly store: Store) {
    this.box = new SecretBox(config.sessionSecret, "moyai-ai-gateway-v1")
  }

  current(): Promise<Connection | null> {
    if (this.cached && this.cached.until > Date.now()) return this.cached.result
    const result = this.store.getSetting(key).then(row => this.read(row?.value))
    this.cached = { result, until: Date.now() + cacheMs }
    void result.catch(() => { if (this.cached?.result === result) this.cached = undefined })
    return result
  }

  async seed(): Promise<void> {
    const url = this.config.litellmApiUrl?.replace(/\/v1$/, "")
    if (!url) return
    const token = this.config.litellmApiKey || undefined
    const fingerprint = createHmac("sha256", this.config.sessionSecret).update(JSON.stringify([url, token])).digest("hex")
    await this.store.withDirectoryLock(async store => {
      if ((await store.getSetting(seedKey))?.value.fingerprint === fingerprint) return
      const previous = await store.getSetting(key)
      if (!previous || previous.value.original === true) {
        await store.putSetting(key, this.encode({
          url, method: "token-exchange", token, original: true,
          revision: previous && previous.value.url !== url ? randomUUID() : this.read(previous?.value)?.revision,
        }))
      }
      await store.putSetting(seedKey, { fingerprint })
    })
    this.cached = undefined
  }

  async view(): Promise<GatewaySettingsView> {
    const row = await this.store.getSetting(key)
    const value = this.read(row?.value)
    return {
      url: value?.url ?? "", method: value?.method ?? "service-account",
      hasToken: value?.method === "service-account" && Boolean(value.token),
      updatedAt: row?.updatedAt ?? null,
    }
  }

  async save(input: GatewayInput): Promise<GatewaySettingsView> {
    await this.store.withDirectoryLock(async store => {
      const previous = this.read((await store.getSetting(key))?.value)
      const connection = this.resolve(input, previous)
      const unchanged = previous?.url === connection.url && previous.method === connection.method && !previous.original
      await store.putSetting(key, this.encode({ ...connection, revision: unchanged ? previous.revision : randomUUID() }))
    })
    this.cached = undefined
    return this.view()
  }

  async test(input: GatewayInput, delegated: (path: string, init: RequestInit) => Promise<Response>): Promise<{ modelCount: number }> {
    const previous = await this.current()
    const connection = this.resolve(input, previous)
    if (connection.method === "token-exchange" && (previous?.method !== connection.method || previous.url !== connection.url)) {
      throw new AccountError("Save these settings and sign in with single sign-on before testing this connection.", 400)
    }
    try {
      const init = { signal: AbortSignal.timeout(4000) }
      const response = connection.method === "service-account"
        ? await this.request(connection, "/v1/models", init)
        : await delegated("/v1/models", init)
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error()
      }
      const { data } = modelList.parse(await response.json())
      return { modelCount: data.length }
    } catch {
      throw new AccountError("Could not list models. Check the gateway URL and credential permissions.", 502)
    }
  }

  request(connection: Connection, path: string, init: RequestInit): Promise<Response> {
    if (!connection.token) throw new AccountError("No service account token is configured for the AI gateway.", 503)
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${connection.token}`)
    return fetch(connection.url + path, { ...init, headers, redirect: "error" })
  }

  private resolve(input: GatewayInput, previous: Connection | null): Connection {
    let url: string
    try {
      url = signInEndpoint(input.url, "AI gateway URL").replace(/\/v1$/, "")
    } catch {
      throw new AccountError("Enter an HTTPS AI gateway URL without credentials, a query, or a fragment.", 400)
    }
    if (input.method === "token-exchange") return { url, method: input.method }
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
    return { ...settings, token: this.box.open<{ token: string }>(key, token)?.token }
  }
}
