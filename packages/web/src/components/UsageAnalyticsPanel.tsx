import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BarChart3,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  MessageSquare,
  RefreshCw,
} from "lucide-react"
import {
  USAGE_ANALYTICS_DAYS,
  USAGE_ANALYTICS_FEATURES,
  USAGE_SESSION_SIZE_BUCKETS,
  type UsageAnalyticsDailyPoint,
  type UsageAnalyticsDays,
  type UsageAnalyticsFeature,
  type UsageAnalyticsResponse,
  type UsageAnalyticsScope,
  type UsageSessionSizeBucket,
  type UsageSessionSizeCounts,
} from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { EmptyState, ErrorNotice, PanelHeader, SearchField } from "./ManagementUI"
import { HarnessLogo } from "./HarnessLogo"
import { SearchSelect } from "./SearchSelect"
import { axisTicks, formatAxisUsd, formatCompactNumber, formatDelta, formatUsd, sortByNumber } from "./usageFormat"
import "./management.css"
import "./analytics.css"

type BreakdownTab = "users" | "sessions" | "models"
type SessionSortKey = "spendUsd" | "costPerPrUsd" | "costPerMergedPrUsd" | "prs" | "runsCount" | "totalTokens" | "createdAt"
type UserSortKey = "sessionsCount" | "spendUsd" | "costPerSessionUsd" | "costPerPrUsd" | "costPerMergedPrUsd"

const FEATURE_META: Record<UsageAnalyticsFeature, { label: string; color: string }> = {
  bots: { label: "Bots", color: "var(--an-bots)" },
  sessions: { label: "Sessions", color: "var(--an-sessions)" },
  automations: { label: "Automations", color: "var(--an-automations)" },
  subagents: { label: "Subagents", color: "var(--an-subagents)" },
}

const SIZE_BUCKET_META: Record<UsageSessionSizeBucket, { label: string; range: string; color: string }> = {
  xs: { label: "XS", range: "< $1", color: "#2563eb" },
  s: { label: "S", range: "$1-$5", color: "#16a34a" },
  m: { label: "M", range: "$5-$15", color: "#ca8a04" },
  l: { label: "L", range: "$15-$50", color: "#ea580c" },
  xl: { label: "XL", range: "$50+", color: "#dc2626" },
}

function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "–"
  return `${Math.round(value * 100)}%`
}

const VIEWER_TIME_ZONE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
})()

/** Formats a YYYY-MM-DD calendar key (already bucketed in the viewer's zone by the server). */
function formatShortDate(isoDate: string): string {
  const parsed = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return isoDate
  return parsed.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
}

/** Formats an ISO timestamp as a calendar date in the viewer's local zone. */
function formatLocalDate(timestamp: string): string {
  const parsed = new Date(timestamp)
  if (Number.isNaN(parsed.getTime())) return timestamp
  return parsed.toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

function timeZoneLabel(timeZone: string): string {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" })
      .formatToParts(new Date())
      .find(p => p.type === "timeZoneName")
    return part?.value || timeZone
  } catch {
    return timeZone
  }
}

