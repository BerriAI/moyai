import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { GatewaySettings } from "./settings.js"
import type { AccountLogin } from "../auth/account-login.js"
import { gatewayIdentityHeaders, isDirectProvider } from "./identity.js"

const SPEND_REQUEST_TIMEOUT_MS = 20_000
// LiteLLM caps /spend/logs/v2 page_size at 1000.
const SPEND_PAGE_SIZE = 1000
const SPEND_MAX_PAGES = 50
const SPEND_PAGE_CONCURRENCY = 6
// Serve cached spend instantly for this long, then refresh in the background.
const SPEND_CACHE_FRESH_MS = 60_000
const SPEND_CACHE_STALE_MS = 15 * 60_000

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

const RollupMetricsSchema = z.object({
  spend: z.coerce.number().optional(),
  prompt_tokens: z.coerce.number().optional(),
  completion_tokens: z.coerce.number().optional(),
  total_tokens: z.coerce.number().optional(),
}).passthrough()

const RollupBucketSchema = z.record(z.string(), z.object({ metrics: RollupMetricsSchema }).passthrough())

const TagRollupResponseSchema = z.object({
  results: z.array(z.object({
    date: z.string(),
    breakdown: z.object({
      entities: RollupBucketSchema.optional(),
      model_groups: RollupBucketSchema.optional(),
      models: RollupBucketSchema.optional(),
    }).passthrough().optional(),
  }).passthrough()),
}).passthrough()

type RollupMetrics = z.infer<typeof RollupMetricsSchema>
type RollupChunk = { rollup: z.infer<typeof TagRollupResponseSchema> } | { failure: GatewaySpendResult } | "fallback"

/** Gateway request tag carrying the Moyai session, used to read per-session spend from LiteLLM's daily tag rollups. */
export function sessionSpendTag(sessionId: string) {
  return `moyai-session:${sessionId}`
}

const MOYAI_TAG = "moyai"
const ROLLUP_TAGS_PER_REQUEST = 100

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
  /** Which LiteLLM surface the entries came from. */
  via?: "daily-rollup" | "spend-logs"
  message?: string
  truncated: boolean
  entries: GatewaySpendLogEntry[]
}

export interface GatewaySpendParams {
  startDate: string
  endDate: string
  /** Sessions whose spend should be attributed from the daily tag rollups. */
  sessionIds?: string[]
  userId?: string
  revision?: string
}

export interface GatewaySpendFetcher {
  fetchSpendLogs(params: GatewaySpendParams & { refresh?: boolean }): Promise<GatewaySpendResult>
}

interface CacheEntry {
  fetchedAt: number
  result: GatewaySpendResult
}

type SpendPage =
  | { kind: "ok"; rows: z.infer<typeof SpendLogRowSchema>[]; totalPages: number | undefined }
  | { kind: "fallback" }
  | { kind: "bad-payload" }
  | { kind: "failure"; result: GatewaySpendResult }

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

function rollupEntry(
  metrics: RollupMetrics,
  date: string,
  sessionId: string | null,
  model: string,
  tags: string[],
  share = 1,
): GatewaySpendLogEntry {
  const promptTokens = safeNonNegative(metrics.prompt_tokens) * share
  const completionTokens = safeNonNegative(metrics.completion_tokens) * share
  const totalTokens = (safeNonNegative(metrics.total_tokens) * share) || (promptTokens + completionTokens)
  return {
    sessionId,
    userId: null,
    teamId: null,
    model,
    provider: model ? inferProvider(model) : "",
    spendUsd: safeNonNegative(metrics.spend) * share,
    totalTokens: Math.round(totalTokens),
    promptTokens: Math.round(promptTokens),
    completionTokens: Math.round(completionTokens),
    date,
    tags,
  }
}

export class GatewaySpendClient implements GatewaySpendFetcher {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, Promise<GatewaySpendResult>>()

  constructor(
    private readonly config: AppConfig,
    private readonly settings?: GatewaySettings,
    private readonly login?: Pick<AccountLogin, "request">,
  ) {}

