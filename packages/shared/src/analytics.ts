import { z } from "zod"

export const USAGE_ANALYTICS_DAYS = [7, 14, 30, 90] as const
export type UsageAnalyticsDays = typeof USAGE_ANALYTICS_DAYS[number]

export const UsageAnalyticsScopeSchema = z.enum(["all", "mine"])
export type UsageAnalyticsScope = z.infer<typeof UsageAnalyticsScopeSchema>

export const UsageAnalyticsOriginSchema = z.enum(["manual", "automation", "bot"])
export type UsageAnalyticsOrigin = z.infer<typeof UsageAnalyticsOriginSchema>

export const USAGE_ANALYTICS_FEATURES = ["bots", "sessions", "automations", "subagents"] as const
export const UsageAnalyticsFeatureSchema = z.enum(USAGE_ANALYTICS_FEATURES)
export type UsageAnalyticsFeature = z.infer<typeof UsageAnalyticsFeatureSchema>

export const USAGE_SESSION_SIZE_BUCKETS = ["xs", "s", "m", "l", "xl"] as const
export type UsageSessionSizeBucket = typeof USAGE_SESSION_SIZE_BUCKETS[number]
export type UsageSessionSizeCounts = Record<UsageSessionSizeBucket, number>

export const UsagePullRequestStatusSchema = z.enum(["open", "clean", "merged", "closed"])
export type UsagePullRequestStatus = z.infer<typeof UsagePullRequestStatusSchema>

export const UsageAnalyticsQuerySchema = z.object({
  days: z.coerce.number().int().refine(
    (value): value is UsageAnalyticsDays => (USAGE_ANALYTICS_DAYS as readonly number[]).includes(value),
    { message: "days must be one of 7, 14, 30, 90" },
  ).default(30),
  scope: UsageAnalyticsScopeSchema.default("all"),
  feature: UsageAnalyticsFeatureSchema.optional(),
  teamId: z.string().trim().min(1).max(255).optional(),
  harnessId: z.string().trim().min(1).max(128).optional(),
  /** Viewer's IANA time zone; days are bucketed in this zone. Invalid zones fall back to UTC. */
  timeZone: z.string().trim().min(1).max(64).optional(),
  refresh: z.union([z.literal("1"), z.literal("true"), z.boolean()]).optional()
    .transform(value => value === true || value === "1" || value === "true"),
})
export type UsageAnalyticsQuery = z.infer<typeof UsageAnalyticsQuerySchema>

export interface UsageAnalyticsPullRequest {
  repository: string
  prNumber: number
  url: string
  status: UsagePullRequestStatus
  updatedAt: string
}

export interface UsageAnalyticsSummary {
  totalSpendUsd: number
  previousSpendUsd: number | null
  totalTokens: number
  promptTokens: number
  completionTokens: number
  sessionsCount: number
  previousSessionsCount: number
  activeUsersCount: number
  manualSessionsCount: number
  automatedSessionsCount: number
  botSessionsCount: number
  prsCreatedCount: number
  prsMergedCount: number
  prsOpenCount: number
  prsCleanCount: number
  prsClosedCount: number
  mergeRate: number | null
  sessionsWithPrCount: number
  sessionsWithPrRate: number | null
  costPerPrUsd: number | null
  costPerMergedPrUsd: number | null
  costPerSessionUsd: number | null
  prsMergedPerDay: number
}

export interface UsageAnalyticsFeatureRow {
  feature: UsageAnalyticsFeature
  label: string
  spendUsd: number
  shareOfSpend: number
  sessionsCount: number
  prsCreatedCount: number
  prsMergedCount: number
  costPerPrUsd: number | null
  costPerMergedPrUsd: number | null
}

export interface UsageAnalyticsDailyPoint {
  date: string
  spendUsd: number
  cumulativeSpendUsd: number
  spendByFeature: Record<UsageAnalyticsFeature, number>
  totalTokens: number
  sessionsCount: number
  manualSessionsCount: number
  automatedSessionsCount: number
  botSessionsCount: number
  prsCreatedCount: number
  prsMergedCount: number
}

