import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { GatewaySettings } from "./settings.js"
import type { AccountLogin } from "../auth/account-login.js"
import { MOYAI_SESSION_TAG_PREFIX, MOYAI_TAG, gatewayIdentityHeaders, isDirectProvider } from "./identity.js"

const SPEND_REQUEST_TIMEOUT_MS = 10_000
const SPEND_PAGE_SIZE = 100
const SPEND_MAX_PAGES = 20
const DAILY_PAGE_SIZE = 500
const DAILY_MAX_PAGES = 20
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

const DailyMetricsSchema = z.object({
  spend: z.coerce.number().optional(),
  prompt_tokens: z.coerce.number().optional(),
  completion_tokens: z.coerce.number().optional(),
  total_tokens: z.coerce.number().optional(),
}).passthrough()

const DailyMetricWithMetadataSchema = z.object({
  metrics: DailyMetricsSchema.default({}),
}).passthrough()

const DailyBreakdownSchema = z.object({
  models: z.record(z.string(), DailyMetricWithMetadataSchema).default({}),
  model_groups: z.record(z.string(), DailyMetricWithMetadataSchema).default({}),
  entities: z.record(z.string(), DailyMetricWithMetadataSchema).default({}),
}).passthrough()

const DailySpendDataSchema = z.object({
  date: z.string(),
  metrics: DailyMetricsSchema.default({}),
  breakdown: DailyBreakdownSchema.default({ models: {}, model_groups: {}, entities: {} }),
}).passthrough()

const DailyActivityResponseSchema = z.object({
  results: z.array(DailySpendDataSchema).default([]),
  metadata: z.object({
    page: z.coerce.number().optional(),
    total_pages: z.coerce.number().optional(),
    has_more: z.boolean().optional(),
  }).passthrough().default({}),
})

type DailySpendData = z.infer<typeof DailySpendDataSchema>
type DailyMetrics = z.infer<typeof DailyMetricsSchema>

interface GatewaySpendLogEntry {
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

export interface GatewayUsageDay {
  date: string
  spendUsd: number
  totalTokens: number
  promptTokens: number
  completionTokens: number
}

export interface GatewayUsageSessionDay extends GatewayUsageDay {
  sessionId: string
}

export interface GatewayUsageModelDay {
  date: string
  model: string
  provider: string
  spendUsd: number
  totalTokens: number
}

export interface GatewayUsageResult {
  source: "litellm" | "unavailable"
  message?: string
  truncated: boolean
  /** Moyai-tagged gateway spend per UTC day. */
  daily: GatewayUsageDay[]
  /** Per-session spend per UTC day, attributed via moyai-session request tags or spend log metadata. */
  sessions: GatewayUsageSessionDay[]
  /** Moyai-tagged spend per model per UTC day. */
  models: GatewayUsageModelDay[]
}

export interface GatewaySpendFetcher {
  fetchUsage(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
    refresh?: boolean
  }): Promise<GatewayUsageResult>
}

interface CacheEntry {
  expiresAt: number
  result: GatewayUsageResult
}

function safeNonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function unavailable(message: string): GatewayUsageResult {
  return { source: "unavailable", message, truncated: false, daily: [], sessions: [], models: [] }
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

function isMoyaiEntry(entry: GatewaySpendLogEntry): boolean {
  return Boolean(entry.sessionId)
    || entry.tags.some(tag => tag.toLowerCase() === MOYAI_TAG || tag.toLowerCase().startsWith(`${MOYAI_TAG}:`) || tag.toLowerCase().startsWith(`${MOYAI_TAG}-`))
}

function metricTokens(metrics: DailyMetrics): { totalTokens: number; promptTokens: number; completionTokens: number } {
  const promptTokens = safeNonNegative(metrics.prompt_tokens)
  const completionTokens = safeNonNegative(metrics.completion_tokens)
  return {
    totalTokens: safeNonNegative(metrics.total_tokens) || (promptTokens + completionTokens),
    promptTokens,
    completionTokens,
  }
}

function projectSpendEntries(
  entries: GatewaySpendLogEntry[],
  truncated: boolean,
): GatewayUsageResult {
  const daily = new Map<string, GatewayUsageDay>()
  const sessions = new Map<string, GatewayUsageSessionDay>()
  const models = new Map<string, GatewayUsageModelDay>()
  for (const entry of entries) {
    if (!isMoyaiEntry(entry)) continue
    const day = daily.get(entry.date) ?? { date: entry.date, spendUsd: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0 }
    day.spendUsd += entry.spendUsd
    day.totalTokens += entry.totalTokens
    day.promptTokens += entry.promptTokens
    day.completionTokens += entry.completionTokens
    daily.set(entry.date, day)

    const modelKey = `${entry.date}\u0000${entry.model}`
    const model = models.get(modelKey) ?? { date: entry.date, model: entry.model, provider: entry.provider, spendUsd: 0, totalTokens: 0 }
    model.spendUsd += entry.spendUsd
    model.totalTokens += entry.totalTokens
    models.set(modelKey, model)

    if (!entry.sessionId) continue
    const sessionKey = `${entry.date}\u0000${entry.sessionId}`
    const session = sessions.get(sessionKey) ?? {
      sessionId: entry.sessionId, date: entry.date, spendUsd: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0,
    }
    session.spendUsd += entry.spendUsd
    session.totalTokens += entry.totalTokens
    session.promptTokens += entry.promptTokens
    session.completionTokens += entry.completionTokens
    sessions.set(sessionKey, session)
  }
  return {
    source: "litellm",
    truncated,
    daily: [...daily.values()],
    sessions: [...sessions.values()],
    models: [...models.values()],
  }
}

export class GatewaySpendClient implements GatewaySpendFetcher {
  private readonly cache = new Map<string, CacheEntry>()

  constructor(
    private readonly config: AppConfig,
    private readonly settings?: GatewaySettings,
    private readonly login?: Pick<AccountLogin, "request">,
  ) {}

  async fetchUsage(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
    refresh?: boolean
  }): Promise<GatewayUsageResult> {
    const cacheKey = JSON.stringify([params.startDate, params.endDate, params.userId ?? "", params.revision ?? ""])
    const now = Date.now()
    if (!params.refresh) {
      const cached = this.cache.get(cacheKey)
      if (cached && cached.expiresAt > now) return cached.result
    }

    const result = await this.loadUsage(params)
    if (this.cache.size >= 64) {
      const oldest = this.cache.keys().next().value
      if (oldest) this.cache.delete(oldest)
    }
    this.cache.set(cacheKey, { expiresAt: now + SPEND_CACHE_TTL_MS, result })
    return result
  }

  private async loadUsage(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
  }): Promise<GatewayUsageResult> {
    const availability = await this.checkAvailability()
    if (availability) return availability

    const daily = await this.fetchDailyActivity(params)
    if (daily !== "fallback") {
      if (daily.source === "unavailable") return daily
      // Requests sent before Moyai tagged sessions (or with request tags disabled)
      // only carry session IDs in spend log metadata, so when the daily tables
      // attribute nothing to sessions, prefer request-level logs if they do better.
      if (daily.sessions.length > 0) return daily
      const fromLogs = await this.fetchFromSpendLogs(params)
      return fromLogs.source === "litellm" && fromLogs.sessions.length > 0 ? fromLogs : daily
    }

    return this.fetchFromSpendLogs(params)
  }

  private async fetchFromSpendLogs(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
  }): Promise<GatewayUsageResult> {
    const v2 = await this.fetchV2Logs(params)
    if (v2 !== "fallback") return v2
    return this.fetchLegacyLogs(params)
  }

  private async checkAvailability(): Promise<GatewayUsageResult | null> {
    if (this.settings) {
      const connection = await this.settings.current().catch(() => null)
      if (!connection) {
        return unavailable("No AI gateway is configured. Configure a LiteLLM Gateway in Settings to pull spend.")
      }
      if (isDirectProvider(connection.url)) {
        return unavailable("Spend tracking requires a LiteLLM Gateway. Direct provider URLs do not expose usage data.")
      }
      return null
    }
    const base = this.config.litellmApiBase.trim()
    if (!base) {
      return unavailable("LITELLM_API_BASE is not configured.")
    }
    if (isDirectProvider(base)) {
      return unavailable("Spend tracking requires a LiteLLM Gateway. Direct provider URLs do not expose usage data.")
    }
    return null
  }

  private async fetchDailyActivity(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
  }): Promise<GatewayUsageResult | "fallback"> {
    // Query the pre-aggregated LiteLLM_DailyTagSpend table twice: filtered to the
    // "moyai" tag for totals and the per-model breakdown (summing across tags would
    // double count, since every tag on a request gets its own daily row), and
    // unfiltered for the moyai-session:<id> entities that attribute spend to sessions.
    const tagged = await this.fetchDailyPages(params, MOYAI_TAG)
    if (tagged === "fallback") return "fallback"
    if ("error" in tagged) return tagged.error

    const all = await this.fetchDailyPages(params)
    if (all === "fallback") return "fallback"
    if ("error" in all) return all.error

    const daily = new Map<string, GatewayUsageDay>()
    const models = new Map<string, GatewayUsageModelDay>()
    for (const row of tagged.days) {
      const tokens = metricTokens(row.metrics)
      const day = daily.get(row.date) ?? { date: row.date, spendUsd: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0 }
      day.spendUsd += safeNonNegative(row.metrics.spend)
      day.totalTokens += tokens.totalTokens
      day.promptTokens += tokens.promptTokens
      day.completionTokens += tokens.completionTokens
      daily.set(row.date, day)

      const byModel = Object.keys(row.breakdown.model_groups).length > 0 ? row.breakdown.model_groups : row.breakdown.models
      for (const [model, metric] of Object.entries(byModel)) {
        if (!model) continue
        const key = `${row.date}\u0000${model}`
        const bucket = models.get(key) ?? { date: row.date, model, provider: inferProvider(model), spendUsd: 0, totalTokens: 0 }
        bucket.spendUsd += safeNonNegative(metric.metrics.spend)
        bucket.totalTokens += metricTokens(metric.metrics).totalTokens
        models.set(key, bucket)
      }
    }

    const sessions = new Map<string, GatewayUsageSessionDay>()
    for (const row of all.days) {
      for (const [tag, metric] of Object.entries(row.breakdown.entities)) {
        if (!tag.startsWith(MOYAI_SESSION_TAG_PREFIX)) continue
        const sessionId = tag.slice(MOYAI_SESSION_TAG_PREFIX.length).trim()
        if (!sessionId) continue
        const tokens = metricTokens(metric.metrics)
        const key = `${row.date}\u0000${sessionId}`
        const bucket = sessions.get(key) ?? {
          sessionId, date: row.date, spendUsd: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0,
        }
        bucket.spendUsd += safeNonNegative(metric.metrics.spend)
        bucket.totalTokens += tokens.totalTokens
        bucket.promptTokens += tokens.promptTokens
        bucket.completionTokens += tokens.completionTokens
        sessions.set(key, bucket)
      }
    }

    return {
      source: "litellm",
      truncated: tagged.truncated || all.truncated,
      daily: [...daily.values()],
      sessions: [...sessions.values()],
      models: [...models.values()],
    }
  }

  private async fetchDailyPages(
    params: { startDate: string; endDate: string; userId?: string; revision?: string },
    tags?: string,
  ): Promise<{ days: DailySpendData[]; truncated: boolean } | { error: GatewayUsageResult } | "fallback"> {
    const days: DailySpendData[] = []
    let truncated = false

    for (let page = 1; page <= DAILY_MAX_PAGES; page++) {
      const query = new URLSearchParams({
        start_date: params.startDate,
        end_date: params.endDate,
        page: String(page),
        page_size: String(DAILY_PAGE_SIZE),
        ...(tags ? { tags } : {}),
      })
      let response: Response
      try {
        response = await this.requestGateway(`/tag/daily/activity?${query.toString()}`, params.userId, params.revision)
      } catch (error) {
        return { error: unavailable(error instanceof Error ? error.message : "Could not reach the LiteLLM Gateway for usage data.") }
      }

      if (page === 1 && (response.status === 404 || response.status === 405 || response.status === 501)) {
        await response.body?.cancel()
        return "fallback"
      }
      if (!response.ok) {
        await response.body?.cancel()
        return { error: this.httpFailure(response.status) }
      }

      const raw = await response.json().catch(() => null)
      const parsed = DailyActivityResponseSchema.safeParse(raw)
      if (!parsed.success) {
        if (page === 1) return "fallback"
        truncated = true
        break
      }

      days.push(...parsed.data.results)
      const totalPages = parsed.data.metadata.total_pages ?? 1
      if (page >= totalPages || parsed.data.results.length === 0) break
      if (page === DAILY_MAX_PAGES && totalPages > DAILY_MAX_PAGES) truncated = true
    }

    return { days, truncated }
  }

  private async fetchV2Logs(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
  }): Promise<GatewayUsageResult | "fallback"> {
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
        return unavailable(error instanceof Error ? error.message : "Could not reach the LiteLLM Gateway for spend logs.")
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

    return projectSpendEntries(entries, truncated)
  }

  private async fetchLegacyLogs(params: {
    startDate: string
    endDate: string
    userId?: string
    revision?: string
  }): Promise<GatewayUsageResult> {
    const query = new URLSearchParams({
      start_date: params.startDate,
      end_date: params.endDate,
      summarize: "false",
    })
    let response: Response
    try {
      response = await this.requestGateway(`/spend/logs?${query.toString()}`, params.userId, params.revision)
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : "Could not reach the LiteLLM Gateway for spend logs.")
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
      return unavailable("LiteLLM Gateway returned an unrecognized spend logs payload.")
    }
    const list = Array.isArray(rows.data) ? rows.data : rows.data.data
    return projectSpendEntries(list.map(normalizeSpendRow), false)
  }

  private httpFailure(status: number): GatewayUsageResult {
    if (status === 401 || status === 403) {
      return unavailable("Gateway credential does not have permission to read LiteLLM usage data.")
    }
    return unavailable(`LiteLLM Gateway usage endpoint returned HTTP ${status}.`)
  }

  private async requestGateway(path: string, userId?: string, revision?: string): Promise<Response> {
    const signal = AbortSignal.timeout(SPEND_REQUEST_TIMEOUT_MS)
    const headers = new Headers(gatewayIdentityHeaders(this.config))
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