  async fetchSpendLogs(params: GatewaySpendParams & { refresh?: boolean }): Promise<GatewaySpendResult> {
    const sessionIds = [...new Set(params.sessionIds ?? [])].sort()
    const cacheKey = JSON.stringify([params.startDate, params.endDate, params.userId ?? "", params.revision ?? "", sessionIds])
    const cached = this.cache.get(cacheKey)
    const age = cached ? Date.now() - cached.fetchedAt : Infinity
    if (!params.refresh && cached && age < SPEND_CACHE_STALE_MS) {
      if (age >= SPEND_CACHE_FRESH_MS) void this.load(cacheKey, params).catch(() => undefined)
      return cached.result
    }
    return this.load(cacheKey, params)
  }

  private load(cacheKey: string, params: GatewaySpendParams) {
    const pending = this.inflight.get(cacheKey)
    if (pending) return pending
    const promise = this.loadSpendLogs(params).then(result => {
      if (result.source === "litellm") {
        this.cache.delete(cacheKey)
        if (this.cache.size >= 64) {
          const oldest = this.cache.keys().next().value
          if (oldest) this.cache.delete(oldest)
        }
        this.cache.set(cacheKey, { fetchedAt: Date.now(), result })
      }
      return result
    }).finally(() => this.inflight.delete(cacheKey))
    this.inflight.set(cacheKey, promise)
    return promise
  }

  private async loadSpendLogs(params: GatewaySpendParams): Promise<GatewaySpendResult> {
    const availability = await this.checkAvailability()
    if (availability) return availability

    const rollup = await this.fetchTagRollup(params)
    if (rollup !== "fallback") return rollup

    // Gateways older than the daily activity rollup API only expose raw spend logs.
    const v2 = await this.fetchV2Logs(params)
    if (v2 !== "fallback") return { ...v2, via: "spend-logs" }

    return { ...(await this.fetchLegacyLogs(params)), via: "spend-logs" }
  }

