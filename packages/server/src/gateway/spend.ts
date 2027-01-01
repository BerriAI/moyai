import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { GatewaySettings } from "./settings.js"
import type { AccountLogin } from "../auth/account-login.js"
import { gatewayIdentityHeaders, isDirectProvider } from "./identity.js"
import type { GatewayAppOptions } from "./app-options.js"

const SPEND_REQUEST_TIMEOUT_MS = 20_000
const ROLLUP_CONCURRENCY = 6
// One request for every session tag grows with the days it covers, so a long range is read a week at a time.
const ALL_SESSIONS_SLICE_DAYS = 7
// After the gateway fails to list every session tag, name the sessions instead for this long.
const ALL_SESSIONS_RETRY_MS = 10 * 60_000
// Serve cached spend instantly for this long, then refresh in the background.
const SPEND_CACHE_FRESH_MS = 60_000
const SPEND_CACHE_STALE_MS = 15 * 60_000

const SESSION_TAG_PREFIX = "moyai-session:"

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

// Every session tag in the range comes back in one response, so keep only the fields that are read.
const SessionRollupResponseSchema = z.object({
  results: z.array(z.object({
    date: z.string(),
    breakdown: z.object({
      entities: z.record(z.string(), z.object({
        metrics: z.object(RollupMetricsSchema.shape),
      })).optional(),
    }).optional(),
  })),
})

type RollupMetrics = z.infer<typeof RollupMetricsSchema>
type Usage = ReturnType<typeof tokenMetrics>
type RollupChunk = { rollup: z.infer<typeof TagRollupResponseSchema> } | { failure: GatewaySpendResult } | "unsupported"

/** Gateway request tag carrying the Moyai session, used to read per-session spend from LiteLLM's daily tag rollups. */
export function sessionSpendTag(sessionId: string) {
  return `${SESSION_TAG_PREFIX}${sessionId}`
}

const MOYAI_TAG = "moyai"
const ROLLUP_TAGS_PER_REQUEST = 100

export interface GatewaySpendEntry {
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
  entries: GatewaySpendEntry[]
  /** Daily spend by model across the requested session tags, for the model breakdown of session-attributed spend. */
  sessionModels?: GatewayModelSpend[]
}

export interface GatewayModelSpend {
  date: string
  model: string
  provider: string
  spendUsd: number
  totalTokens: number
}

export interface GatewaySpendParams {
  startDate: string
  endDate: string
  /** Sessions whose spend should be attributed from the daily tag rollups. */
  sessionIds?: string[]
  /**
   * Read every session tag in the range instead of naming each session in the request, which takes one request
   * per 100 sessions. Use it when `sessionIds` is every session in the workspace: the model breakdown then covers
   * all Moyai traffic, not only the sessions named.
   */
  allSessions?: boolean
  userId?: string
  revision?: string
}

export interface GatewaySpendFetcher {
  fetchSpend(params: GatewaySpendParams & { refresh?: boolean }): Promise<GatewaySpendResult>
}

/** Spend for every session tag and the `moyai` tag's model totals, before any session is picked out. */
interface AllSessionsRollup {
  sessions: GatewaySpendEntry[]
  models: Array<{ date: string; model: string; usage: Usage }>
}

type Loaded = GatewaySpendResult | AllSessionsRollup

interface CacheEntry {
  fetchedAt: number
  result: Loaded
}

const NO_USAGE: Usage = { spend: 0, prompt: 0, completion: 0, total: 0 }

function addUsage(sums: Map<string, Usage>, key: string, usage: Usage) {
  const sum = sums.get(key) ?? { ...NO_USAGE }
  sum.spend += usage.spend
  sum.prompt += usage.prompt
  sum.completion += usage.completion
  sum.total += usage.total
  sums.set(key, sum)
}

/** Inclusive date ranges of at most `days` days that together cover `startDate` to `endDate`. */
function dateSlices(startDate: string, endDate: string, days: number): Array<{ startDate: string; endDate: string }> {
  const dayMs = 24 * 60 * 60_000
  const end = Date.parse(`${endDate}T00:00:00Z`)
  const slices: Array<{ startDate: string; endDate: string }> = []
  for (let from = Date.parse(`${startDate}T00:00:00Z`); from <= end; from += days * dayMs) {
    slices.push({
      startDate: new Date(from).toISOString().slice(0, 10),
      endDate: new Date(Math.min(end, from + (days - 1) * dayMs)).toISOString().slice(0, 10),
    })
  }
  return slices
}