export interface UsageAnalyticsSessionRow {
  id: string
  title: string
  userId: string
  userName: string
  userEmail: string | null
  teamId: string | null
  teamLabel: string | null
  harnessId: string
  modelId: string
  origin: UsageAnalyticsOrigin
  feature: UsageAnalyticsFeature
  sizeBucket: UsageSessionSizeBucket
  status: string
  runsCount: number
  spendUsd: number
  totalTokens: number
  promptTokens: number
  completionTokens: number
  costPerPrUsd: number | null
  costPerMergedPrUsd: number | null
  prs: UsageAnalyticsPullRequest[]
  createdAt: string
  lastActiveAt: string
  /** False for an older session listed only because it spent in the range. Session and PR counts leave it out. */
  createdInRange: boolean
  /** Whether the viewer can open the session. Seeing its usage does not grant access to it. */
  canOpen: boolean
}

export interface UsageAnalyticsUserRow {
  userId: string
  name: string
  email: string | null
  teamId: string | null
  teamLabel: string | null
  sessionsCount: number
  prsCreatedCount: number
  prsMergedCount: number
  mergeRate: number | null
  spendUsd: number
  totalTokens: number
  costPerPrUsd: number | null
  costPerMergedPrUsd: number | null
  costPerSessionUsd: number | null
  sessionsBySize: UsageSessionSizeCounts
  mergedPrSessionsBySize: UsageSessionSizeCounts
}

export interface UsageAnalyticsModelRow {
  modelId: string
  provider: string
  sessionsCount: number
  runsCount: number
  spendUsd: number
  totalTokens: number
  shareOfSpend: number
}

export interface UsageAnalyticsHarnessRow {
  harnessId: string
  sessionsCount: number
  runsCount: number
  spendUsd: number
  totalTokens: number
  prsCreatedCount: number
  prsMergedCount: number
  costPerPrUsd: number | null
}

/** One MCP server or one skill, ranked by how often sessions in the window used it. */
export interface UsageAnalyticsToolRow {
  /** Unique in its list, and the key of this row in each day's counts. */
  key: string
  /** The MCP server's name as tool calls spell it, or the skill name. */
  id: string
  name: string
  /** MCP tool calls, or skill loads. */
  callsCount: number
  sessionsCount: number
  usersCount: number
  shareOfCalls: number
  /** MCP servers only: a connector on the AI gateway, or a server Moyai runs in every sandbox. */
  source?: "gateway" | "builtin"
  /** The gateway's logo for a connector it still lists. */
  logoUrl?: string
}

/** One day of MCP and skill use. Counts are keyed by `UsageAnalyticsToolRow.key`. */
export interface UsageAnalyticsToolDailyPoint {
  date: string
  mcpCalls: Record<string, number>
  skillLoads: Record<string, number>
  /** Distinct MCP servers used from the start of the range through this day. */
  mcpsToDate: number
  /** Distinct skills loaded from the start of the range through this day. */
  skillsToDate: number
}

export interface UsageAnalyticsGatewayStatus {
  source: "litellm" | "unavailable"
  message?: string
}

export interface UsageAnalyticsResponse {
  range: {
    days: UsageAnalyticsDays
    startDate: string
    endDate: string
    previousStartDate: string
    previousEndDate: string
    /** IANA time zone the date keys are expressed in. */
    timeZone: string
  }
  scope: {
    effective: UsageAnalyticsScope
    canViewAll: boolean
  }
  gateway: UsageAnalyticsGatewayStatus
  summary: UsageAnalyticsSummary
  features: UsageAnalyticsFeatureRow[]
  daily: UsageAnalyticsDailyPoint[]
  sessions: UsageAnalyticsSessionRow[]
  users: UsageAnalyticsUserRow[]
  models: UsageAnalyticsModelRow[]
  harnesses: UsageAnalyticsHarnessRow[]
  mcps: UsageAnalyticsToolRow[]
  skills: UsageAnalyticsToolRow[]
  toolsDaily: UsageAnalyticsToolDailyPoint[]
  filters: {
    teams: Array<{ id: string; label: string }>
    harnesses: string[]
    features: UsageAnalyticsFeature[]
  }
}
