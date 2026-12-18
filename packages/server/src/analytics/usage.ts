import {
  USAGE_ANALYTICS_FEATURES,
  type Session,
  type UsageAnalyticsDailyPoint,
  type UsageAnalyticsDays,
  type UsageAnalyticsFeature,
  type UsageAnalyticsFeatureRow,
  type UsageAnalyticsHarnessRow,
  type UsageAnalyticsModelRow,
  type UsageAnalyticsOrigin,
  type UsageAnalyticsPullRequest,
  type UsageAnalyticsQuery,
  type UsageAnalyticsResponse,
  type UsageAnalyticsScope,
  type UsageAnalyticsSessionRow,
  type UsageAnalyticsUserRow,
  type UsageSessionSizeBucket,
  type UsageSessionSizeCounts,
} from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"
import type { DirectoryUser, SessionPullRequest, Store } from "../db/store.js"
import type { GatewaySpendFetcher } from "../gateway/spend.js"
import { readTeamAliases } from "../team-aliases.js"

const MS_PER_DAY = 86_400_000

interface DateWindow {
  days: UsageAnalyticsDays
  startDate: string
  endDate: string
  previousStartDate: string
  previousEndDate: string
  currentStartMs: number
  currentEndMs: number
  previousStartMs: number
  previousEndMs: number
  dateKeys: string[]
}

