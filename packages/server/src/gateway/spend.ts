import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { GatewaySettings } from "./settings.js"
import type { AccountLogin } from "../auth/account-login.js"
import { gatewayIdentityHeaders, isDirectProvider } from "./identity.js"
import type { GatewayAppOptions } from "./app-options.js"

const SPEND_REQUEST_TIMEOUT_MS = 10_000
const SPEND_PAGE_SIZE = 100
const SPEND_MAX_PAGES = 20
const SPEND_CACHE_TTL_MS = 30_000

const SpendLogRowSchema = z.object({
  request_id: z.string().optional(),
  spend: z.coerce.number().optional(),
  total_tokens: z.coerce.number().optional(),
  prompt_tokens: z.coerce.number().optional(),
  completion_tokens: z.coerce.number().optional(),
  startTime: z.union([z.string(), z.number()]).optional(),
  endTime: z.union([z.string(), z.number()]).optional(),
  model: z.string().nullable().optional(),
  model_group: z.string().nullable().optional(),
  custom_llm_provider: z.string().nullable().optional(),
  session_id: z.string().nullable().optional(),
  user: z.string().nullable().optional(),
  end_user: z.string().nullable().optional(),
  team_id: z.string().nullable().optional(),
  request_tags: z.array(z.string()).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
}).passthrough()

const SpendLogsV2ResponseSchema = z.object({
  data: z.array(SpendLogRowSchema).default([]),
  total: z.coerce.number().optional(),
  page: z.coerce.number().optional(),
  page_size: z.coerce.number().optional(),
  total_pages: z.coerce.number().optional(),
})

export interface GatewaySpendLogEntry {
  sessionId: string | null
  userId: string | null
  teamId: string | null
  model: string
  provider: string
  spendUsd: number
  totalTokens: number
  promptTokens: number
  completionTokens: number
  date: string
  tags: string[]
}

export interface GatewaySpendResult {
  source: "litellm" | "unavailable"
  message?: string
  truncated: boolean
  entries: GatewaySpendLogEntry[]
}

export interface GatewaySpendFetcher {
  fetchSpendLogs(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
    refresh?: boolean
  }): Promise<GatewaySpendResult>
}

interface CacheEntry {
  expiresAt: number
  result: GatewaySpendResult
}

function safeNonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function readHeaderValue(metadata: Record<string, unknown> | null | undefined, header: string): string | null {
  if (!metadata) return null
  const containers = [metadata.headers, metadata.requester_metadata]
  for (const container of containers) {
    if (!container || typeof container !== "object" || Array.isArray(container)) continue
    for (const [key, value] of Object.entries(container as Record<string, unknown>)) {
      if (key.toLowerCase() === header && typeof value === "string" && value.trim()) return value.trim()
    }
  }
  return null
}

function inferProvider(model: string): string {
  const slash = model.indexOf("/")
  if (slash > 0) return model.slice(0, slash)
  const lower = model.toLowerCase()
  if (lower.startsWith("claude")) return "anthropic"
  if (lower.startsWith("gpt") || /^o\d/.test(lower)) return "openai"
  if (lower.startsWith("gemini")) return "google"
  return "litellm"
}

function parseDateKey(raw: string | number | undefined): string {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw
    return new Date(ms).toISOString().slice(0, 10)
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim()
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10)
    const parsed = Date.parse(trimmed)
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString().slice(0, 10)
  }
  return new Date().toISOString().slice(0, 10)
}

