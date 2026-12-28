import { z } from "zod"
import type {
  GatewayLoginRegistrationSummary,
  GatewayOptionsInput,
  GatewayOptionsView,
} from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import { gatewayRoot, signInEndpoint } from "../gateway/url.js"

export const GATEWAY_OPTIONS_KEY = "gateway_options"
const CACHE_MS = 5_000

const TagSchema = z.string().trim().min(1).max(128).refine(
  value => /^[\x20-\x7e]+$/.test(value) && !value.includes(","),
  "Request tags must contain only printable ASCII characters and no commas.",
)

export const GatewayRegistrationSchema = z.object({
  gateway: z.string().url(),
  issuer: z.string().url(),
  authorize: z.string().url(),
  client_id: z.string().min(1).max(16384),
  callback: z.string().url(),
}).passthrough()

export type GatewayRegistration = z.infer<typeof GatewayRegistrationSchema>

export const GatewayOptionsInputSchema = z.object({
  adminMcpEnabled: z.boolean().optional(),
  requestTagsEnabled: z.boolean().nullable().optional(),
  extraRequestTags: z.array(TagSchema).max(50).nullable().optional(),
  loginRegistration: z.string().max(16_384).nullable().optional(),
}).strict()

const StoredGatewayOptionsSchema = z.object({
  adminMcpEnabled: z.boolean().optional(),
  requestTagsEnabled: z.boolean().optional(),
  extraRequestTags: z.array(TagSchema).optional(),
  loginRegistrationSealed: z.string().optional(),
  loginRegistrationCleared: z.boolean().optional(),
})

type StoredGatewayOptions = z.infer<typeof StoredGatewayOptionsSchema>

export interface EffectiveGatewayOptions {
  adminMcpEnabled: boolean
  gatewayRequestTagsEnabled: boolean
  gatewayExtraRequestTags: string[]
  gatewayLoginRegistration?: string
}

export class GatewayOptionsError extends Error {
  readonly statusCode: number
  constructor(message: string, statusCode = 400) {
    super(message)
    this.statusCode = statusCode
  }
}

function parseRegistrationJson(raw: string, config?: Pick<AppConfig, "litellmApiBase" | "publicUrl">): GatewayRegistration {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new GatewayOptionsError("Gateway login registration must be valid JSON.")
  }
  const result = GatewayRegistrationSchema.safeParse(parsed)
  if (!result.success) {
    throw new GatewayOptionsError(
      `Invalid gateway login registration: ${result.error.issues[0]?.message ?? "missing required fields"}`,
    )
  }
  const reg = result.data
  const issuer = signInEndpoint(reg.issuer, "LiteLLM issuer")
  if (reg.authorize !== `${issuer}/authorize`) {
    throw new GatewayOptionsError("The LiteLLM registration authorize URL must match `${issuer}/authorize`.")
  }
  if (config?.litellmApiBase) {
    let expectedGateway: string | undefined
    try { expectedGateway = gatewayRoot(config.litellmApiBase, "LITELLM_API_URL") } catch {}
    if (expectedGateway && reg.gateway !== expectedGateway) {
      throw new GatewayOptionsError(`The LiteLLM registration gateway must match ${expectedGateway}.`)
    }
  }
  if (config?.publicUrl) {
    let expectedCallback: string | undefined
    try { expectedCallback = `${signInEndpoint(config.publicUrl, "MOYAI_PUBLIC_URL")}/auth/litellm/callback` } catch {}
    if (expectedCallback && reg.callback !== expectedCallback) {
      throw new GatewayOptionsError(`The LiteLLM registration callback must match ${expectedCallback}.`)
    }
  }
  return reg
}

function summarizeRegistration(raw?: string): GatewayLoginRegistrationSummary | null {
  if (!raw) return null
  try {
    const reg = GatewayRegistrationSchema.parse(JSON.parse(raw))
    return {
      gateway: reg.gateway,
      issuer: reg.issuer,
      clientId: reg.client_id,
      callback: reg.callback,
    }
  } catch {
    return null
  }
}