function exportSessionsCsv(data: UsageAnalyticsResponse) {
  const headers = [
    "Session ID",
    "Title",
    "Feature",
    "User",
    "Email",
    "Team",
    "Harness",
    "Model",
    "Runs",
    "Tokens",
    "Spend (USD)",
    "PRs Created",
    "PRs Merged",
    "Cost per PR (USD)",
    "Cost per Merged PR (USD)",
    "Created At",
  ]
  const escapeCell = (value: string | number | null) => {
    const raw = value === null ? "" : String(value)
    const str = typeof value === "string" && /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw
    return /[",\n]/.test(str) ? `"${str.replace(/"/g, "\"\"")}"` : str
  }
  const rows = data.sessions.map(session => {
    const merged = session.prs.filter(pr => pr.status === "merged").length
    return [
      session.id,
      session.title,
      FEATURE_META[session.feature].label,
      session.userName,
      session.userEmail ?? "",
      session.teamLabel ?? "",
      session.harnessId,
      session.modelId,
      session.runsCount,
      session.totalTokens,
      session.spendUsd.toFixed(4),
      session.prs.length,
      merged,
      session.costPerPrUsd !== null ? session.costPerPrUsd.toFixed(4) : "",
      session.costPerMergedPrUsd !== null ? session.costPerMergedPrUsd.toFixed(4) : "",
      session.createdAt,
    ].map(escapeCell).join(",")
  })
  const csv = [headers.join(","), ...rows].join("\n")
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = `moyai-usage-${data.range.startDate}-to-${data.range.endDate}.csv`
  link.click()
  URL.revokeObjectURL(url)
}

function UserDetail({ email, team }: { email: string | null; team: string | null }) {
  const detail = [email, team].filter(Boolean).join(" · ")
  return detail ? <span className="an-sub" title={detail}>{detail}</span> : null
}

function SizeDistributionBar({
  counts,
  expanded,
}: {
  counts: UsageSessionSizeCounts
  expanded: boolean
}) {
  const total = USAGE_SESSION_SIZE_BUCKETS.reduce((sum, key) => sum + counts[key], 0)
  if (total === 0) {
    return <span className="an-empty-cell">–</span>
  }
  const tooltip = USAGE_SESSION_SIZE_BUCKETS
    .filter(key => counts[key] > 0)
    .map(key => `${SIZE_BUCKET_META[key].label} (${SIZE_BUCKET_META[key].range}): ${counts[key]}`)
    .join(" · ")

  return (
    <div className="an-size-cell" title={tooltip}>
      <div className="an-size-bar" aria-label={tooltip}>
        {USAGE_SESSION_SIZE_BUCKETS.map(key => {
          const count = counts[key]
          if (count <= 0) return null
          return (
            <span
              key={key}
              className="an-size-seg"
              style={{
                width: `${(count / total) * 100}%`,
                backgroundColor: SIZE_BUCKET_META[key].color,
              }}
            />
          )
        })}
      </div>
      {expanded && (
        <div className="an-size-counts">
          {USAGE_SESSION_SIZE_BUCKETS.map(key => counts[key] > 0 ? (
            <span key={key} className="an-size-count-chip">
              <i style={{ backgroundColor: SIZE_BUCKET_META[key].color }} />
              {SIZE_BUCKET_META[key].label} {counts[key]}
            </span>
          ) : null)}
        </div>
      )}
    </div>
  )
}

type SortDirection = "asc" | "desc"

function useSort<K extends string>(initial: K) {
  const [sort, setSort] = useState<{ key: K; direction: SortDirection }>({ key: initial, direction: "desc" })
  const toggle = (key: K) => setSort(prev => ({
    key, direction: prev.key === key && prev.direction === "desc" ? "asc" : "desc",
  }))
  return { ...sort, toggle }
}

function SortHeader<K extends string>({ sort, column, numeric = true, children }: {
  sort: { key: K; direction: SortDirection; toggle: (key: K) => void }
  column: K
  numeric?: boolean
  children: React.ReactNode
}) {
  const active = sort.key === column
  const Icon = active && sort.direction === "asc" ? ArrowUp : ArrowDown
  return (
    <th className={numeric ? "num" : undefined} aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : undefined}>
      <button type="button" className={active ? "active" : undefined} onClick={() => sort.toggle(column)}>
        {children} <Icon size={12} aria-hidden />
      </button>
    </th>
  )
}

const PAGE_SIZE = 50