/** Runs `task` over `items` with at most `ROLLUP_CONCURRENCY` in flight, keeping the order of `items`. */
async function inParallel<T, R>(items: T[], task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(ROLLUP_CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index])
    }
  }))
  return results
}

/**
 * Picks the wanted sessions out of an all-session rollup. Whatever the `moyai` tag spent on a day beyond those
 * sessions (untagged or older traffic, sessions not asked for) comes back as one entry without a session or model.
 */
function attributeSessions(rollup: AllSessionsRollup, sessionIds: string[]): GatewaySpendResult {
  const wanted = new Set(sessionIds)
  const entries = rollup.sessions.filter(entry => wanted.has(entry.sessionId!))
  const attributed = new Map<string, Usage>()
  for (const entry of entries) {
    addUsage(attributed, entry.date, {
      spend: entry.spendUsd, prompt: entry.promptTokens, completion: entry.completionTokens, total: entry.totalTokens,
    })
  }
  const totals = new Map<string, Usage>()
  const sessionModels: GatewayModelSpend[] = []
  for (const { date, model, usage } of rollup.models) {
    addUsage(totals, date, usage)
    sessionModels.push({ date, model, provider: inferProvider(model), spendUsd: usage.spend, totalTokens: usage.total })
  }
  for (const [date, total] of totals) {
    const used = attributed.get(date) ?? NO_USAGE
    const spendUsd = total.spend - used.spend
    const rest: GatewaySpendEntry = {
      sessionId: null,
      userId: null,
      teamId: null,
      model: "",
      provider: "",
      spendUsd: spendUsd > 1e-9 ? spendUsd : 0,
      promptTokens: Math.max(0, total.prompt - used.prompt),
      completionTokens: Math.max(0, total.completion - used.completion),
      totalTokens: Math.max(0, total.total - used.total),
      date,
      tags: [MOYAI_TAG],
    }
    if (rest.spendUsd > 0 || rest.totalTokens > 0) entries.push(rest)
  }
  return { source: "litellm", entries, sessionModels }
}

function safeNonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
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

function tokenMetrics(metrics: RollupMetrics) {
  const prompt = safeNonNegative(metrics.prompt_tokens)
  const completion = safeNonNegative(metrics.completion_tokens)
  return {
    spend: safeNonNegative(metrics.spend),
    prompt,
    completion,
    total: safeNonNegative(metrics.total_tokens) || (prompt + completion),
  }
}

function sessionEntry(metrics: RollupMetrics, date: string, sessionId: string, tag: string): GatewaySpendEntry {
  const usage = tokenMetrics(metrics)
  return {
    sessionId,
    userId: null,
    teamId: null,
    model: "",
    provider: "",
    spendUsd: usage.spend,
    totalTokens: usage.total,
    promptTokens: usage.prompt,
    completionTokens: usage.completion,
    date,
    tags: [MOYAI_TAG, tag],
  }
}

export class GatewaySpendClient implements GatewaySpendFetcher {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, Promise<Loaded | null>>()
  private nameSessionsUntil = 0
  private readonly credentialIds = new Map<string, number>()

  constructor(
    private readonly config: AppConfig,
    private readonly settings?: GatewaySettings,
    private readonly login?: Pick<AccountLogin, "request">,
    private readonly options?: GatewayAppOptions,
  ) {}

  async fetchSpend(params: GatewaySpendParams & { refresh?: boolean }): Promise<GatewaySpendResult> {
    const loaded = await this.cached(params)
    if (!("sessions" in loaded)) return loaded
    return attributeSessions(loaded, params.sessionIds ?? [])
  }

  private async cached(params: GatewaySpendParams & { refresh?: boolean }): Promise<Loaded> {
    // Callers share one all-session read whatever sessions they want, so when it fails each names its own.
    return await this.read(params, Boolean(params.allSessions)) ?? (await this.read(params, false))!
  }

