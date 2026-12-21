import { z } from "zod"
import type {
  HindsightEntryInput,
  HindsightEntryView,
  HindsightSettingsView,
} from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import { signInEndpoint } from "../gateway/url.js"

export const HINDSIGHT_SETTINGS_KEY = "hindsight_memory"
const CACHE_MS = 5_000

const IdSchema = z.string().trim().min(1).max(255)

export const HindsightEntryInputSchema = z.object({
  userId: IdSchema,
  botId: IdSchema,
  url: z.string().trim().min(1).max(2048),
  token: z.string().trim().max(8192).optional(),
}).strict()

interface StoredHindsightEntry {
  userId: string
  botId: string
  url: string
  tokenSealed: string
}

const StoredHindsightSchema = z.object({
  entries: z.array(z.object({
    userId: z.string(),
    botId: z.string(),
    url: z.string(),
    tokenSealed: z.string(),
  })),
})

export interface HindsightEndpointConfig {
  url: string
  token: string
}

export class HindsightSettingsError extends Error {
  readonly statusCode: number
  constructor(message: string, statusCode = 400) {
    super(message)
    this.statusCode = statusCode
  }
}

function normalizeHindsightUrl(raw: string): string {
  let base: string
  try {
    base = signInEndpoint(raw, "Hindsight MCP URL")
  } catch (err) {
    throw new HindsightSettingsError(err instanceof Error ? err.message : "Invalid Hindsight MCP URL.")
  }
  if (!/\/mcp\/[a-zA-Z0-9_.:-]+$/.test(new URL(base).pathname)) {
    throw new HindsightSettingsError("Expected a single Hindsight bank endpoint ending in /mcp/<bank-id>.")
  }
  return `${base}/`
}

export class HindsightSettings {
  private readonly box: SecretBox
  private cached?: { result: Promise<Map<string, HindsightEndpointConfig>>; until: number }

  constructor(private readonly config: AppConfig, private readonly store: Store) {
    this.box = new SecretBox(config.sessionSecret, "moyai-hindsight-memory-v1")
  }

  private entryKey(userId: string, botId: string): string {
    return `${userId}\0${botId}`
  }

  private parseStored(value: Record<string, unknown> | undefined): StoredHindsightEntry[] {
    if (!value) return []
    const parsed = StoredHindsightSchema.safeParse(value)
    return parsed.success ? parsed.data.entries : []
  }

  private openToken(entry: StoredHindsightEntry): string | undefined {
    const opened = this.box.open<{ token?: string }>(this.entryKey(entry.userId, entry.botId), entry.tokenSealed)
    return typeof opened?.token === "string" && opened.token.length > 0 ? opened.token : undefined
  }

  private async index({ fresh = false } = {}): Promise<Map<string, HindsightEndpointConfig>> {
    if (!fresh && this.cached && this.cached.until > Date.now()) return this.cached.result
    const result = this.store.getSetting(HINDSIGHT_SETTINGS_KEY).then(row => {
      const map = new Map<string, HindsightEndpointConfig>()
      for (const [userId, bots] of Object.entries(this.config.hindsightMcp ?? {})) {
        for (const [botId, endpoint] of Object.entries(bots)) {
          map.set(this.entryKey(userId, botId), endpoint)
        }
      }
      for (const entry of this.parseStored(row?.value)) {
        const key = this.entryKey(entry.userId, entry.botId)
        const token = this.openToken(entry)
        if (token) map.set(key, { url: entry.url, token })
        else map.delete(key)
      }
      return map
    })
    this.cached = { result, until: Date.now() + CACHE_MS }
    void result.catch(() => { if (this.cached?.result === result) this.cached = undefined })
    return result
  }

  async lookup(userId: string, botId: string): Promise<HindsightEndpointConfig | undefined> {
    const map = await this.index()
    return map.get(this.entryKey(userId, botId))
  }

  async view(): Promise<HindsightSettingsView> {
    const row = await this.store.getSetting(HINDSIGHT_SETTINGS_KEY)
    const stored = this.parseStored(row?.value)
    const byKey = new Map<string, HindsightEntryView>()
    for (const [userId, bots] of Object.entries(this.config.hindsightMcp ?? {})) {
      for (const [botId, endpoint] of Object.entries(bots)) {
        byKey.set(this.entryKey(userId, botId), { userId, botId, url: endpoint.url, hasToken: Boolean(endpoint.token) })
      }
    }
    for (const entry of stored) {
      byKey.set(this.entryKey(entry.userId, entry.botId), {
        userId: entry.userId,
        botId: entry.botId,
        url: entry.url,
        hasToken: Boolean(this.openToken(entry)),
      })
    }
    const entries = [...byKey.values()].sort((a, b) =>
      a.userId.localeCompare(b.userId) || a.botId.localeCompare(b.botId),
    )
    return { entries, updatedAt: row?.updatedAt ?? null }
  }

  async upsert(raw: HindsightEntryInput): Promise<HindsightSettingsView> {
    const parsed = HindsightEntryInputSchema.safeParse(raw)
    if (!parsed.success) {
      throw new HindsightSettingsError(parsed.error.issues[0]?.message ?? "Invalid Hindsight memory entry.")
    }
    const input = parsed.data
    const url = normalizeHindsightUrl(input.url)
    await this.store.withDirectoryLock(async tx => {
      const entries = this.parseStored((await tx.getSetting(HINDSIGHT_SETTINGS_KEY))?.value)
      const idx = entries.findIndex(e => e.userId === input.userId && e.botId === input.botId)
      const existing = idx >= 0 ? entries[idx] : undefined
      let tokenSealed: string
      if (input.token && input.token.length > 0) {
        tokenSealed = this.box.seal(this.entryKey(input.userId, input.botId), { token: input.token })
      } else if (existing?.tokenSealed) {
        tokenSealed = existing.tokenSealed
      } else if (this.config.hindsightMcp?.[input.userId]?.[input.botId]?.token) {
        tokenSealed = this.box.seal(
          this.entryKey(input.userId, input.botId),
          { token: this.config.hindsightMcp[input.userId]![input.botId]!.token },
        )
      } else {
        throw new HindsightSettingsError("A bearer token is required when adding a Hindsight memory endpoint.")
      }
      const nextEntry: StoredHindsightEntry = {
        userId: input.userId,
        botId: input.botId,
        url,
        tokenSealed,
      }
      if (idx >= 0) entries[idx] = nextEntry
      else entries.push(nextEntry)
      await tx.putSetting(HINDSIGHT_SETTINGS_KEY, { entries })
    })
    this.cached = undefined
    return this.view()
  }

  async remove(userId: string, botId: string): Promise<HindsightSettingsView> {
    await this.store.withDirectoryLock(async tx => {
      const entries = this.parseStored((await tx.getSetting(HINDSIGHT_SETTINGS_KEY))?.value)
      const next = entries.filter(e => !(e.userId === userId && e.botId === botId))
      await tx.putSetting(HINDSIGHT_SETTINGS_KEY, next.length ? { entries: next } : null)
    })
    this.cached = undefined
    return this.view()
  }
}