function ShowMore({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  if (total <= shown) return null
  return (
    <div className="an-show-more">
      <span>Showing {shown} of {total.toLocaleString("en-US")}</span>
      <Button variant="secondary" size="sm" onClick={onMore}>Show {Math.min(PAGE_SIZE, total - shown)} more</Button>
    </div>
  )
}

type ChartMode = "daily" | "cumulative"
type ChartPoint = Pick<UsageAnalyticsDailyPoint, "date" | "spendByFeature" | "sessionsCount" | "prsCreatedCount" | "prsMergedCount"> & { total: number }

function chartPoints(daily: UsageAnalyticsDailyPoint[], mode: ChartMode): ChartPoint[] {
  const running = { bots: 0, sessions: 0, automations: 0, subagents: 0 }
  return daily.map(point => {
    if (mode === "daily") return { ...point, total: point.spendUsd }
    for (const feature of USAGE_ANALYTICS_FEATURES) running[feature] += point.spendByFeature[feature] ?? 0
    return { ...point, total: point.cumulativeSpendUsd, spendByFeature: { ...running } }
  })
}

const CHART_HEIGHT = 260
const CHART_PAD = { left: 52, right: 4, top: 10, bottom: 28 }

function StackedSpendChart({
  daily,
  mode,
  selectedFeature,
}: {
  daily: UsageAnalyticsDailyPoint[]
  mode: ChartMode
  selectedFeature: UsageAnalyticsFeature | ""
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null)
  // Draw at the real pixel width so axis text keeps its size instead of scaling with the window.
  const [width, setWidth] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = wrapRef.current
    if (!node) return
    setWidth(node.clientWidth)
    const observer = new ResizeObserver(() => setWidth(node.clientWidth))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const visibleFeatures = selectedFeature ? [selectedFeature] : USAGE_ANALYTICS_FEATURES
  const points = useMemo(() => chartPoints(daily, mode), [daily, mode])
  const ticks = axisTicks(Math.max(0, ...points.map(point => point.total)))
  const top = ticks[ticks.length - 1]
  const plotW = Math.max(0, width - CHART_PAD.left - CHART_PAD.right)
  const plotH = CHART_HEIGHT - CHART_PAD.top - CHART_PAD.bottom
  const baseline = CHART_PAD.top + plotH
  const slotW = points.length > 0 ? plotW / points.length : plotW
  const barW = Math.max(2, Math.min(28, slotW * 0.7))
  const labelEvery = Math.max(1, Math.ceil(64 / Math.max(slotW, 1)))
  const center = (index: number) => CHART_PAD.left + (index + 0.5) * slotW

  const active = activeIndex !== null ? points[activeIndex] : undefined
  const tooltipLeft = activeIndex === null ? 0 : center(activeIndex)
  const tooltipOnLeft = tooltipLeft > width / 2

  function handleKey(event: React.KeyboardEvent) {
    if (event.key === "Escape") return setActiveIndex(null)
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
    if (!step || !points.length) return
    event.preventDefault()
    setActiveIndex(prev => Math.min(points.length - 1, Math.max(0, (prev ?? points.length - 1) + (prev === null ? 0 : step))))
  }

  return (
    <div
      ref={wrapRef}
      className="an-chart-wrap"
      role="group"
      tabIndex={0}
      aria-label={`${mode === "daily" ? "Daily" : "Cumulative"} spend by area. Use the left and right arrow keys to read each day.`}
      onKeyDown={handleKey}
      onBlur={() => setActiveIndex(null)}
      onPointerLeave={() => setActiveIndex(null)}
    >
      <svg className="an-chart-svg" width={width} height={CHART_HEIGHT} aria-hidden>
        {ticks.map(tick => {
          const y = baseline - (tick / top) * plotH
          return (
            <g key={tick}>
              <line x1={CHART_PAD.left} x2={width - CHART_PAD.right} y1={y} y2={y} className="an-chart-grid" />
              <text x={CHART_PAD.left - 10} y={y + 4} textAnchor="end" className="an-chart-axis">{formatAxisUsd(tick)}</text>
            </g>
          )
        })}
        {points.map((point, index) => {
          let y = baseline
          return (
            <g key={point.date} onPointerEnter={() => setActiveIndex(index)} onPointerDown={() => setActiveIndex(index)}>
              <rect
                x={CHART_PAD.left + index * slotW} y={CHART_PAD.top} width={slotW} height={plotH}
                className={activeIndex === index ? "an-chart-slot active" : "an-chart-slot"}
              />
              {visibleFeatures.map(feature => {
                const value = point.spendByFeature[feature] ?? 0
                if (value <= 0) return null
                const height = (value / top) * plotH
                y -= height
                // Leave a hairline of surface between stacked areas when there is room for it.
                return (
                  <rect key={feature} x={center(index) - barW / 2} y={y} width={barW}
                    height={height > 3 ? height - 1 : height} fill={FEATURE_META[feature].color} />
                )
              })}
              {(points.length - 1 - index) % labelEvery === 0 && center(index) - 22 >= CHART_PAD.left - 10 && (
                <text
                  x={index === points.length - 1 ? Math.min(center(index), width - 22) : center(index)}
                  y={CHART_HEIGHT - 8} textAnchor="middle" className="an-chart-axis"
                >
                  {formatShortDate(point.date)}
                </text>
              )}
            </g>
          )
        })}
      </svg>

      <div
        className="an-chart-tooltip" role="status" hidden={!active}
        style={tooltipOnLeft ? { right: width - tooltipLeft + slotW / 2 + 8 } : { left: tooltipLeft + slotW / 2 + 8 }}
      >
        {active && <>
          <div className="an-tooltip-row an-tooltip-head">
            <span>{mode === "cumulative" && "Through "}{formatShortDate(active.date)}</span>
            <b>{formatUsd(active.total)}</b>
          </div>
          {visibleFeatures.filter(feature => (active.spendByFeature[feature] ?? 0) > 0).map(feature => (
            <div key={feature} className="an-tooltip-row">
              <span><i style={{ backgroundColor: FEATURE_META[feature].color }} />{FEATURE_META[feature].label}</span>
              <b>{formatUsd(active.spendByFeature[feature])}</b>
            </div>
          ))}
          <p>
            {mode === "cumulative" && "That day: "}
            {active.sessionsCount} {active.sessionsCount === 1 ? "session" : "sessions"}, {active.prsCreatedCount} {active.prsCreatedCount === 1 ? "PR" : "PRs"} ({active.prsMergedCount} merged)
          </p>
        </>}
      </div>
    </div>
  )
}

export default function UsageAnalyticsPanel({
  onOpenSession,
}: {
  onOpenSession: (sessionId: string) => void
}) {
  const [days, setDays] = useState<UsageAnalyticsDays>(30)
  const [scope, setScope] = useState<UsageAnalyticsScope>("all")
  const [feature, setFeature] = useState<UsageAnalyticsFeature | "">("")
  const [teamId, setTeamId] = useState("")
  const [harnessId, setHarnessId] = useState("")
  const [tab, setTab] = useState<BreakdownTab>("users")
  const [search, setSearch] = useState("")
  const userSort = useSort<UserSortKey>("spendUsd")
  const sessionSort = useSort<SessionSortKey>("spendUsd")
  const [chartMode, setChartMode] = useState<ChartMode>("daily")
  const [shown, setShown] = useState(PAGE_SIZE)
  const [expandSizeLegend, setExpandSizeLegend] = useState(false)
  const [data, setData] = useState<UsageAnalyticsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const activeRequestRef = useRef<AbortController | null>(null)
  const requestSeqRef = useRef(0)

  const load = useCallback(async (forceRefresh = false) => {
    activeRequestRef.current?.abort()
    const controller = new AbortController()
    activeRequestRef.current = controller
    const seq = ++requestSeqRef.current

    setRefreshing(true)
    setError(null)
    try {
      const response = await api.getUsageAnalytics({
        days,
        scope,
        feature: feature || undefined,
        teamId: teamId || undefined,
        harnessId: harnessId || undefined,
        timeZone: VIEWER_TIME_ZONE,
        refresh: forceRefresh,
      }, controller.signal)
      if (seq !== requestSeqRef.current) return
      setData(response)
      if (!response.scope.canViewAll && scope === "all") setScope("mine")
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError" || seq !== requestSeqRef.current) return
      setError(err instanceof Error ? err.message : "Failed to load usage analytics")
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [days, scope, feature, teamId, harnessId])

  useEffect(() => {
    void load(false)
    return () => activeRequestRef.current?.abort()
  }, [load])

  const filteredUsers = useMemo(() => {
    if (!data) return []
    const q = search.trim().toLowerCase()
    const rows = q
      ? data.users.filter(user =>
          user.name.toLowerCase().includes(q)
          || (user.email ?? "").toLowerCase().includes(q)
          || (user.teamLabel ?? "").toLowerCase().includes(q))
      : data.users

    return sortByNumber(rows, user => user[userSort.key], userSort.direction)
  }, [data, search, userSort.key, userSort.direction])

  const filteredSessions = useMemo(() => {
    if (!data) return []
    const q = search.trim().toLowerCase()
    const rows = q
      ? data.sessions.filter(session =>
          session.title.toLowerCase().includes(q)
          || session.userName.toLowerCase().includes(q)
          || (session.userEmail ?? "").toLowerCase().includes(q)
          || session.harnessId.toLowerCase().includes(q)
          || session.modelId.toLowerCase().includes(q)
          || FEATURE_META[session.feature].label.toLowerCase().includes(q)
          || session.prs.some(pr => `${pr.repository}#${pr.prNumber}`.toLowerCase().includes(q)))
      : data.sessions

    const { key } = sessionSort
    return sortByNumber(rows, row => {
      if (key === "prs") return row.prs.length
      if (key === "createdAt") return Date.parse(row.createdAt)
      return row[key]
    }, sessionSort.direction)
  }, [data, search, sessionSort.key, sessionSort.direction])

  // A new list starts from its top again.
  useEffect(() => setShown(PAGE_SIZE), [tab, search, days, scope, feature, teamId, harnessId])
  const showMore = () => setShown(count => count + PAGE_SIZE)

  const spendDelta = data ? formatDelta(data.summary.totalSpendUsd, data.summary.previousSpendUsd) : null
  const harnessOptions = [
    { value: "", label: "All harnesses" },
    ...(data?.filters.harnesses ?? []).map(id => ({ value: id, label: id, icon: <HarnessLogo harnessId={id} size={15} /> })),
  ]

  return (
    <div className="an-panel">
      <div className="an-inner">
        <PanelHeader
          title="Usage analytics"
          description="Gateway spend by software factory area, user efficiency, and cost per pull request."
        >
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void load(true)}
            disabled={refreshing}
          >
            <RefreshCw size={14} className={refreshing ? "an-spin" : undefined} />
            Refresh
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => data && exportSessionsCsv(data)}
            disabled={!data || data.sessions.length === 0}
          >
            <Download size={14} />
            Export CSV
          </Button>
        </PanelHeader>

        <div className="an-controls">
          <div className="an-control-group">
            <SearchSelect
              label="Areas"
              options={[
                { value: "", label: "All areas" },
                ...USAGE_ANALYTICS_FEATURES.map(item => ({
                  value: item, label: FEATURE_META[item].label,
                  icon: <i className="an-legend-dot" style={{ backgroundColor: FEATURE_META[item].color }} />,
                })),
              ]}
              value={feature}
              onChange={setFeature}
            />

            <div className="an-segmented" role="group" aria-label="Date range">
              {USAGE_ANALYTICS_DAYS.map(option => (
                <button
                  key={option}
                  type="button"
                  className={days === option ? "active" : undefined}
                  aria-pressed={days === option}
                  onClick={() => setDays(option)}
                >
                  {option}d
                </button>
              ))}
            </div>

            {data?.scope.canViewAll && (
              <div className="an-segmented" role="group" aria-label="Usage scope">
                <button
                  type="button"
                  className={scope === "all" ? "active" : undefined}
                  aria-pressed={scope === "all"}
                  onClick={() => setScope("all")}
                >
                  All users
                </button>
                <button
                  type="button"
                  className={scope === "mine" ? "active" : undefined}
                  aria-pressed={scope === "mine"}
                  onClick={() => setScope("mine")}
                >
                  My usage
                </button>
              </div>
            )}

            {data && data.filters.teams.length > 0 && (
              <SearchSelect
                label="Teams"
                options={[{ value: "", label: "All teams" }, ...data.filters.teams.map(team => ({ value: team.id, label: team.label }))]}
                value={teamId}
                onChange={setTeamId}
              />
            )}

            {data && data.filters.harnesses.length > 0 && (
              <SearchSelect label="Harnesses" options={harnessOptions} value={harnessId} onChange={setHarnessId} />
            )}
          </div>

          {data && (
            <span className="an-range-label">
              {formatShortDate(data.range.startDate)} – {formatShortDate(data.range.endDate)} ({timeZoneLabel(data.range.timeZone ?? "UTC")})
            </span>
          )}
        </div>

        {error && <ErrorNotice>{error}</ErrorNotice>}

        {data?.gateway.source === "unavailable" && (
          <div className="an-banner" role="status">
            <AlertTriangle size={15} />
            <span>
              <strong>Gateway spend unavailable:</strong>{" "}
              {data.gateway.message || "Configure a LiteLLM Gateway to pull live spend."} Session and PR counts are still shown below.
            </span>
          </div>
        )}

        {loading && !data ? (
          <div className="an-loading">Loading usage analytics…</div>
        ) : !data ? null : (
          <div className={refreshing ? "an-results pending" : "an-results"} aria-busy={refreshing}>
            <section className="an-card an-hero-card" aria-label="Spend by software factory area">
              <div className="an-hero-top">
                <div className="an-hero-spend">
                  <div className="an-hero-figure-row">
                    <span className="an-hero-amount">{formatUsd(data.summary.totalSpendUsd)}</span>
                    {spendDelta && (
                      <span className="an-delta">{spendDelta} vs previous {data.range.days} days</span>
                    )}
                  </div>
                  <span className="an-hero-sub">
                    {formatCompactNumber(data.summary.totalTokens)} tokens across {data.summary.sessionsCount} sessions
                  </span>
                </div>

                <div className="an-hero-pr-kpis">
                  <div className="an-hero-stat">
                    <span className="an-hero-stat-label">
                      <GitPullRequest size={13} /> Cost per PR
                    </span>
                    <strong className="an-hero-stat-value">{formatUsd(data.summary.costPerPrUsd)}</strong>
                    <span className="an-hero-stat-sub">{data.summary.prsCreatedCount} opened</span>
                  </div>
                  <div className="an-hero-stat">
                    <span className="an-hero-stat-label">
                      <GitMerge size={13} /> Cost per merged PR
                    </span>
                    <strong className="an-hero-stat-value">{formatUsd(data.summary.costPerMergedPrUsd)}</strong>
                    <span className="an-hero-stat-sub">
                      {data.summary.prsMergedCount > 0
                        ? `${data.summary.prsMergedCount} merged (${formatPercent(data.summary.mergeRate)})`
                        : "No merges recorded"}
                    </span>
                  </div>
                  <div className="an-hero-stat">
                    <span className="an-hero-stat-label">
                      <MessageSquare size={13} /> Cost per session
                    </span>
                    <strong className="an-hero-stat-value">{formatUsd(data.summary.costPerSessionUsd)}</strong>
                    <span className="an-hero-stat-sub">
                      {formatPercent(data.summary.sessionsWithPrRate)} opened a PR
                    </span>
                  </div>
                </div>
              </div>

              <div className="an-feature-bar" role="img" aria-label="Spend share by software factory area">
                {data.summary.totalSpendUsd > 0 ? (
                  data.features.map(row => row.spendUsd > 0 ? (
                    <button
                      key={row.feature}
                      type="button"
                      className="an-feature-bar-seg"
                      style={{
                        width: `${row.shareOfSpend * 100}%`,
                        backgroundColor: FEATURE_META[row.feature].color,
                      }}
                      title={`${row.label}: ${formatUsd(row.spendUsd)} (${formatPercent(row.shareOfSpend)})`}
                      onClick={() => setFeature(prev => prev === row.feature ? "" : row.feature)}
                    />
                  ) : null)
                ) : (
                  <span className="an-feature-bar-empty" />
                )}
              </div>

              <div className="an-feature-legend">
                {data.features.map(row => {
                  const isSelected = feature === row.feature
                  return (
                    <button
                      key={row.feature}
                      type="button"
                      aria-pressed={isSelected}
                      className={`an-legend-item${isSelected ? " active" : ""}${feature && !isSelected ? " dimmed" : ""}`}
                      onClick={() => setFeature(prev => prev === row.feature ? "" : row.feature)}
                    >
                      <span className="an-legend-dot" style={{ backgroundColor: FEATURE_META[row.feature].color }} />
                      <span className="an-legend-label">{row.label}</span>
                      {(!feature || isSelected) && <span className="an-legend-val">{formatUsd(row.spendUsd)}</span>}
                    </button>
                  )
                })}
                <div className="an-segmented an-chart-mode" role="group" aria-label="Chart view">
                  {(["daily", "cumulative"] as const).map(option => (
                    <button key={option} type="button" className={chartMode === option ? "active" : undefined}
                      aria-pressed={chartMode === option} onClick={() => setChartMode(option)}>
                      {option === "daily" ? "Daily" : "Cumulative"}
                    </button>
                  ))}
                </div>
              </div>

              <StackedSpendChart daily={data.daily} mode={chartMode} selectedFeature={feature} />
            </section>

            <section className="an-card an-table-card">
              <div className="an-table-header">
                <div className="an-tabs" role="tablist" aria-label="Usage breakdowns">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "users"}
                    className={tab === "users" ? "active" : undefined}
                    onClick={() => setTab("users")}
                  >
                    Users <span>{data.users.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "sessions"}
                    className={tab === "sessions" ? "active" : undefined}
                    onClick={() => setTab("sessions")}
                  >
                    Sessions <span>{data.sessions.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "models"}
                    className={tab === "models" ? "active" : undefined}
                    onClick={() => setTab("models")}
                  >
                    Models and harnesses
                  </button>
                </div>

                {tab !== "models" && (
                  <SearchField
                    value={search}
                    onChange={setSearch}
                    placeholder={tab === "users" ? "Search users or emails" : "Search sessions, features, PRs"}
                  />
                )}
              </div>

              {tab === "users" && expandSizeLegend && (
                <div className="an-size-legend" role="note">
                  <span className="an-size-legend-title">Session size (Gateway spend):</span>
                  {USAGE_SESSION_SIZE_BUCKETS.map(key => (
                    <span key={key} className="an-size-legend-item">
                      <i style={{ backgroundColor: SIZE_BUCKET_META[key].color }} />
                      <strong>{SIZE_BUCKET_META[key].label}</strong> {SIZE_BUCKET_META[key].range}
                    </span>
                  ))}
                </div>
              )}

              {tab === "users" && (
                filteredUsers.length === 0 ? (
                  <EmptyState
                    icon={BarChart3}
                    title="No user activity in this period"
                    description="Adjust the date window or feature filter to inspect user spend and PR efficiency."
                  />
                ) : (
                  <div className="an-table-scroll">
                    <table className="an-table an-users-table">
                      <thead>
                        <tr>
                          <th>User</th>
                          <SortHeader sort={userSort} column="spendUsd">Total cost</SortHeader>
                          <SortHeader sort={userSort} column="sessionsCount">Sessions</SortHeader>
                          <SortHeader sort={userSort} column="costPerSessionUsd">Cost / session</SortHeader>
                          <SortHeader sort={userSort} column="costPerPrUsd">Cost / PR</SortHeader>
                          <SortHeader sort={userSort} column="costPerMergedPrUsd">Cost / merged PR</SortHeader>
                          <th className="an-size-col">
                            <button
                              type="button"
                              className="an-expand-col-btn"
                              onClick={() => setExpandSizeLegend(v => !v)}
                            >
                              {expandSizeLegend ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                              Sessions by size
                            </button>
                          </th>
                          <th className="an-size-col">
                            <button
                              type="button"
                              className="an-expand-col-btn"
                              onClick={() => setExpandSizeLegend(v => !v)}
                            >
                              {expandSizeLegend ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                              Merged by size
                            </button>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredUsers.slice(0, shown).map(userRow => (
                          <tr key={userRow.userId}>
                            <td className="an-person-cell">
                              <strong title={userRow.name}>{userRow.name}</strong>
                              <UserDetail email={userRow.email === userRow.name ? null : userRow.email} team={userRow.teamLabel} />
                            </td>
                            <td className="num strong">{formatUsd(userRow.spendUsd)}</td>
                            <td className="num">{userRow.sessionsCount.toLocaleString("en-US")}</td>
                            <td className="num">{formatUsd(userRow.costPerSessionUsd)}</td>
                            <td className="num">{formatUsd(userRow.costPerPrUsd)}</td>
                            <td className="num strong">{formatUsd(userRow.costPerMergedPrUsd)}</td>
                            <td className="an-size-col">
                              <SizeDistributionBar counts={userRow.sessionsBySize} expanded={expandSizeLegend} />
                            </td>
                            <td className="an-size-col">
                              <SizeDistributionBar counts={userRow.mergedPrSessionsBySize} expanded={expandSizeLegend} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <ShowMore shown={shown} total={filteredUsers.length} onMore={showMore} />
                  </div>
                )
              )}

              {tab === "sessions" && (
                filteredSessions.length === 0 ? (
                  <EmptyState
                    icon={BarChart3}
                    title="No sessions in this period"
                    description="Start a session or widen the date window to inspect Gateway spend and cost per PR."
                  />
                ) : (
                  <div className="an-table-scroll">
                    <table className="an-table">
                      <thead>
                        <tr>
                          <th>Session</th>
                          <th>User</th>
                          <th>Harness / Model</th>
                          <SortHeader sort={sessionSort} column="prs" numeric={false}>Pull requests</SortHeader>
                          <SortHeader sort={sessionSort} column="spendUsd">Spend</SortHeader>
                          <SortHeader sort={sessionSort} column="costPerPrUsd">Cost / PR</SortHeader>
                          <SortHeader sort={sessionSort} column="costPerMergedPrUsd">Cost / merged PR</SortHeader>
                          <SortHeader sort={sessionSort} column="createdAt">Created</SortHeader>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredSessions.slice(0, shown).map(session => (
                          <tr key={session.id}>
                            <td className="an-session-cell">
                              <button
                                type="button"
                                className="an-session-link"
                                onClick={() => onOpenSession(session.id)}
                                title={session.title}
                              >
                                {session.title || session.id}
                              </button>
                              <span className="an-sub an-area">
                                <i className="an-legend-dot" style={{ backgroundColor: FEATURE_META[session.feature].color }} />
                                {FEATURE_META[session.feature].label}
                              </span>
                            </td>
                            <td>
                              <div className="an-person-cell">
                                <span title={session.userName}>{session.userName}</span>
                                {session.teamLabel && <span className="an-sub">{session.teamLabel}</span>}
                              </div>
                            </td>
                            <td>
                              <div className="an-person-cell">
                                <span className="an-harness-badge">
                                  <HarnessLogo harnessId={session.harnessId} size={13} />
                                  {session.harnessId}
                                </span>
                                <span className="an-sub an-mono" title={session.modelId}>{session.modelId}</span>
                              </div>
                            </td>
                            <td>
                              {session.prs.length === 0 ? (
                                <span className="an-empty-cell">–</span>
                              ) : (
                                <div className="an-pr-list">
                                  {session.prs.map(pr => (
                                    <a
                                      key={`${pr.repository}#${pr.prNumber}`}
                                      href={pr.url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className={`an-pr-pill ${pr.status}`}
                                      title={`${pr.repository}#${pr.prNumber} (${pr.status})`}
                                    >
                                      #{pr.prNumber}
                                      <span>{pr.status}</span>
                                      <ExternalLink size={10} />
                                    </a>
                                  ))}
                                </div>
                              )}
                            </td>
                            <td className="num strong">{formatUsd(session.spendUsd)}</td>
                            <td className="num">{formatUsd(session.costPerPrUsd)}</td>
                            <td className="num strong">{formatUsd(session.costPerMergedPrUsd)}</td>
                            <td className="num">{formatLocalDate(session.createdAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <ShowMore shown={shown} total={filteredSessions.length} onMore={showMore} />
                  </div>
                )
              )}

              {tab === "models" && (
                <div className="an-models-grid">
                  <div>
                    <h4 className="an-subtable-title">By model</h4>
                    {data.models.length === 0 ? (
                      <p className="an-empty-note">No model usage recorded in this window.</p>
                    ) : (
                      <>
                      <div className="an-table-scroll"><table className="an-table">
                        <thead>
                          <tr>
                            <th>Model</th>
                            <th className="num">Sessions</th>
                            <th className="num">Tokens</th>
                            <th className="num">Spend</th>
                            <th className="num">Share</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.models.slice(0, shown).map(model => (
                            <tr key={model.modelId}>
                              <td>
                                <div className="an-user-cell">
                                  <span className="an-mono">{model.modelId}</span>
                                  <span className="an-sub">{model.provider}</span>
                                </div>
                              </td>
                              <td className="num">{model.sessionsCount}</td>
                              <td className="num">{formatCompactNumber(model.totalTokens)}</td>
                              <td className="num strong">{formatUsd(model.spendUsd)}</td>
                              <td className="num">{formatPercent(model.shareOfSpend)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table></div>
                      <ShowMore shown={shown} total={data.models.length} onMore={showMore} />
                      </>
                    )}
                  </div>

                  <div>
                    <h4 className="an-subtable-title">By harness</h4>
                    {data.harnesses.length === 0 ? (
                      <p className="an-empty-note">No harness activity recorded in this window.</p>
                    ) : (
                      <div className="an-table-scroll"><table className="an-table">
                        <thead>
                          <tr>
                            <th>Harness</th>
                            <th className="num">Sessions</th>
                            <th className="num">PRs</th>
                            <th className="num">Spend</th>
                            <th className="num">Cost / PR</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.harnesses.map(harness => (
                            <tr key={harness.harnessId}>
                              <td>
                                <span className="an-harness-badge">
                                  <HarnessLogo harnessId={harness.harnessId} size={13} />
                                  {harness.harnessId}
                                </span>
                              </td>
                              <td className="num">{harness.sessionsCount}</td>
                              <td className="num">{harness.prsCreatedCount} ({harness.prsMergedCount} merged)</td>
                              <td className="num strong">{formatUsd(harness.spendUsd)}</td>
                              <td className="num">{formatUsd(harness.costPerPrUsd)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table></div>
                    )}
                  </div>
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  )
}
