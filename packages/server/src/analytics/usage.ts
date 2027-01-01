import {
  USAGE_ANALYTICS_FEATURES,
  type GatewayMcpServer,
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
import { can } from "../auth/roles.js"
import type { DirectoryUser, SessionPullRequest, Store } from "../db/store.js"
import type { GatewaySpendFetcher, GatewaySpendEntry } from "../gateway/spend.js"
import { readTeamAliases } from "../team-aliases.js"
import { hyphenatedPrefixes, rankToolUse } from "./tools.js"

/** Tool name prefixes of gateway MCP servers with a hyphen in their name, as seen by any viewer. */
export const MCP_PREFIXES_KEY = "analytics.mcp-hyphenated-prefixes"
const MCP_PREFIXES_LIMIT = 500

const MS_PER_DAY = 86_400_000

interface DateWindow {
  days: UsageAnalyticsDays
  timeZone: string
  startDate: string
  endDate: string
  previousStartDate: string
  previousEndDate: string
  /** Lower bound for "could have spent since the previous window started"; padded so any zone is covered. */
  previousStartMs: number
  dateKeys: string[]
}

interface SessionSpendAccumulator {
  spendUsd: number
  totalTokens: number
  promptTokens: number
  completionTokens: number
}

const ZONE_PAD_MS = 14 * 60 * 60 * 1000

export function resolveTimeZone(timeZone: string | undefined): string {
  if (!timeZone) return "UTC"
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone
  } catch {
    return "UTC"
  }
}

const dateKeyFormatters = new Map<string, Intl.DateTimeFormat>()

/** YYYY-MM-DD calendar date of an instant in the given IANA zone. */
export function dateKeyInZone(instant: Date | number | string, timeZone: string): string {
  let formatter = dateKeyFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    dateKeyFormatters.set(timeZone, formatter)
  }
  const date = instant instanceof Date ? instant : new Date(instant)
  if (Number.isNaN(date.getTime())) return ""
  return formatter.format(date)
}

function shiftDateKey(key: string, deltaDays: number): string {
  return new Date(Date.parse(`${key}T00:00:00Z`) + deltaDays * MS_PER_DAY).toISOString().slice(0, 10)
}