interface SessionSpendAccumulator {
  spendUsd: number
  totalTokens: number
  promptTokens: number
  completionTokens: number
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function buildDateWindow(days: UsageAnalyticsDays, now = new Date()): DateWindow {
  const endUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const startUtc = new Date(endUtc.getTime() - (days - 1) * MS_PER_DAY)
  const prevEndUtc = new Date(startUtc.getTime() - MS_PER_DAY)
  const prevStartUtc = new Date(prevEndUtc.getTime() - (days - 1) * MS_PER_DAY)

  const dateKeys: string[] = []
  for (let i = 0; i < days; i++) {
    dateKeys.push(formatUtcDate(new Date(startUtc.getTime() + i * MS_PER_DAY)))
  }

  return {
    days,
    startDate: formatUtcDate(startUtc),
    endDate: formatUtcDate(endUtc),
    previousStartDate: formatUtcDate(prevStartUtc),
    previousEndDate: formatUtcDate(prevEndUtc),
    currentStartMs: startUtc.getTime(),
    currentEndMs: endUtc.getTime() + MS_PER_DAY - 1,
    previousStartMs: prevStartUtc.getTime(),
    previousEndMs: prevEndUtc.getTime() + MS_PER_DAY - 1,
    dateKeys,
  }
}

const FEATURE_LABELS: Record<UsageAnalyticsFeature, string> = {
  bots: "Bots",
  sessions: "Sessions",
  automations: "Automations",
  subagents: "Subagents",
}

function emptyFeatureSpend(): Record<UsageAnalyticsFeature, number> {
  return { bots: 0, sessions: 0, automations: 0, subagents: 0 }
}

function emptySizeCounts(): UsageSessionSizeCounts {
  return { xs: 0, s: 0, m: 0, l: 0, xl: 0 }
}

function sessionOrigin(session: Session): UsageAnalyticsOrigin {
  if (session.automationId) return "automation"
  if (session.botId || session.isBotChat) return "bot"
  return "manual"
}

function sessionFeature(session: Session): UsageAnalyticsFeature {
  if (session.automationId) return "automations"
  if (session.parentSessionId) return "subagents"
  if (session.botId || session.isBotChat) return "bots"
  return "sessions"
}

function sessionSizeBucket(spendUsd: number): UsageSessionSizeBucket {
  if (spendUsd < 1) return "xs"
  if (spendUsd < 5) return "s"
  if (spendUsd < 15) return "m"
  if (spendUsd < 50) return "l"
  return "xl"
}

function pullRequestUrl(pr: SessionPullRequest): string {
  return `https://github.com/${pr.repository}/pull/${pr.prNumber}`
}

function toAnalyticsPullRequest(pr: SessionPullRequest): UsageAnalyticsPullRequest {
  return {
    repository: pr.repository,
    prNumber: pr.prNumber,
    url: pullRequestUrl(pr),
    status: pr.status,
    updatedAt: pr.updatedAt,
  }
}

function ratio(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null
  return numerator / denominator
}

function inferProviderFromModel(modelId: string): string {
  const slash = modelId.indexOf("/")
  if (slash > 0) return modelId.slice(0, slash)
  const lower = modelId.toLowerCase()
  if (lower.startsWith("claude")) return "anthropic"
  if (lower.startsWith("gpt") || /^o\d/.test(lower)) return "openai"
  if (lower.startsWith("gemini")) return "google"
  return "litellm"
}

export class UsageAnalyticsService {
  constructor(
    private readonly store: Store,
    private readonly spendClient: GatewaySpendFetcher,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async getUsage(user: AuthUser, query: UsageAnalyticsQuery): Promise<UsageAnalyticsResponse> {
    const canViewAll = user.role === "admin"
    const effectiveScope: UsageAnalyticsScope = canViewAll && query.scope === "all" ? "all" : "mine"
    const window = buildDateWindow(query.days, this.now())

    const [allScopedSessions, directoryUsers, teamAliases, spendResult] = await Promise.all([
      this.store.listSessions(effectiveScope === "mine" ? user.id : undefined),
      canViewAll ? this.store.listUsers() : Promise.resolve<DirectoryUser[]>([]),
      readTeamAliases(this.store),
      this.spendClient.fetchUsage({
        startDate: window.previousStartDate,
        endDate: window.endDate,
        userId: user.id,
        refresh: query.refresh,
      }),
    ])

    const filters = this.collectFilters(allScopedSessions, teamAliases)
    const filteredSessions = allScopedSessions.filter(session => {
      if (query.feature && sessionFeature(session) !== query.feature) return false
      if (query.teamId && session.teamId !== query.teamId) return false
      if (query.harnessId && session.harnessId !== query.harnessId) return false
      return true
    })

    const currentSessions = filteredSessions.filter(session => {
      const created = Date.parse(session.createdAt)
      return created >= window.currentStartMs && created <= window.currentEndMs
    })
    const previousSessions = filteredSessions.filter(session => {
      const created = Date.parse(session.createdAt)
      return created >= window.previousStartMs && created <= window.previousEndMs
    })

    const currentSessionIds = currentSessions.map(session => session.id)
    const [pullRequests, runCounts] = await Promise.all([
      this.store.listSessionPullRequests(currentSessionIds),
      this.store.countRunsBySession(currentSessionIds),
    ])

    const prsBySession = new Map<string, SessionPullRequest[]>()
    for (const pr of pullRequests) {
      const bucket = prsBySession.get(pr.sessionId)
      if (bucket) bucket.push(pr)
      else prsBySession.set(pr.sessionId, [pr])
    }

    const usersById = new Map<string, DirectoryUser>()
    for (const entry of directoryUsers) usersById.set(entry.id, entry)

    const filteredSessionMap = new Map<string, Session>(filteredSessions.map(s => [s.id, s]))
    const sessionSpend = new Map<string, SessionSpendAccumulator>()
    const dailySpend = new Map<string, { spendUsd: number; totalTokens: number; spendByFeature: Record<UsageAnalyticsFeature, number> }>()
    const modelSpend = new Map<string, { provider: string; spendUsd: number; totalTokens: number; sessions: Set<string>; runs: number }>()

    let totalSpendUsd = 0
    let previousSpendUsd = 0
    let totalTokens = 0
    let promptTokens = 0
    let completionTokens = 0

    const isUnfilteredAllScope = effectiveScope === "all" && !query.feature && !query.teamId && !query.harnessId
    // The unfiltered all-sessions view reports the gateway's own Moyai-tagged daily
    // and per-model totals, so spend that no stored session claims still shows up.
    // Scoped or filtered views can only attribute spend through matched sessions.
    const useGatewayTotals = isUnfilteredAllScope && spendResult.source === "litellm"

    const inCurrent = (date: string) => date >= window.startDate && date <= window.endDate
    const inPrevious = (date: string) => date >= window.previousStartDate && date <= window.previousEndDate

    let matchedPreviousSpendUsd = 0
    const matchedDailyTotals = new Map<string, number>()

    for (const row of spendResult.sessions) {
      const session = filteredSessionMap.get(row.sessionId)
      if (!session) continue
      if (inPrevious(row.date)) {
        matchedPreviousSpendUsd += row.spendUsd
        continue
      }
      if (!inCurrent(row.date)) continue

      const acc = sessionSpend.get(session.id) ?? {
        spendUsd: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0,
      }
      acc.spendUsd += row.spendUsd
      acc.totalTokens += row.totalTokens
      acc.promptTokens += row.promptTokens
      acc.completionTokens += row.completionTokens
      sessionSpend.set(session.id, acc)

      const dayBucket = dailySpend.get(row.date) ?? {
        spendUsd: 0,
        totalTokens: 0,
        spendByFeature: emptyFeatureSpend(),
      }
      dayBucket.spendByFeature[sessionFeature(session)] += row.spendUsd
      matchedDailyTotals.set(row.date, (matchedDailyTotals.get(row.date) ?? 0) + row.spendUsd)
      if (!useGatewayTotals) {
        dayBucket.spendUsd += row.spendUsd
        dayBucket.totalTokens += row.totalTokens
        totalSpendUsd += row.spendUsd
        totalTokens += row.totalTokens
        promptTokens += row.promptTokens
        completionTokens += row.completionTokens

        const modelKey = session.modelId || "unknown"
        const modelBucket = modelSpend.get(modelKey) ?? {
          provider: inferProviderFromModel(modelKey),
          spendUsd: 0,
          totalTokens: 0,
          sessions: new Set<string>(),
          runs: 0,
        }
        modelBucket.spendUsd += row.spendUsd
        modelBucket.totalTokens += row.totalTokens
        modelSpend.set(modelKey, modelBucket)
      }
      dailySpend.set(row.date, dayBucket)
    }

    if (useGatewayTotals) {
      for (const day of spendResult.daily) {
        if (inPrevious(day.date)) {
          previousSpendUsd += day.spendUsd
          continue
        }
        if (!inCurrent(day.date)) continue
        totalSpendUsd += day.spendUsd
        totalTokens += day.totalTokens
        promptTokens += day.promptTokens
        completionTokens += day.completionTokens

        const dayBucket = dailySpend.get(day.date) ?? {
          spendUsd: 0,
          totalTokens: 0,
          spendByFeature: emptyFeatureSpend(),
        }
        dayBucket.spendUsd += day.spendUsd
        dayBucket.totalTokens += day.totalTokens
        const unattributed = day.spendUsd - (matchedDailyTotals.get(day.date) ?? 0)
        if (unattributed > 0) dayBucket.spendByFeature.sessions += unattributed
        dailySpend.set(day.date, dayBucket)
      }
      for (const model of spendResult.models) {
        if (!inCurrent(model.date)) continue
        const modelBucket = modelSpend.get(model.model) ?? {
          provider: model.provider || inferProviderFromModel(model.model),
          spendUsd: 0,
          totalTokens: 0,
          sessions: new Set<string>(),
          runs: 0,
        }
        modelBucket.spendUsd += model.spendUsd
        modelBucket.totalTokens += model.totalTokens
        modelSpend.set(model.model, modelBucket)
      }
    } else {
      previousSpendUsd = matchedPreviousSpendUsd
    }

    const sessionRows: UsageAnalyticsSessionRow[] = currentSessions
      .map(session => {
        const spend = sessionSpend.get(session.id)
        const prs = (prsBySession.get(session.id) ?? []).map(toAnalyticsPullRequest)
        const mergedCount = prs.filter(pr => pr.status === "merged").length
        const dirUser = usersById.get(session.userId)
        const userName = dirUser?.name || (session.userId === user.id ? (user.name || user.email || user.id) : session.userId)
        const userEmail = dirUser?.email || (session.userId === user.id ? (user.email ?? null) : null)
        const spendUsd = spend?.spendUsd ?? 0
        return {
          id: session.id,
          title: session.title,
          userId: session.userId,
          userName,
          userEmail,
          teamId: session.teamId,
          teamLabel: session.teamId ? (teamAliases.get(session.teamId) ?? session.teamId) : null,
          harnessId: session.harnessId,
          modelId: session.modelId,
          origin: sessionOrigin(session),
          feature: sessionFeature(session),
          sizeBucket: sessionSizeBucket(spendUsd),
          status: session.status,
          runsCount: runCounts[session.id] ?? 0,
          spendUsd,
          totalTokens: spend?.totalTokens ?? 0,
          promptTokens: spend?.promptTokens ?? 0,
          completionTokens: spend?.completionTokens ?? 0,
          costPerPrUsd: ratio(spendUsd, prs.length),
          costPerMergedPrUsd: ratio(spendUsd, mergedCount),
          prs,
          createdAt: session.createdAt,
          lastActiveAt: session.lastActiveAt,
        }
      })
      .sort((a, b) => b.spendUsd - a.spendUsd || b.createdAt.localeCompare(a.createdAt))

    let runningCumulativeSpend = 0
    const dailyMap = new Map<string, UsageAnalyticsDailyPoint>(
      window.dateKeys.map(date => {
        const dayEntry = dailySpend.get(date)
        const daySpendUsd = dayEntry?.spendUsd ?? 0
        runningCumulativeSpend += daySpendUsd
        return [date, {
          date,
          spendUsd: daySpendUsd,
          cumulativeSpendUsd: runningCumulativeSpend,
          spendByFeature: dayEntry ? { ...dayEntry.spendByFeature } : emptyFeatureSpend(),
          totalTokens: dayEntry?.totalTokens ?? 0,
          sessionsCount: 0,
          manualSessionsCount: 0,
          automatedSessionsCount: 0,
          botSessionsCount: 0,
          prsCreatedCount: 0,
          prsMergedCount: 0,
        }]
      }),
    )

    let manualSessionsCount = 0
    let automatedSessionsCount = 0
    let botSessionsCount = 0
    let prsCreatedCount = 0
    let prsMergedCount = 0
    let prsOpenCount = 0
    let prsCleanCount = 0
    let prsClosedCount = 0
    let sessionsWithPrCount = 0
    const activeUsers = new Set<string>()

    const userAgg = new Map<string, UsageAnalyticsUserRow>()
    const harnessAgg = new Map<string, UsageAnalyticsHarnessRow>()
    const featureAgg = new Map<UsageAnalyticsFeature, UsageAnalyticsFeatureRow>(
      USAGE_ANALYTICS_FEATURES.map(feature => [feature, {
        feature,
        label: FEATURE_LABELS[feature],
        spendUsd: 0,
        shareOfSpend: 0,
        sessionsCount: 0,
        prsCreatedCount: 0,
        prsMergedCount: 0,
        costPerPrUsd: null,
        costPerMergedPrUsd: null,
      }]),
    )

    for (const dayPoint of dailyMap.values()) {
      for (const feature of USAGE_ANALYTICS_FEATURES) {
        const bucket = featureAgg.get(feature)!
        bucket.spendUsd += dayPoint.spendByFeature[feature]
      }
    }

    for (const row of sessionRows) {
      activeUsers.add(row.userId)
      if (row.origin === "automation") automatedSessionsCount++
      else if (row.origin === "bot") botSessionsCount++
      else manualSessionsCount++

      const dayKey = row.createdAt.slice(0, 10)
      const dayPoint = dailyMap.get(dayKey)
      if (dayPoint) {
        dayPoint.sessionsCount++
        if (row.origin === "automation") dayPoint.automatedSessionsCount++
        else if (row.origin === "bot") dayPoint.botSessionsCount++
        else dayPoint.manualSessionsCount++
      }

      if (row.prs.length > 0) sessionsWithPrCount++
      let rowMerged = 0
      for (const pr of row.prs) {
        prsCreatedCount++
        if (pr.status === "merged") {
          prsMergedCount++
          rowMerged++
        } else if (pr.status === "clean") {
          prsCleanCount++
        } else if (pr.status === "closed") {
          prsClosedCount++
        } else {
          prsOpenCount++
        }
        if (dayPoint) {
          dayPoint.prsCreatedCount++
          if (pr.status === "merged") dayPoint.prsMergedCount++
        }
      }

      const featureRow = featureAgg.get(row.feature)!
      featureRow.sessionsCount++
      featureRow.prsCreatedCount += row.prs.length
      featureRow.prsMergedCount += rowMerged

      const existingUser = userAgg.get(row.userId) ?? {
        userId: row.userId,
        name: row.userName,
        email: row.userEmail,
        teamId: row.teamId,
        teamLabel: row.teamLabel,
        sessionsCount: 0,
        prsCreatedCount: 0,
        prsMergedCount: 0,
        mergeRate: null,
        spendUsd: 0,
        totalTokens: 0,
        costPerPrUsd: null,
        costPerMergedPrUsd: null,
        costPerSessionUsd: null,
        sessionsBySize: emptySizeCounts(),
        mergedPrSessionsBySize: emptySizeCounts(),
      }
      existingUser.sessionsCount++
      existingUser.prsCreatedCount += row.prs.length
      existingUser.prsMergedCount += rowMerged
      existingUser.spendUsd += row.spendUsd
      existingUser.totalTokens += row.totalTokens
      existingUser.sessionsBySize[row.sizeBucket]++
      if (rowMerged > 0) existingUser.mergedPrSessionsBySize[row.sizeBucket]++
      userAgg.set(row.userId, existingUser)

      const existingHarness = harnessAgg.get(row.harnessId) ?? {
        harnessId: row.harnessId,
        sessionsCount: 0,
        runsCount: 0,
        spendUsd: 0,
        totalTokens: 0,
        prsCreatedCount: 0,
        prsMergedCount: 0,
        costPerPrUsd: null,
      }
      existingHarness.sessionsCount++
      existingHarness.runsCount += row.runsCount
      existingHarness.spendUsd += row.spendUsd
      existingHarness.totalTokens += row.totalTokens
      existingHarness.prsCreatedCount += row.prs.length
      existingHarness.prsMergedCount += rowMerged
      harnessAgg.set(row.harnessId, existingHarness)

      const modelBucket = modelSpend.get(row.modelId) ?? {
        provider: inferProviderFromModel(row.modelId),
        spendUsd: 0,
        totalTokens: 0,
        sessions: new Set<string>(),
        runs: 0,
      }
      modelBucket.sessions.add(row.id)
      modelBucket.runs += row.runsCount
      modelSpend.set(row.modelId, modelBucket)
    }

    const features: UsageAnalyticsFeatureRow[] = USAGE_ANALYTICS_FEATURES.map(feature => {
      const entry = featureAgg.get(feature)!
      return {
        ...entry,
        shareOfSpend: totalSpendUsd > 0 ? entry.spendUsd / totalSpendUsd : 0,
        costPerPrUsd: ratio(entry.spendUsd, entry.prsCreatedCount),
        costPerMergedPrUsd: ratio(entry.spendUsd, entry.prsMergedCount),
      }
    })

    const users: UsageAnalyticsUserRow[] = [...userAgg.values()]
      .map(entry => ({
        ...entry,
        mergeRate: ratio(entry.prsMergedCount, entry.prsCreatedCount),
        costPerPrUsd: ratio(entry.spendUsd, entry.prsCreatedCount),
        costPerMergedPrUsd: ratio(entry.spendUsd, entry.prsMergedCount),
        costPerSessionUsd: ratio(entry.spendUsd, entry.sessionsCount),
      }))
      .sort((a, b) => b.sessionsCount - a.sessionsCount || b.spendUsd - a.spendUsd)

    const harnesses: UsageAnalyticsHarnessRow[] = [...harnessAgg.values()]
      .map(entry => ({
        ...entry,
        costPerPrUsd: ratio(entry.spendUsd, entry.prsCreatedCount),
      }))
      .sort((a, b) => b.spendUsd - a.spendUsd || b.sessionsCount - a.sessionsCount)

    const models: UsageAnalyticsModelRow[] = [...modelSpend.entries()]
      .map(([modelId, entry]) => ({
        modelId,
        provider: entry.provider,
        sessionsCount: entry.sessions.size,
        runsCount: entry.runs,
        spendUsd: entry.spendUsd,
        totalTokens: entry.totalTokens,
        shareOfSpend: totalSpendUsd > 0 ? entry.spendUsd / totalSpendUsd : 0,
      }))
      .sort((a, b) => b.spendUsd - a.spendUsd || b.sessionsCount - a.sessionsCount)

    return {
      range: {
        days: window.days,
        startDate: window.startDate,
        endDate: window.endDate,
        previousStartDate: window.previousStartDate,
        previousEndDate: window.previousEndDate,
      },
      scope: {
        effective: effectiveScope,
        canViewAll,
      },
      gateway: {
        source: spendResult.source,
        ...(spendResult.message ? { message: spendResult.message } : {}),
        ...(spendResult.truncated ? { truncated: true } : {}),
      },
      summary: {
        totalSpendUsd,
        previousSpendUsd: spendResult.source === "litellm" ? previousSpendUsd : null,
        totalTokens,
        promptTokens,
        completionTokens,
        sessionsCount: currentSessions.length,
        previousSessionsCount: previousSessions.length,
        activeUsersCount: activeUsers.size,
        manualSessionsCount,
        automatedSessionsCount,
        botSessionsCount,
        prsCreatedCount,
        prsMergedCount,
        prsOpenCount,
        prsCleanCount,
        prsClosedCount,
        mergeRate: ratio(prsMergedCount, prsCreatedCount),
        sessionsWithPrCount,
        sessionsWithPrRate: ratio(sessionsWithPrCount, currentSessions.length),
        costPerPrUsd: ratio(totalSpendUsd, prsCreatedCount),
        costPerMergedPrUsd: ratio(totalSpendUsd, prsMergedCount),
        costPerSessionUsd: ratio(totalSpendUsd, currentSessions.length),
        prsMergedPerDay: prsMergedCount / window.days,
      },
      features,
      daily: window.dateKeys.map(date => dailyMap.get(date)!),
      sessions: sessionRows,
      users,
      models,
      harnesses,
      filters,
    }
  }

  private collectFilters(sessions: Session[], teamAliases: Map<string, string>) {
    const teamIds = new Set<string>()
    const harnessIds = new Set<string>()
    for (const session of sessions) {
      if (session.teamId) teamIds.add(session.teamId)
      if (session.harnessId) harnessIds.add(session.harnessId)
    }
    return {
      teams: [...teamIds]
        .map(id => ({ id, label: teamAliases.get(id) ?? id }))
        .sort((a, b) => a.label.localeCompare(b.label)),
      harnesses: [...harnessIds].sort((a, b) => a.localeCompare(b)),
      features: [...USAGE_ANALYTICS_FEATURES],
    }
  }
}