  /**
   * Reads LiteLLM's pre-aggregated daily tag spend: the `moyai` tag for all Moyai traffic, plus one
   * `moyai-session:<id>` tag per session. Spend tagged `moyai` but not attributed to a requested session
   * comes back as entries without a session id.
   */
  private async fetchTagRollup(params: GatewaySpendParams): Promise<GatewaySpendResult | "fallback"> {
    const sessionTags = [...new Set(params.sessionIds ?? [])].map(sessionSpendTag)
    const chunks: string[][] = [[MOYAI_TAG]]
    for (let i = 0; i < sessionTags.length; i += ROLLUP_TAGS_PER_REQUEST) {
      chunks.push(sessionTags.slice(i, i + ROLLUP_TAGS_PER_REQUEST))
    }

    const responses = new Array<RollupChunk>(chunks.length)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(SPEND_PAGE_CONCURRENCY, chunks.length) }, async () => {
      while (next < chunks.length) {
        const index = next++
        responses[index] = await this.fetchTagRollupChunk(params, chunks[index])
      }
    }))

    const parsed: z.infer<typeof TagRollupResponseSchema>[] = []
    for (const response of responses) {
      if (response === "fallback") return "fallback"
      if ("failure" in response) return response.failure
      parsed.push(response.rollup)
    }

    const entries: GatewaySpendLogEntry[] = []
    const attributedByDate = new Map<string, number>()
    for (const response of parsed.slice(1)) {
      for (const day of response.results) {
        const date = parseDateKey(day.date)
        for (const [tag, bucket] of Object.entries(day.breakdown?.entities ?? {})) {
          if (!tag.startsWith("moyai-session:")) continue
          const entry = rollupEntry(bucket.metrics, date, tag.slice("moyai-session:".length), "", [MOYAI_TAG, tag])
          if (entry.spendUsd <= 0 && entry.totalTokens <= 0) continue
          entries.push(entry)
          attributedByDate.set(date, (attributedByDate.get(date) ?? 0) + entry.spendUsd)
        }
      }
    }

    // Remaining `moyai` spend (untagged sessions, older traffic, or sessions outside the list) split by model.
    for (const day of parsed[0].results) {
      const date = parseDateKey(day.date)
      const models = Object.entries(day.breakdown?.model_groups ?? day.breakdown?.models ?? {})
      const total = models.reduce((sum, [, bucket]) => sum + safeNonNegative(bucket.metrics.spend), 0)
      const residual = total - (attributedByDate.get(date) ?? 0)
      if (total <= 0 || residual <= 1e-9) continue
      const share = residual / total
      for (const [model, bucket] of models) {
        const entry = rollupEntry(bucket.metrics, date, null, model, [MOYAI_TAG], share)
        if (entry.spendUsd > 0 || entry.totalTokens > 0) entries.push(entry)
      }
    }

    return { source: "litellm", via: "daily-rollup", truncated: false, entries }
  }

  private async fetchTagRollupChunk(params: GatewaySpendParams, tags: string[]): Promise<RollupChunk> {
    const query = new URLSearchParams({
      start_date: params.startDate,
      end_date: params.endDate,
      tags: tags.join(","),
    })
    let response: Response
    try {
      response = await this.requestGateway(`/tag/daily/activity/aggregated?${query.toString()}`, params.userId, params.revision)
    } catch (error) {
      const failure: GatewaySpendResult = {
        source: "unavailable",
        message: error instanceof Error ? error.message : "Could not reach the LiteLLM Gateway for spend.",
        truncated: false,
        entries: [],
      }
      return { failure }
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      await response.body?.cancel()
      return "fallback"
    }
    if (!response.ok) {
      await response.body?.cancel()
      return { failure: this.httpFailure(response.status) }
    }
    const parsed = TagRollupResponseSchema.safeParse(await response.json().catch(() => null))
    return parsed.success ? { rollup: parsed.data } : "fallback"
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

  private async fetchV2Page(
    params: GatewaySpendParams,
    page: number,
  ): Promise<SpendPage> {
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
        kind: "failure",
        result: {
          source: "unavailable",
          message: error instanceof Error ? error.message : "Could not reach the LiteLLM Gateway for spend logs.",
          truncated: false,
          entries: [],
        },
      }
    }
    if (page === 1 && (response.status === 404 || response.status === 405 || response.status === 501)) {
      await response.body?.cancel()
      return { kind: "fallback" }
    }
    if (!response.ok) {
      await response.body?.cancel()
      return { kind: "failure", result: this.httpFailure(response.status) }
    }
    const parsed = SpendLogsV2ResponseSchema.safeParse(await response.json().catch(() => null))
    if (!parsed.success) return { kind: "bad-payload" }
    return { kind: "ok", rows: parsed.data.data, totalPages: parsed.data.total_pages }
  }

  private async fetchV2Logs(params: GatewaySpendParams): Promise<GatewaySpendResult | "fallback"> {
    const first = await this.fetchV2Page(params, 1)
    if (first.kind === "fallback" || first.kind === "bad-payload") return "fallback"
    if (first.kind === "failure") return first.result

    const entries = first.rows.map(normalizeSpendRow)
    let truncated = false

    if (first.totalPages !== undefined) {
      // Known page count: fetch the remaining pages concurrently instead of one by one.
      const lastPage = Math.min(first.totalPages, SPEND_MAX_PAGES)
      truncated = first.totalPages > SPEND_MAX_PAGES
      const pages: number[] = []
      for (let page = 2; page <= lastPage; page++) pages.push(page)
      const results = new Array<SpendPage>(pages.length)
      let next = 0
      await Promise.all(Array.from({ length: Math.min(SPEND_PAGE_CONCURRENCY, pages.length) }, async () => {
        while (next < pages.length) {
          const index = next++
          results[index] = await this.fetchV2Page(params, pages[index])
        }
      }))
      for (const result of results) {
        if (result.kind === "ok") {
          for (const row of result.rows) entries.push(normalizeSpendRow(row))
        } else {
          truncated = true
        }
      }
      return { source: "litellm", truncated, entries }
    }

    // Gateway did not report a page count: walk pages until a short one.
    let rowsOnPage = first.rows.length
    for (let page = 2; rowsOnPage >= SPEND_PAGE_SIZE; page++) {
      if (page > SPEND_MAX_PAGES) {
        truncated = true
        break
      }
      const result = await this.fetchV2Page(params, page)
      if (result.kind !== "ok") {
        truncated = true
        break
      }
      for (const row of result.rows) entries.push(normalizeSpendRow(row))
      rowsOnPage = result.rows.length
    }
    return { source: "litellm", truncated, entries }
  }

  private async fetchLegacyLogs(params: GatewaySpendParams): Promise<GatewaySpendResult> {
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
