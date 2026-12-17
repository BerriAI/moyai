import { z } from "zod"

export const USAGE_ANALYTICS_DAYS = [7, 14, 30, 90] as const
export type UsageAnalyticsDays = typeof USAGE_ANALYTICS_DAYS[number]

export const UsageAnalyticsScopeSchema = z.enum(["all", "mine"])
export type UsageAnalyticsScope = z.infer<typeof UsageAnalyticsScopeSchema>

export const UsageAnalyticsOriginSchema = z.enum(["manual", "automation", "bot"])
export type UsageAnalyticsOrigin = z.infer<typeof UsageAnalyticsOriginSchema>

export const UsagePullRequestStatusSchema = z.enum(["open", "clean", "merged", "closed"])
export type UsagePullRequestStatus = z.infer<typeof UsagePullRequestStatusSchema>

export const UsageAnalyticsQuerySchema = z.object({
  days: z.coerce.number().int().refine(
    (value): value is UsageAnalyticsDays => (USAGE_ANALYTICS_DAYS as readonly number[]).includes(value),
    { message: "days must be one of 7, 14, 30, 90" },
  ).default(30),
  scope: UsageAnalyticsScopeSchema.default("all"),
  teamId: z.string().trim().min(1).max(255).optional(),
  harnessId: z.string().trim().min(1).max(128).optional(),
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

export interface UsageAnalyticsDailyPoint {
  date: string
  spendUsd: number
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
  status: string
  runsCount: number
  spendUsd: number
  totalTokens: number
  promptTokens: number
  completionTokens: number
  costPerPrUsd: number | null
  prs: UsageAnalyticsPullRequest[]
  createdAt: string
  lastActiveAt: string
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
  costPerSessionUsd: number | null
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

export interface UsageAnalyticsGatewayStatus {
  source: "litellm" | "unavailable"
  message?: string
  truncated?: boolean
}

export interface UsageAnalyticsResponse {
  range: {
    days: UsageAnalyticsDays
    startDate: string
    endDate: string
    previousStartDate: string
    previousEndDate: string
  }
  scope: {
    effective: UsageAnalyticsScope
    canViewAll: boolean
  }
  gateway: UsageAnalyticsGatewayStatus
  summary: UsageAnalyticsSummary
  daily: UsageAnalyticsDailyPoint[]
  sessions: UsageAnalyticsSessionRow[]
  users: UsageAnalyticsUserRow[]
  models: UsageAnalyticsModelRow[]
  harnesses: UsageAnalyticsHarnessRow[]
  filters: {
    teams: Array<{ id: string; label: string }>
    harnesses: string[]
  }
}