function normalizeSpendRow(row: z.infer<typeof SpendLogRowSchema>): GatewaySpendLogEntry {
  const metadata = row.metadata ?? undefined
  const metaSession = typeof metadata?.session_id === "string" && metadata.session_id.trim()
    ? metadata.session_id.trim() : null
  const sessionId =
    readHeaderValue(metadata, "x-moyai-session-id")
    ?? (row.session_id?.trim() || null)
    ?? readHeaderValue(metadata, "x-litellm-session-id")
    ?? metaSession
  const userId =
    readHeaderValue(metadata, "x-moyai-user-id")
    ?? (row.end_user?.trim() || null)
    ?? (row.user?.trim() || null)
  const teamId =
    readHeaderValue(metadata, "x-moyai-team-id")
    ?? (row.team_id?.trim() || null)
  const model = (row.model_group?.trim() || row.model?.trim() || "unknown")
  const provider = (row.custom_llm_provider?.trim() || inferProvider(model))
  const promptTokens = safeNonNegative(row.prompt_tokens)
  const completionTokens = safeNonNegative(row.completion_tokens)
  const totalTokens = safeNonNegative(row.total_tokens) || (promptTokens + completionTokens)
  const metaTags = Array.isArray(metadata?.tags)
    ? metadata.tags.filter((tag): tag is string => typeof tag === "string")
    : []
  const tags = Array.from(new Set([...(row.request_tags ?? []), ...metaTags]))
  return {
    sessionId,
    userId,
    teamId,
    model,
    provider,
    spendUsd: safeNonNegative(row.spend),
    totalTokens,
    promptTokens,
    completionTokens,
    date: parseDateKey(row.startTime ?? row.endTime),
    tags,
  }
}

export class GatewaySpendClient implements GatewaySpendFetcher {
  private readonly cache = new Map<string, CacheEntry>()

  constructor(
    private readonly config: AppConfig,
    private readonly settings?: GatewaySettings,
    private readonly login?: Pick<AccountLogin, "request">,
    private readonly options?: GatewayAppOptions,
  ) {}

