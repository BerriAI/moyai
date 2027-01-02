import type {
  UsageAnalyticsDays,
  UsageAnalyticsFeature,
  UsageAnalyticsResponse,
  UsageAnalyticsScope,
  UsageAnalyticsSessionRow,
} from "@moyai/shared"

/** How many rows a long table draws at first, and how many each "Show more" adds. */
export const ROW_STEP = 100

/** How far a table has been opened. `key` names the list it was opened for. */
export interface RowWindow { key: string; count: number }

/**
 * How many rows of the list named `key` to draw. A different list, such as another search, sort or filter,
 * starts from the first step again. The rows themselves are searched and sorted in full before this cuts them.
 */
export function visibleCount(held: RowWindow, key: string): number {
  return held.key === key ? held.count : ROW_STEP
}

export function showMoreRows(held: RowWindow, key: string): RowWindow {
  return { key, count: visibleCount(held, key) + ROW_STEP }
}

export type UsageSessionSortKey = "spendUsd" | "costPerPrUsd" | "costPerMergedPrUsd" | "prs" | "runsCount" | "totalTokens" | "createdAt"

export function searchUsageSessions(
  rows: UsageAnalyticsSessionRow[],
  search: string,
  featureLabel: (feature: UsageAnalyticsFeature) => string,
): UsageAnalyticsSessionRow[] {
  const q = search.trim().toLowerCase()
  if (!q) return rows
  return rows.filter(session =>
    session.title.toLowerCase().includes(q)
    || session.userName.toLowerCase().includes(q)
    || (session.userEmail ?? "").toLowerCase().includes(q)
    || session.harnessId.toLowerCase().includes(q)
    || session.modelId.toLowerCase().includes(q)
    || featureLabel(session.feature).toLowerCase().includes(q)
    || session.prs.some(pr => `${pr.repository}#${pr.prNumber}`.toLowerCase().includes(q)))
}

function sessionSortValue(row: UsageAnalyticsSessionRow, by: UsageSessionSortKey): number {
  if (by === "prs") return row.prs.length
  if (by === "costPerPrUsd") return row.costPerPrUsd ?? -1
  if (by === "costPerMergedPrUsd") return row.costPerMergedPrUsd ?? -1
  if (by === "createdAt") return Date.parse(row.createdAt)
  return row[by]
}

/** Returns a sorted copy. Each row's value is read once, so sorting thousands by date parses each date once. */
export function sortUsageSessions(
  rows: UsageAnalyticsSessionRow[],
  by: UsageSessionSortKey,
  direction: "desc" | "asc",
): UsageAnalyticsSessionRow[] {
  const dir = direction === "desc" ? -1 : 1
  return rows
    .map(row => ({ row, value: sessionSortValue(row, by) }))
    .sort((a, b) => (a.value - b.value) * dir)
    .map(entry => entry.row)
}

export interface UsageQuery {
  days: UsageAnalyticsDays
  scope: UsageAnalyticsScope
  feature: UsageAnalyticsFeature | ""
  teamId: string
  harnessId: string
  timeZone: string
}

export function usageQueryKey(query: UsageQuery): string {
  return JSON.stringify([query.days, query.scope, query.feature, query.teamId, query.harnessId, query.timeZone])
}

/**
 * One response can be several megabytes once parsed, so only a few are held: enough to move between the date
 * ranges and back without a blank page.
 */
export const USAGE_CACHE_LIMIT = 6

/**
 * The last response for each query, least recently used dropped first. Everything held belongs to one viewer:
 * reading or writing as another drops it all first, so signing in as someone else without a page reload never
 * shows them what the last account saw.
 */
export function createUsageCache<Response = UsageAnalyticsResponse>(limit = USAGE_CACHE_LIMIT) {
  const entries = new Map<string, Response>()
  let owner: string | undefined
  const claim = (viewer: string) => {
    if (viewer === owner) return
    entries.clear()
    owner = viewer
  }
  return {
    get(viewer: string, key: string): Response | undefined {
      claim(viewer)
      const held = entries.get(key)
      if (held === undefined) return undefined
      entries.delete(key)
      entries.set(key, held)
      return held
    },
    set(viewer: string, key: string, response: Response): void {
      claim(viewer)
      entries.delete(key)
      entries.set(key, response)
      for (const oldest of entries.keys()) {
        if (entries.size <= limit) break
        entries.delete(oldest)
      }
    },
  }
}

/**
 * Held in memory only, for as long as the page is open. It names other people and what they spent, so it is
 * never written to storage.
 */
export const usageCache = createUsageCache()

/**
 * What the page draws under its filters. The first load's line, once shown, stays for its minimum time even
 * when the answer has arrived, so it never flashes.
 */
export function usageBody(hasData: boolean, loadingShown: boolean): "loading" | "nothing" | "data" {
  if (loadingShown) return "loading"
  return hasData ? "data" : "nothing"
}