  /** Null when the all-session read failed or is waiting to be retried. Naming the sessions never returns null. */
  private async read(params: GatewaySpendParams & { refresh?: boolean }, allSessions: boolean): Promise<Loaded | null> {
    // A cached all-session rollup is still served while the read that would replace it waits to be retried.
    const waiting = allSessions && Date.now() < this.nameSessionsUntil
    const gateway = await this.gatewayIdentity(params.userId)
    // Without a known gateway, or with request tags turned off, there is nothing safe to cache; read through.
    if (gateway === null) return waiting ? null : this.loadSpend(params, allSessions)
    if (!(await this.effectiveOptions()).gatewayRequestTagsEnabled) {
      this.cache.clear()
      return waiting ? null : this.loadSpend(params, allSessions)
    }
    const cacheKey = JSON.stringify([
      gateway,
      params.startDate,
      params.endDate,
      params.userId ?? "",
      params.revision ?? "",
      // An all-session rollup does not depend on which sessions are picked out of it afterwards.
      allSessions ? null : [...new Set(params.sessionIds ?? [])].sort(),
    ])
    const cached = this.cache.get(cacheKey)
    const age = cached ? Date.now() - cached.fetchedAt : Infinity
    if (!params.refresh && cached && age < SPEND_CACHE_STALE_MS) {
      if (age >= SPEND_CACHE_FRESH_MS && !waiting) void this.load(cacheKey, params, allSessions).catch(() => undefined)
      return cached.result
    }
    return waiting ? null : this.load(cacheKey, params, allSessions)
  }