function buildDateWindow(days: UsageAnalyticsDays, now: Date, timeZone: string): DateWindow {
  const endDate = dateKeyInZone(now, timeZone)
  const startDate = shiftDateKey(endDate, -(days - 1))
  const previousEndDate = shiftDateKey(startDate, -1)
  const previousStartDate = shiftDateKey(previousEndDate, -(days - 1))

  const dateKeys: string[] = []
  for (let i = 0; i < days; i++) dateKeys.push(shiftDateKey(startDate, i))

  return {
    days,
    timeZone,
    startDate,
    endDate,
    previousStartDate,
    previousEndDate,
    previousStartMs: Date.parse(`${previousStartDate}T00:00:00Z`) - ZONE_PAD_MS,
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

/** Subagents started by an automation, at any depth, count toward that automation. */
function startedByAutomation(session: Session, sessionsById: Map<string, Session>): boolean {
  const seen = new Set<string>()
  let current: Session | undefined = session
  while (current && !seen.has(current.id)) {
    if (current.automationId) return true
    seen.add(current.id)
    current = current.parentSessionId ? sessionsById.get(current.parentSessionId) : undefined
  }
  return false
}

function sessionFeature(session: Session, sessionsById: Map<string, Session>): UsageAnalyticsFeature {
  if (startedByAutomation(session, sessionsById)) return "automations"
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

/** GitHub repositories are owner/name. GitLab ones carry their host: host/group/project. */
function pullRequestUrl(pr: SessionPullRequest): string {
  const segments = pr.repository.split("/")
  const path = segments.map(encodeURIComponent).join("/")
  return segments.length === 2
    ? `https://github.com/${path}/pull/${pr.prNumber}`
    : `https://${path}/-/merge_requests/${pr.prNumber}`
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
    /** Other people's sessions the viewer may still open, such as a Slack thread they take part in. */
    private readonly openable?: (viewer: AuthUser, sessions: Session[]) => Promise<Set<string>>,
    /** The viewer's gateway connectors, for their names and logos. Rankings work without it. */
    private readonly listMcpServers?: (userId: string) => Promise<GatewayMcpServer[]>,
  ) {}

  /** `acting` is an agent calling as the user. It never sees incognito sessions, as on the session routes. */
  async getUsage(user: AuthUser, query: UsageAnalyticsQuery, acting = false): Promise<UsageAnalyticsResponse> {
    const canViewAll = can(user, "usage.view-all")
    const effectiveScope: UsageAnalyticsScope = canViewAll && query.scope === "all" ? "all" : "mine"
    const timeZone = resolveTimeZone(query.timeZone)
    const now = this.now()
    const window = buildDateWindow(query.days, now, timeZone)
    // LiteLLM rolls spend up by UTC day and gives no finer grain, so a UTC day counts as the viewer's
    // same-named day: spend within a zone offset of midnight lands one day off, at the range edges too.
    // When UTC is already past the viewer's today, fetch that UTC day too and count it toward the
    // viewer's today so in-progress spend isn't dropped.
    const utcToday = now.toISOString().slice(0, 10)
    const spendEndDate = utcToday > window.endDate ? utcToday : window.endDate
    const spendDateKey = (date: string) => (date > window.endDate ? window.endDate : date)

    const [listedSessions, directoryUsers, teamAliases] = await Promise.all([
      this.store.listSessions(effectiveScope === "mine" ? user.id : undefined),
      canViewAll ? this.store.listUsers() : Promise.resolve<DirectoryUser[]>([]),
      readTeamAliases(this.store),
    ])

    // Incognito sessions stay private to their owner. Their spend still counts in the untagged workspace total.
    const allScopedSessions = listedSessions
      .filter(session => !session.incognito || (!acting && session.userId === user.id))
    const filters = this.collectFilters(allScopedSessions, teamAliases)
    const sessionsById = new Map(allScopedSessions.map(session => [session.id, session]))
    const filteredSessions = allScopedSessions.filter(session => {
      if (query.feature && sessionFeature(session, sessionsById) !== query.feature) return false
      if (query.teamId && session.teamId !== query.teamId) return false
      if (query.harnessId && session.harnessId !== query.harnessId) return false
      return true
    })

    // Only sessions that could have spent in either window need a per-session rollup lookup.
    const spendSessionIds = filteredSessions
      .filter(session => Date.parse(session.lastActiveAt || session.createdAt) >= window.previousStartMs)
      .map(session => session.id)
    const isUnfilteredAllScope = effectiveScope === "all" && !query.feature && !query.teamId && !query.harnessId
    const spendResult = await this.spendClient.fetchSpend({
      startDate: window.previousStartDate,
      endDate: spendEndDate,
      sessionIds: spendSessionIds,
      // With every session in view there is no need to name each one to the gateway.
      allSessions: isUnfilteredAllScope,
      userId: user.id,
      refresh: query.refresh,
    })

    const createdDayBySession = new Map(filteredSessions.map(session => [session.id, dateKeyInZone(session.createdAt, timeZone)]))
    const currentSessions = filteredSessions.filter(session => {
      const day = createdDayBySession.get(session.id)!
      return day >= window.startDate && day <= window.endDate
    })
    const previousSessions = filteredSessions.filter(session => {
      const day = createdDayBySession.get(session.id)!
      return day >= window.previousStartDate && day <= window.previousEndDate
    })

    const currentSessionIds = new Set(currentSessions.map(session => session.id))

    const usersById = new Map<string, DirectoryUser>()
    // Single sign-on sessions are owned by a team-scoped sign-in ID, which the directory row lists in grantIds.
    for (const entry of directoryUsers) {
      for (const grantId of entry.grantIds) usersById.set(grantId, entry)
    }
    for (const entry of directoryUsers) usersById.set(entry.id, entry)

    const filteredSessionMap = new Map<string, Session>(filteredSessions.map(s => [s.id, s]))
    const sessionSpend = new Map<string, SessionSpendAccumulator>()
    const dailySpend = new Map<string, { spendUsd: number; totalTokens: number; spendByFeature: Record<UsageAnalyticsFeature, number> }>()
    const modelSpend = new Map<string, { provider: string; spendUsd: number; totalTokens: number; sessions: Set<string>; runs: number }>()
    const addModelSpend = (model: string, provider: string, spendUsd: number, tokens: number) => {
      const bucket = modelSpend.get(model) ?? {
        provider: provider || inferProviderFromModel(model),
        spendUsd: 0,
        totalTokens: 0,
        sessions: new Set<string>(),
        runs: 0,
      }
      bucket.spendUsd += spendUsd
      bucket.totalTokens += tokens
      modelSpend.set(model, bucket)
    }

    let totalSpendUsd = 0
    let previousSpendUsd = 0
    let totalTokens = 0
    let promptTokens = 0
    let completionTokens = 0

    for (const rawEntry of spendResult.entries) {
      const entry = { ...rawEntry, date: spendDateKey(rawEntry.date) }
      const inCurrent = entry.date >= window.startDate && entry.date <= window.endDate
      const inPrevious = entry.date >= window.previousStartDate && entry.date <= window.previousEndDate
      if (!inCurrent && !inPrevious) continue

      const matchedSession = entry.sessionId ? filteredSessionMap.get(entry.sessionId) : undefined
      const belongsToScope = Boolean(matchedSession) || (
        isUnfilteredAllScope && this.isMoyaiLog(entry) && !entry.sessionId
      )
      if (!belongsToScope) continue

      if (inPrevious) {
        previousSpendUsd += entry.spendUsd
        continue
      }

      totalSpendUsd += entry.spendUsd
      totalTokens += entry.totalTokens
      promptTokens += entry.promptTokens
      completionTokens += entry.completionTokens

      const entryFeature: UsageAnalyticsFeature = matchedSession
        ? sessionFeature(matchedSession, sessionsById)
        : "sessions"
      const dayBucket = dailySpend.get(entry.date) ?? {
        spendUsd: 0,
        totalTokens: 0,
        spendByFeature: emptyFeatureSpend(),
      }
      dayBucket.spendUsd += entry.spendUsd
      dayBucket.totalTokens += entry.totalTokens
      dayBucket.spendByFeature[entryFeature] += entry.spendUsd
      dailySpend.set(entry.date, dayBucket)

      if (matchedSession) {
        const acc = sessionSpend.get(matchedSession.id) ?? {
          spendUsd: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0,
        }
        acc.spendUsd += entry.spendUsd
        acc.totalTokens += entry.totalTokens
        acc.promptTokens += entry.promptTokens
        acc.completionTokens += entry.completionTokens
        sessionSpend.set(matchedSession.id, acc)
        // Rollups don't split a session's spend by model, so count the session under its configured model.
        if (matchedSession.modelId) {
          addModelSpend(matchedSession.modelId, "", 0, 0)
          modelSpend.get(matchedSession.modelId)!.sessions.add(matchedSession.id)
        }
      }

      // Session-attributed spend gets its model split from spendResult.sessionModels below.
      if (!entry.model) continue
      addModelSpend(entry.model, entry.provider, entry.spendUsd, entry.totalTokens)
    }

    for (const row of spendResult.sessionModels ?? []) {
      if (row.date < window.startDate || spendDateKey(row.date) > window.endDate) continue
      addModelSpend(row.model, row.provider, row.spendUsd, row.totalTokens)
    }

    // Older sessions that spent in the range get a row too, so user, harness and CSV costs add up to the total.
    const rowSessions = filteredSessions.filter(session => currentSessionIds.has(session.id) || sessionSpend.has(session.id))
    const rowSessionIds = rowSessions.map(session => session.id)
    // Padded so the first local day is covered in any zone. Days outside the range are dropped after.
    const windowStartMs = Date.parse(`${window.startDate}T00:00:00Z`) - ZONE_PAD_MS
    const othersSessions = rowSessions.filter(session => session.userId !== user.id)
    const [pullRequests, runCounts, openableIds, toolUse, mcpServers] = await Promise.all([
      this.store.listSessionPullRequests(rowSessionIds),
      this.store.countRunsBySession(rowSessionIds),
      // A failed check only costs the link: the title still shows as text.
      this.openable && othersSessions.length && !acting
        ? this.openable(user, othersSessions).catch(() => new Set<string>())
        : Promise.resolve(new Set<string>()),
      // Any session still active in the range may have made calls in it, however old it is.
      this.store.countToolUse(
        filteredSessions.filter(session => Date.parse(session.lastActiveAt || session.createdAt) >= windowStartMs).map(session => session.id),
        new Date(windowStartMs), timeZone,
      ),
      this.listMcpServers?.(user.id).catch(() => []) ?? [],
    ])

    // One person can own sessions under several sign-in IDs; count them once.
    const tools = rankToolUse(
      toolUse,
      new Map(filteredSessions.map(session => [session.id, usersById.get(session.userId)?.id ?? session.userId])),
      window.dateKeys,
      mcpServers,
      await this.hyphenatedMcpPrefixes(mcpServers),
    )

    // A pull request belongs to every session that published it, not only the latest one.
    const prsBySession = new Map<string, SessionPullRequest[]>()
    for (const pr of pullRequests) {
      for (const sessionId of new Set([pr.sessionId, ...(pr.sessionIds ?? [])])) {
        const bucket = prsBySession.get(sessionId)
        if (bucket) bucket.push(pr)
        else prsBySession.set(sessionId, [pr])
      }
    }

    const sessionRows: UsageAnalyticsSessionRow[] = rowSessions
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
          feature: sessionFeature(session, sessionsById),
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
          createdInRange: currentSessionIds.has(session.id),
          canOpen: session.userId === user.id || openableIds.has(session.id),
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

    // Overall totals count a pull request once, even when several sessions published it.
    const countedPrs = new Set<string>()
    // User, feature and harness buckets each count a pull request once too.
    const bucketPrs = new Map<string, Set<string>>()
    const firstInBucket = (bucket: string, prKey: string) => {
      const seen = bucketPrs.get(bucket) ?? new Set<string>()
      bucketPrs.set(bucket, seen)
      if (seen.has(prKey)) return false
      seen.add(prKey)
      return true
    }
    // Oldest first, so a shared pull request lands on the day of the session that published it first.
    const rowsByCreation = [...sessionRows].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    for (const row of rowsByCreation) {
      // An older session adds its spend in the range, but not to session or pull request counts.
      const created = row.createdInRange
      const rowPrs = created ? row.prs : []
      activeUsers.add(row.userId)
      if (created) {
        if (row.origin === "automation") automatedSessionsCount++
        else if (row.origin === "bot") botSessionsCount++
        else manualSessionsCount++
      }

      const dayKey = createdDayBySession.get(row.id) ?? dateKeyInZone(row.createdAt, timeZone)
      const dayPoint = created ? dailyMap.get(dayKey) : undefined
      if (dayPoint) {
        dayPoint.sessionsCount++
        if (row.origin === "automation") dayPoint.automatedSessionsCount++
        else if (row.origin === "bot") dayPoint.botSessionsCount++
        else dayPoint.manualSessionsCount++
      }

      if (rowPrs.length > 0) sessionsWithPrCount++
      let rowMerged = 0
      const prsCreatedIn = { feature: 0, user: 0, harness: 0 }
      const prsMergedIn = { feature: 0, user: 0, harness: 0 }
      for (const pr of rowPrs) {
        const merged = pr.status === "merged"
        if (merged) rowMerged++
        const key = `${pr.repository.toLowerCase()}#${pr.prNumber}`
        if (firstInBucket(`feature:${row.feature}`, key)) { prsCreatedIn.feature++; if (merged) prsMergedIn.feature++ }
        if (firstInBucket(`user:${row.userId}`, key)) { prsCreatedIn.user++; if (merged) prsMergedIn.user++ }
        if (firstInBucket(`harness:${row.harnessId}`, key)) { prsCreatedIn.harness++; if (merged) prsMergedIn.harness++ }
        if (countedPrs.has(key)) continue
        countedPrs.add(key)
        prsCreatedCount++
        if (pr.status === "merged") {
          prsMergedCount++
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
      if (created) featureRow.sessionsCount++
      featureRow.prsCreatedCount += prsCreatedIn.feature
      featureRow.prsMergedCount += prsMergedIn.feature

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
      if (created) existingUser.sessionsCount++
      existingUser.prsCreatedCount += prsCreatedIn.user
      existingUser.prsMergedCount += prsMergedIn.user
      existingUser.spendUsd += row.spendUsd
      existingUser.totalTokens += row.totalTokens
      if (created) existingUser.sessionsBySize[row.sizeBucket]++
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
      if (created) existingHarness.sessionsCount++
      existingHarness.runsCount += row.runsCount
      existingHarness.spendUsd += row.spendUsd
      existingHarness.totalTokens += row.totalTokens
      existingHarness.prsCreatedCount += prsCreatedIn.harness
      existingHarness.prsMergedCount += prsMergedIn.harness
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
        timeZone,
      },
      scope: {
        effective: effectiveScope,
        canViewAll,
      },
      gateway: {
        source: spendResult.source,
        ...(spendResult.message ? { message: spendResult.message } : {}),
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
      mcps: tools.mcps,
      skills: tools.skills,
      toolsDaily: tools.daily,
      filters,
    }
  }

  /**
   * A tool name cannot show where a hyphenated server name ends, and each viewer's gateway list can
   * differ. So the hyphenated names any viewer has been shown are kept, and everyone's calls are
   * grouped with the same list. Only the names are stored.
   */
  private async hyphenatedMcpPrefixes(servers: GatewayMcpServer[]): Promise<string[]> {
    const read = async (store: Pick<Store, "getSetting">) => {
      const saved = (await store.getSetting(MCP_PREFIXES_KEY))?.value.prefixes
      return Array.isArray(saved) ? saved.filter((prefix): prefix is string => typeof prefix === "string") : []
    }
    // A failed read fails the report, like any other store read: ranking without the shared list
    // would quietly regroup servers for this one response.
    const known = await read(this.store)
    const fresh = hyphenatedPrefixes(servers)
    if (fresh.every(prefix => known.includes(prefix))) return known
    const merge = (current: string[]) => [...current, ...fresh.filter(prefix => !current.includes(prefix))].slice(-MCP_PREFIXES_LIMIT)
    // Read and write under the setting's lock, so two viewers learning different names both keep theirs.
    // A failed save only delays sharing the new names. This response still uses the shared list.
    return this.store.withSettingLock(MCP_PREFIXES_KEY, async locked => {
      const all = merge(await read(locked))
      await locked.putSetting(MCP_PREFIXES_KEY, { prefixes: all })
      return all
    }).catch(() => merge(known))
  }

  private isMoyaiLog(entry: GatewaySpendEntry): boolean {
    return entry.tags.some(tag => tag.toLowerCase() === "moyai" || tag.toLowerCase().startsWith("moyai:"))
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