function dedupeTags(tags: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const tag of tags) {
    const trimmed = tag.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function optionsSignature(effective: EffectiveGatewayOptions): string {
  return JSON.stringify({
    adminMcpEnabled: effective.adminMcpEnabled,
    gatewayRequestTagsEnabled: effective.gatewayRequestTagsEnabled,
    gatewayExtraRequestTags: effective.gatewayExtraRequestTags,
    gatewayLoginRegistration: effective.gatewayLoginRegistration ?? null,
  })
}

export class GatewayAppOptions {
  private readonly box: SecretBox
  private cached?: { result: Promise<EffectiveGatewayOptions>; until: number }
  private latest: EffectiveGatewayOptions
  private latestSignature: string
  private version = 0
  private readonly listeners = new Set<(effective: EffectiveGatewayOptions) => void>()

  constructor(private readonly config: AppConfig, private readonly store: Store) {
    this.box = new SecretBox(config.sessionSecret, "moyai-gateway-options-v1")
    this.latest = this.compute({})
    this.latestSignature = optionsSignature(this.latest)
  }

  onChange(listener: (effective: EffectiveGatewayOptions) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private parseStored(value: Record<string, unknown> | undefined): StoredGatewayOptions {
    if (!value) return {}
    const parsed = StoredGatewayOptionsSchema.safeParse(value)
    return parsed.success ? parsed.data : {}
  }

  private openRegistration(stored: StoredGatewayOptions): string | undefined {
    if (stored.loginRegistrationCleared) return undefined
    if (!stored.loginRegistrationSealed) return undefined
    const opened = this.box.open<{ raw?: string }>(GATEWAY_OPTIONS_KEY, stored.loginRegistrationSealed)
    return typeof opened?.raw === "string" && opened.raw.length > 0 ? opened.raw : undefined
  }

  private compute(stored: StoredGatewayOptions): EffectiveGatewayOptions {
    const reg = stored.loginRegistrationCleared
      ? undefined
      : (this.openRegistration(stored) ?? this.config.gatewayLoginRegistration)
    return {
      adminMcpEnabled: stored.adminMcpEnabled ?? false,
      gatewayRequestTagsEnabled: stored.requestTagsEnabled ?? this.config.gatewayRequestTagsEnabled,
      gatewayExtraRequestTags: stored.extraRequestTags ?? this.config.gatewayExtraRequestTags,
      ...(reg ? { gatewayLoginRegistration: reg } : {}),
    }
  }

  private apply(effective: EffectiveGatewayOptions, notifyAlways = false): EffectiveGatewayOptions {
    const sig = optionsSignature(effective)
    const changed = sig !== this.latestSignature
    this.latest = effective
    this.latestSignature = sig
    if (changed || notifyAlways) {
      for (const listener of this.listeners) listener(this.latest)
    }
    return this.latest
  }

  async load(): Promise<EffectiveGatewayOptions> {
    return this.current({ fresh: true })
  }

  snapshot(): EffectiveGatewayOptions {
    if (!this.cached || this.cached.until <= Date.now()) {
      void this.current().catch(() => {})
    }
    return this.latest
  }

  async current({ fresh = false } = {}): Promise<EffectiveGatewayOptions> {
    if (!fresh && this.cached && this.cached.until > Date.now()) return this.cached.result
    const readVersion = this.version
    const result = this.store.getSetting(GATEWAY_OPTIONS_KEY).then(row => {
      const effective = this.compute(this.parseStored(row?.value))
      if (readVersion !== this.version) return this.latest
      return this.apply(effective)
    })
    this.cached = { result, until: Date.now() + CACHE_MS }
    void result.catch(() => { if (this.cached?.result === result) this.cached = undefined })
    return result
  }

  async loginRegistration(): Promise<string | undefined> {
    const effective = await this.current()
    return effective.gatewayLoginRegistration
  }

  async view(): Promise<GatewayOptionsView> {
    const readVersion = this.version
    const row = await this.store.getSetting(GATEWAY_OPTIONS_KEY)
    const stored = this.parseStored(row?.value)
    const effective = this.compute(stored)
    if (readVersion === this.version) this.apply(effective)
    const summary = summarizeRegistration(effective.gatewayLoginRegistration)
    return {
      adminMcpEnabled: effective.adminMcpEnabled,
      requestTagsEnabled: effective.gatewayRequestTagsEnabled,
      extraRequestTags: effective.gatewayExtraRequestTags,
      hasLoginRegistration: Boolean(effective.gatewayLoginRegistration),
      loginRegistrationSummary: summary,
      updatedAt: row?.updatedAt ?? null,
    }
  }

  async save(raw: GatewayOptionsInput): Promise<GatewayOptionsView> {
    const parsed = GatewayOptionsInputSchema.safeParse(raw)
    if (!parsed.success) {
      throw new GatewayOptionsError(parsed.error.issues[0]?.message ?? "Invalid gateway options.")
    }
    const input = parsed.data
    let savedEffective: EffectiveGatewayOptions | undefined
    await this.store.withDirectoryLock(async tx => {
      const previous = this.parseStored((await tx.getSetting(GATEWAY_OPTIONS_KEY))?.value)
      const next: StoredGatewayOptions = { ...previous }

      if (input.adminMcpEnabled !== undefined) next.adminMcpEnabled = input.adminMcpEnabled
      if (input.requestTagsEnabled !== undefined) {
        if (input.requestTagsEnabled === null) delete next.requestTagsEnabled
        else next.requestTagsEnabled = input.requestTagsEnabled
      }
      if (input.extraRequestTags !== undefined) {
        if (input.extraRequestTags === null) delete next.extraRequestTags
        else next.extraRequestTags = dedupeTags(input.extraRequestTags)
      }
      if (input.loginRegistration !== undefined) {
        if (input.loginRegistration === null || input.loginRegistration.trim() === "") {
          delete next.loginRegistrationSealed
          if (this.config.gatewayLoginRegistration) next.loginRegistrationCleared = true
          else delete next.loginRegistrationCleared
        } else {
          parseRegistrationJson(input.loginRegistration, this.config)
          delete next.loginRegistrationCleared
          next.loginRegistrationSealed = this.box.seal(GATEWAY_OPTIONS_KEY, { raw: input.loginRegistration.trim() })
        }
      }

      const empty = next.adminMcpEnabled === undefined
        && next.requestTagsEnabled === undefined
        && next.extraRequestTags === undefined
        && next.loginRegistrationSealed === undefined
        && !next.loginRegistrationCleared
      savedEffective = this.compute(empty ? {} : next)
      await tx.putSetting(GATEWAY_OPTIONS_KEY, empty ? null : next)
    })
    this.version++
    this.cached = undefined
    if (savedEffective) this.apply(savedEffective, true)
    return this.view()
  }

  async reset(): Promise<GatewayOptionsView> {
    await this.store.withDirectoryLock(async tx => {
      await tx.putSetting(GATEWAY_OPTIONS_KEY, null)
    })
    this.version++
    this.cached = undefined
    this.apply(this.compute({}), true)
    return this.view()
  }
}