  private load(cacheKey: string, params: GatewaySpendParams, allSessions: boolean) {
    const pending = this.inflight.get(cacheKey)
    if (pending) return pending
    const promise = this.loadSpend(params, allSessions).then(result => {
      // Keep serving the last good result if a background refresh fails.
      if (result && ("sessions" in result || result.source === "litellm")) {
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

  private async effectiveOptions() {
    return (await this.options?.current().catch(() => this.options?.snapshot())) ?? this.config
  }

  /** Changes whenever the configured gateway or its saved credential changes, so cached spend is never reused across gateways. */
  private async gatewayIdentity(userId?: string): Promise<string | null> {
    // A replaced token keeps the connection revision, so the credential itself is part of the identity.
    // Each credential gets a process-local number, so no secret or digest of one ends up in a cache key.
    const fingerprint = (secret: string | undefined) => {
      if (!secret) return ""
      let id = this.credentialIds.get(secret)
      if (id === undefined) this.credentialIds.set(secret, id = this.credentialIds.size + 1)
      return String(id)
    }
    if (this.settings) {
      const connection = await this.settings.current().catch(() => null)
      if (!connection) return null
      const personal = userId && connection.method === "personal-key"
        ? await this.settings.personal(userId, connection).catch(() => null)
        : null
      return [connection.url, connection.revision ?? "", fingerprint(connection.token), personal ? fingerprint(personal.token) : ""].join("#")
    }
    const base = this.config.litellmApiBase.trim()
    return base ? `${base}#${fingerprint(this.config.litellmApiKey)}` : null
  }

  private async loadSpend(params: GatewaySpendParams, allSessions: boolean): Promise<Loaded | null> {
    const availability = await this.checkAvailability()
    if (availability) return availability
    if (!(await this.effectiveOptions()).gatewayRequestTagsEnabled) {
      return {
        source: "unavailable",
        message: "Usage analytics reads spend from LiteLLM tag rollups. Turn on request tags in Settings > AI Gateway to see spend.",
        entries: [],
      }
    }

    if (allSessions) {
      const all = await this.fetchAllSessionsRollup(params)
      if (all) return all
      // The gateway could not list every session tag (an older version, or too much to return in time).
      // Callers name their sessions instead, which also reports why when the gateway is down altogether.
      this.nameSessionsUntil = Date.now() + ALL_SESSIONS_RETRY_MS
      return null
    }
    const rollup = await this.fetchTagRollup(params)
    if (rollup !== "unsupported") return rollup
    return {
      source: "unavailable",
      message: "This LiteLLM Gateway does not expose daily tag activity (/tag/daily/activity/aggregated). Upgrade LiteLLM to see spend.",
      entries: [],
    }
  }

  /**
   * Reads LiteLLM's pre-aggregated daily tag spend: the `moyai` tag for all Moyai traffic, plus one
   * `moyai-session:<id>` tag per session. Spend tagged `moyai` but not attributed to a requested session
   * comes back as entries without a session id.
   */
  private async fetchTagRollup(params: GatewaySpendParams): Promise<GatewaySpendResult | "unsupported"> {
    const sessionTags = [...new Set(params.sessionIds ?? [])].map(sessionSpendTag)
    const chunks: string[][] = [[MOYAI_TAG]]
    for (let i = 0; i < sessionTags.length; i += ROLLUP_TAGS_PER_REQUEST) {
      chunks.push(sessionTags.slice(i, i + ROLLUP_TAGS_PER_REQUEST))
    }

    const responses = await inParallel(chunks, tags => this.fetchTagRollupChunk(params, tags))

    const parsed: z.infer<typeof TagRollupResponseSchema>[] = []
    for (const response of responses) {
      if (response === "unsupported") return "unsupported"
      if ("failure" in response) return response.failure
      parsed.push(response.rollup)
    }

    const entries: GatewaySpendEntry[] = []
    // Session tags are disjoint (a request carries one session tag), so summing their model breakdowns
    // gives session-attributed usage per day and model without double counting.
    const sessionByDateModel = new Map<string, Map<string, Usage>>()
    for (const response of parsed.slice(1)) {
      for (const day of response.results) {
        const date = parseDateKey(day.date)
        for (const [tag, bucket] of Object.entries(day.breakdown?.entities ?? {})) {
          if (!tag.startsWith(SESSION_TAG_PREFIX)) continue
          const entry = sessionEntry(bucket.metrics, date, tag.slice(SESSION_TAG_PREFIX.length), tag)
          if (entry.spendUsd > 0 || entry.totalTokens > 0) entries.push(entry)
        }
        const byModel = sessionByDateModel.get(date) ?? new Map<string, Usage>()
        for (const [model, bucket] of Object.entries(day.breakdown?.model_groups ?? day.breakdown?.models ?? {})) {
          addUsage(byModel, model, tokenMetrics(bucket.metrics))
        }
        sessionByDateModel.set(date, byModel)
      }
    }

    const sessionModels: GatewayModelSpend[] = []
    for (const [date, byModel] of sessionByDateModel) {
      for (const [model, usage] of byModel) {
        if (usage.spend > 0 || usage.total > 0) {
          sessionModels.push({ date, model, provider: inferProvider(model), spendUsd: usage.spend, totalTokens: usage.total })
        }
      }
    }

    // Remaining `moyai` usage (untagged sessions, older traffic, or sessions outside the list): the gateway's
    // per-model totals minus session-attributed usage for that model, so model and overall totals match LiteLLM.
    for (const day of parsed[0].results) {
      const date = parseDateKey(day.date)
      const sessionUsage = sessionByDateModel.get(date)
      for (const [model, bucket] of Object.entries(day.breakdown?.model_groups ?? day.breakdown?.models ?? {})) {
        const usage = tokenMetrics(bucket.metrics)
        const attributed = sessionUsage?.get(model) ?? NO_USAGE
        const spendUsd = usage.spend - attributed.spend
        const entry: GatewaySpendEntry = {
          sessionId: null,
          userId: null,
          teamId: null,
          model,
          provider: inferProvider(model),
          spendUsd: spendUsd > 1e-9 ? spendUsd : 0,
          promptTokens: Math.max(0, usage.prompt - attributed.prompt),
          completionTokens: Math.max(0, usage.completion - attributed.completion),
          totalTokens: Math.max(0, usage.total - attributed.total),
          date,
          tags: [MOYAI_TAG],
        }
        if (entry.spendUsd > 0 || entry.totalTokens > 0) entries.push(entry)
      }
    }

    return { source: "litellm", entries, sessionModels }
  }

  /**
   * Reads the `moyai` tag's model totals and, without a tag filter, every tag's daily spend, keeping the session
   * tags. The number of requests follows the days covered, not the number of sessions. Returns null when any of
   * them fails.
   */
  private async fetchAllSessionsRollup(params: GatewaySpendParams): Promise<AllSessionsRollup | null> {
    const slices = dateSlices(params.startDate, params.endDate, ALL_SESSIONS_SLICE_DAYS)
    const [total, days] = await Promise.all([
      this.fetchTagRollupChunk(params, [MOYAI_TAG]),
      inParallel(slices, slice => this.fetchSessionSlice({ ...params, ...slice })),
    ])
    if (total === "unsupported" || "failure" in total || days.includes(null)) return null

    const models: AllSessionsRollup["models"] = []
    for (const day of total.rollup.results) {
      const date = parseDateKey(day.date)
      for (const [model, bucket] of Object.entries(day.breakdown?.model_groups ?? day.breakdown?.models ?? {})) {
        models.push({ date, model, usage: tokenMetrics(bucket.metrics) })
      }
    }
    return { sessions: days.flatMap(entries => entries ?? []), models }
  }

  private async fetchSessionSlice(params: GatewaySpendParams): Promise<GatewaySpendEntry[] | null> {
    const query = new URLSearchParams({ start_date: params.startDate, end_date: params.endDate })
    const response = await this.requestGateway(`/tag/daily/activity/aggregated?${query.toString()}`, params.userId, params.revision)
      .catch(() => null)
    if (!response?.ok) {
      await response?.body?.cancel()
      return null
    }
    const parsed = SessionRollupResponseSchema.safeParse(await response.json().catch(() => null))
    if (!parsed.success) return null
    const entries: GatewaySpendEntry[] = []
    for (const day of parsed.data.results) {
      const date = parseDateKey(day.date)
      for (const [tag, bucket] of Object.entries(day.breakdown?.entities ?? {})) {
        if (!tag.startsWith(SESSION_TAG_PREFIX)) continue
        const entry = sessionEntry(bucket.metrics, date, tag.slice(SESSION_TAG_PREFIX.length), tag)
        if (entry.spendUsd > 0 || entry.totalTokens > 0) entries.push(entry)
      }
    }
    return entries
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
        entries: [],
      }
      return { failure }
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      await response.body?.cancel()
      return "unsupported"
    }
    if (!response.ok) {
      await response.body?.cancel()
      return { failure: this.httpFailure(response.status) }
    }
    const parsed = TagRollupResponseSchema.safeParse(await response.json().catch(() => null))
    if (parsed.success) return { rollup: parsed.data }
    return {
      failure: {
        source: "unavailable",
        message: "LiteLLM Gateway returned an unrecognized daily activity payload.",
        entries: [],
      },
    }
  }

  private async checkAvailability(): Promise<GatewaySpendResult | null> {
    if (this.settings) {
      const connection = await this.settings.current().catch(() => null)
      if (!connection) {
        return {
          source: "unavailable",
          message: "No AI gateway is configured. Configure a LiteLLM Gateway in Settings to pull spend.",
          entries: [],
        }
      }
      if (isDirectProvider(connection.url)) {
        return {
          source: "unavailable",
          message: "Spend tracking requires a LiteLLM Gateway. Direct provider URLs do not expose spend data.",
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
        entries: [],
      }
    }
    if (isDirectProvider(base)) {
      return {
        source: "unavailable",
        message: "Spend tracking requires a LiteLLM Gateway. Direct provider URLs do not expose spend data.",
        entries: [],
      }
    }
    return null
  }

  private httpFailure(status: number): GatewaySpendResult {
    if (status === 401 || status === 403) {
      return {
        source: "unavailable",
        message: "Gateway credential does not have permission to read LiteLLM daily activity.",
        entries: [],
      }
    }
    return {
      source: "unavailable",
      message: `LiteLLM Gateway spend endpoint returned HTTP ${status}.`,
      entries: [],
    }
  }

  private async requestGateway(path: string, userId?: string, revision?: string): Promise<Response> {
    const signal = AbortSignal.timeout(SPEND_REQUEST_TIMEOUT_MS)
    const headers = new Headers(gatewayIdentityHeaders(await this.effectiveOptions()))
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