  async fetchSpendLogs(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
    refresh?: boolean
  }): Promise<GatewaySpendResult> {
    const cacheKey = JSON.stringify([params.startDate, params.endDate, params.userId ?? "", params.revision ?? ""])
    const now = Date.now()
    if (!params.refresh) {
      const cached = this.cache.get(cacheKey)
      if (cached && cached.expiresAt > now) return cached.result
    }

    const result = await this.loadSpendLogs(params)
    if (this.cache.size >= 64) {
      const oldest = this.cache.keys().next().value
      if (oldest) this.cache.delete(oldest)
    }
    this.cache.set(cacheKey, { expiresAt: now + SPEND_CACHE_TTL_MS, result })
    return result
  }

  private async loadSpendLogs(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
  }): Promise<GatewaySpendResult> {
    const availability = await this.checkAvailability()
    if (availability) return availability

    const v2 = await this.fetchV2Logs(params)
    if (v2 !== "fallback") return v2

    return this.fetchLegacyLogs(params)
  }

  private async checkAvailability(): Promise<GatewaySpendResult | null> {
    if (this.settings) {
      const connection = await this.settings.current().catch(() => null)
      if (!connection) {
        return {
          source: "unavailable",
          message: "No AI gateway is configured. Configure a LiteLLM Gateway in Settings to pull spend.",
          truncated: false,
          entries: [],
        }
      }
      if (isDirectProvider(connection.url)) {
        return {
          source: "unavailable",
          message: "Spend tracking requires a LiteLLM Gateway. Direct provider URLs do not expose spend logs.",
          truncated: false,
          entries: [],
        }
      }
      return null
    }
    const base = this.config.litellmApiBase.trim()
    if (!base) {
      return {
        source: "unavailable",
        message: "LITELLM_API_BASE is not configured.",
        truncated: false,
        entries: [],
      }
    }
    if (isDirectProvider(base)) {
      return {
        source: "unavailable",
        message: "Spend tracking requires a LiteLLM Gateway. Direct provider URLs do not expose spend logs.",
        truncated: false,
        entries: [],
      }
    }
    return null
  }

  private async fetchV2Logs(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
  }): Promise<GatewaySpendResult | "fallback"> {
    const entries: GatewaySpendLogEntry[] = []
    let truncated = false

    for (let page = 1; page <= SPEND_MAX_PAGES; page++) {
      const query = new URLSearchParams({
        start_date: params.startDate,
        end_date: params.endDate,
        page: String(page),
        page_size: String(SPEND_PAGE_SIZE),
      })
      let response: Response
      try {
        response = await this.requestGateway(`/spend/logs/v2?${query.toString()}`, params.userId, params.revision)
      } catch (error) {
        return {
          source: "unavailable",
          message: error instanceof Error ? error.message : "Could not reach the LiteLLM Gateway for spend logs.",
          truncated: false,
          entries: [],
        }
      }

      if (page === 1 && (response.status === 404 || response.status === 405 || response.status === 501)) {
        await response.body?.cancel()
        return "fallback"
      }
      if (!response.ok) {
        await response.body?.cancel()
        return this.httpFailure(response.status)
      }

      const raw = await response.json().catch(() => null)
      const parsed = SpendLogsV2ResponseSchema.safeParse(raw)
      if (!parsed.success) {
        if (page === 1) return "fallback"
        truncated = true
        break
      }

      for (const row of parsed.data.data) entries.push(normalizeSpendRow(row))
      const totalPages = parsed.data.total_pages ?? (parsed.data.data.length < SPEND_PAGE_SIZE ? page : page + 1)
      if (page >= totalPages || parsed.data.data.length === 0) break
      if (page === SPEND_MAX_PAGES && totalPages > SPEND_MAX_PAGES) truncated = true
    }

    return { source: "litellm", truncated, entries }
  }

  private async fetchLegacyLogs(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
  }): Promise<GatewaySpendResult> {
    const query = new URLSearchParams({
      start_date: params.startDate,
      end_date: params.endDate,
      summarize: "false",
    })
    let response: Response
    try {
      response = await this.requestGateway(`/spend/logs?${query.toString()}`, params.userId, params.revision)
    } catch (error) {
      return {
        source: "unavailable",
        message: error instanceof Error ? error.message : "Could not reach the LiteLLM Gateway for spend logs.",
        truncated: false,
        entries: [],
      }
    }
    if (!response.ok) {
      await response.body?.cancel()
      return this.httpFailure(response.status)
    }
    const raw = await response.json().catch(() => null)
    const rows = Array.isArray(raw)
      ? z.array(SpendLogRowSchema).safeParse(raw)
      : SpendLogsV2ResponseSchema.safeParse(raw)
    if (!rows.success) {
      return {
        source: "unavailable",
        message: "LiteLLM Gateway returned an unrecognized spend logs payload.",
        truncated: false,
        entries: [],
      }
    }
    const list = Array.isArray(rows.data) ? rows.data : rows.data.data
    return {
      source: "litellm",
      truncated: false,
      entries: list.map(normalizeSpendRow),
    }
  }

  private httpFailure(status: number): GatewaySpendResult {
    if (status === 401 || status === 403) {
      return {
        source: "unavailable",
        message: "Gateway credential does not have permission to read LiteLLM spend logs.",
        truncated: false,
        entries: [],
      }
    }
    return {
      source: "unavailable",
      message: `LiteLLM Gateway spend endpoint returned HTTP ${status}.`,
      truncated: false,
      entries: [],
    }
  }

  private async requestGateway(path: string, userId?: string, revision?: string): Promise<Response> {
    const signal = AbortSignal.timeout(SPEND_REQUEST_TIMEOUT_MS)
    const headers = new Headers(gatewayIdentityHeaders((await this.options?.current().catch(() => this.options?.snapshot())) ?? this.config))
    if (this.login && userId) {
      return this.login.request(userId, path, { headers, signal }, revision)
    }
    if (this.settings) {
      const connection = await this.settings.current()
      if (!connection) throw new Error("No AI gateway is configured.")
      return this.settings.request(connection, path, { headers, signal })
    }
    const root = this.config.litellmApiBase.trim().replace(/\/+$/, "").replace(/\/v1$/, "")
    if (this.config.litellmApiKey) headers.set("authorization", `Bearer ${this.config.litellmApiKey}`)
    return fetch(`${root}${path}`, { headers, signal, redirect: "error" })
  }
}
