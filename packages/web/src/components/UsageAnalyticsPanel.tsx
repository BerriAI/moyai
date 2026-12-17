import React from "react"
import {
  AlertTriangle,
  ArrowUpDown,
  BarChart3,
  Download,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  RefreshCw,
} from "lucide-react"
import {
  USAGE_ANALYTICS_DAYS,
  type UsageAnalyticsDailyPoint,
  type UsageAnalyticsDays,
  type UsageAnalyticsResponse,
  type UsageAnalyticsScope,
  type UsageAnalyticsSessionRow,
} from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { EmptyState, ErrorNotice, PanelHeader, SearchField } from "./ManagementUI"
import { HarnessLogo } from "./HarnessLogo"
import "./management.css"
import "./analytics.css"

type BreakdownTab = "sessions" | "users" | "models"
type ChartMetric = "spend" | "sessions"
type SessionSortKey = "spendUsd" | "costPerPrUsd" | "prs" | "runsCount" | "totalTokens" | "createdAt"

function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "--"
  if (value === 0) return "$0.00"
  if (value < 0.01) return `$${value.toFixed(4)}`
  if (value < 100) return `$${value.toFixed(2)}`
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return "0"
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "--"
  return `${Math.round(value * 100)}%`
}

function formatShortDate(isoDate: string): string {
  const parts = isoDate.slice(0, 10).split("-")
  if (parts.length !== 3) return isoDate
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
  const month = months[Number(parts[1]) - 1] ?? parts[1]
  return `${month} ${Number(parts[2])}`
}

function computeDelta(current: number, previous: number | null): { label: string; tone: "up" | "down" | "flat" } | null {
  if (previous === null) return null
  if (previous === 0 && current === 0) return { label: "0%", tone: "flat" }
  if (previous === 0) return { label: "New", tone: "up" }
  const pct = Math.round(((current - previous) / previous) * 100)
  if (pct === 0) return { label: "0%", tone: "flat" }
  return { label: `${pct > 0 ? "+" : ""}${pct}%`, tone: pct > 0 ? "up" : "down" }
}

function csvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? "" : String(value)
  return /[",\n]/.test(raw) ? `"${raw.replace(/"/g, "\"\"")}"` : raw
}

function exportSessionsCsv(data: UsageAnalyticsResponse): void {
  const header = [
    "Session ID",
    "Title",
    "User",
    "Team",
    "Origin",
    "Harness",
    "Model",
    "Runs",
    "PRs",
    "Merged PRs",
    "Tokens",
    "Spend (USD)",
    "Cost per PR (USD)",
    "Created At",
  ]
  const rows = data.sessions.map(session => {
    const mergedCount = session.prs.filter(pr => pr.status === "merged").length
    return [
      session.id,
      session.title,
      session.userName,
      session.teamLabel ?? "",
      session.origin,
      session.harnessId,
      session.modelId,
      session.runsCount,
      session.prs.length,
      mergedCount,
      session.totalTokens,
      session.spendUsd.toFixed(4),
      session.costPerPrUsd === null ? "" : session.costPerPrUsd.toFixed(4),
      session.createdAt,
    ].map(csvCell).join(",")
  })
  const blob = new Blob([[header.join(","), ...rows].join("\n")], { type: "text/csv;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = `moyai-usage-${data.range.startDate}-to-${data.range.endDate}.csv`
  link.click()
  URL.revokeObjectURL(url)
}

function DailyBarChart({
  daily,
  metric,
  onMetricChange,
}: {
  daily: UsageAnalyticsDailyPoint[]
  metric: ChartMetric
  onMetricChange: (next: ChartMetric) => void
}) {
  const [hovered, setHovered] = React.useState<UsageAnalyticsDailyPoint | null>(null)
  const width = 640
  const height = 180
  const padLeft = 44
  const padRight = 10
  const padTop = 12
  const padBottom = 26
  const innerWidth = width - padLeft - padRight
  const innerHeight = height - padTop - padBottom

  const values = daily.map(point => (metric === "spend" ? point.spendUsd : point.sessionsCount))
  const maxValue = Math.max(...values, metric === "spend" ? 0.01 : 1)
  const barStep = daily.length > 0 ? innerWidth / daily.length : innerWidth
  const barWidth = Math.max(4, Math.min(26, barStep * 0.68))
  const labelStride = Math.max(1, Math.ceil(daily.length / 7))

  const activePoint = hovered ?? daily[daily.length - 1] ?? null

  return (
    <section className="usage-card">
      <div className="usage-card-header">
        <div>
          <h3>{metric === "spend" ? "Daily gateway spend" : "Daily sessions by trigger"}</h3>
          <p>
            {metric === "spend"
              ? "Spend pulled from LiteLLM Gateway across active sessions"
              : "Manual, automation, and bot sessions created per day"}
          </p>
        </div>
        <div className="usage-segment" role="group" aria-label="Chart metric">
          <button type="button" aria-pressed={metric === "spend"} onClick={() => onMetricChange("spend")}>
            Spend
          </button>
          <button type="button" aria-pressed={metric === "sessions"} onClick={() => onMetricChange("sessions")}>
            Sessions
          </button>
        </div>
      </div>

      <div className="usage-chart-wrap">
        <svg className="usage-chart-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Daily usage chart">
          {[0, 0.5, 1].map(tick => {
            const y = padTop + innerHeight * (1 - tick)
            const tickVal = maxValue * tick
            return (
              <g key={tick}>
                <line className="usage-chart-grid" x1={padLeft} x2={width - padRight} y1={y} y2={y} />
                <text className="usage-chart-axis" x={padLeft - 6} y={y + 3} textAnchor="end">
                  {metric === "spend" ? formatUsd(tickVal) : Math.round(tickVal)}
                </text>
              </g>
            )
          })}

          {daily.map((point, index) => {
            const x = padLeft + index * barStep + (barStep - barWidth) / 2
            const showLabel = index === 0 || index === daily.length - 1 || index % labelStride === 0

            if (metric === "spend") {
              const barH = point.spendUsd > 0 ? Math.max(2, (point.spendUsd / maxValue) * innerHeight) : 0
              const y = padTop + innerHeight - barH
              return (
                <g
                  key={point.date}
                  onMouseEnter={() => setHovered(point)}
                  onMouseLeave={() => setHovered(null)}
                >
                  <rect x={padLeft + index * barStep} y={padTop} width={barStep} height={innerHeight} fill="transparent" />
                  {barH > 0 && (
                    <rect
                      className="usage-chart-bar"
                      x={x}
                      y={y}
                      width={barWidth}
                      height={barH}
                      rx={3}
                      fill="var(--ui-accent)"
                    />
                  )}
                  {showLabel && (
                    <text className="usage-chart-axis" x={x + barWidth / 2} y={height - 6} textAnchor="middle">
                      {formatShortDate(point.date)}
                    </text>
                  )}
                </g>
              )
            }

            const total = point.sessionsCount
            const totalH = total > 0 ? Math.max(2, (total / maxValue) * innerHeight) : 0
            const manualH = total > 0 ? (point.manualSessionsCount / total) * totalH : 0
            const autoH = total > 0 ? (point.automatedSessionsCount / total) * totalH : 0
            const botH = Math.max(0, totalH - manualH - autoH)
            const baseY = padTop + innerHeight

            return (
              <g
                key={point.date}
                onMouseEnter={() => setHovered(point)}
                onMouseLeave={() => setHovered(null)}
              >
                <rect x={padLeft + index * barStep} y={padTop} width={barStep} height={innerHeight} fill="transparent" />
                {manualH > 0 && (
                  <rect className="usage-chart-bar" x={x} y={baseY - manualH} width={barWidth} height={manualH} rx={2} fill="var(--ui-accent)" />
                )}
                {autoH > 0 && (
                  <rect className="usage-chart-bar" x={x} y={baseY - manualH - autoH} width={barWidth} height={autoH} rx={2} fill="var(--ui-success)" />
                )}
                {botH > 0 && (
                  <rect className="usage-chart-bar" x={x} y={baseY - manualH - autoH - botH} width={barWidth} height={botH} rx={2} fill="var(--ui-warning)" />
                )}
                {showLabel && (
                  <text className="usage-chart-axis" x={x + barWidth / 2} y={height - 6} textAnchor="middle">
                    {formatShortDate(point.date)}
                  </text>
                )}
              </g>
            )
          })}
        </svg>
      </div>

      {metric === "sessions" && (
        <div className="usage-legend">
          <span className="usage-legend-item"><span className="usage-swatch" style={{ background: "var(--ui-accent)" }} />User-triggered</span>
          <span className="usage-legend-item"><span className="usage-swatch" style={{ background: "var(--ui-success)" }} />Automations</span>
          <span className="usage-legend-item"><span className="usage-swatch" style={{ background: "var(--ui-warning)" }} />Bots</span>
        </div>
      )}

      {activePoint && (
        <div className="usage-chart-tooltip">
          <span><strong>{formatShortDate(activePoint.date)}</strong></span>
          <span>Spend: <strong>{formatUsd(activePoint.spendUsd)}</strong></span>
          <span>Tokens: <strong>{formatCompactNumber(activePoint.totalTokens)}</strong></span>
          <span>Sessions: <strong>{activePoint.sessionsCount}</strong></span>
          <span>PRs: <strong>{activePoint.prsCreatedCount}</strong> ({activePoint.prsMergedCount} merged)</span>
        </div>
      )}
    </section>
  )
}

function PullRequestOutcomesCard({ data }: { data: UsageAnalyticsResponse }) {
  const { summary } = data
  const totalPrs = summary.prsCreatedCount
  const openTotal = summary.prsOpenCount + summary.prsCleanCount
  const mergedPct = totalPrs > 0 ? (summary.prsMergedCount / totalPrs) * 100 : 0
  const openPct = totalPrs > 0 ? (openTotal / totalPrs) * 100 : 0
  const closedPct = totalPrs > 0 ? (summary.prsClosedCount / totalPrs) * 100 : 0

  return (
    <section className="usage-card">
      <div className="usage-card-header">
        <div>
          <h3>PR outcomes &amp; efficiency</h3>
          <p>Pull requests opened and tracked across Moyai sessions</p>
        </div>
      </div>

      <div className="usage-outcome-bar" aria-label="Pull request outcome distribution">
        {mergedPct > 0 && <div className="usage-outcome-seg-merged" style={{ width: `${mergedPct}%` }} />}
        {openPct > 0 && <div className="usage-outcome-seg-open" style={{ width: `${openPct}%` }} />}
        {closedPct > 0 && <div className="usage-outcome-seg-closed" style={{ width: `${closedPct}%` }} />}
      </div>

      <div className="usage-outcome-list">
        <div className="usage-outcome-row">
          <span className="usage-outcome-label">
            <span className="usage-swatch" style={{ background: "var(--ui-success)" }} />
            Merged
          </span>
          <span><strong>{summary.prsMergedCount}</strong> <span className="usage-muted">({formatPercent(totalPrs > 0 ? summary.prsMergedCount / totalPrs : null)})</span></span>
        </div>
        <div className="usage-outcome-row">
          <span className="usage-outcome-label">
            <span className="usage-swatch" style={{ background: "var(--ui-accent)" }} />
            Open / Review clean
          </span>
          <span><strong>{openTotal}</strong> <span className="usage-muted">({formatPercent(totalPrs > 0 ? openTotal / totalPrs : null)})</span></span>
        </div>
        <div className="usage-outcome-row">
          <span className="usage-outcome-label">
            <span className="usage-swatch" style={{ background: "var(--ui-muted)" }} />
            Closed unmerged
          </span>
          <span><strong>{summary.prsClosedCount}</strong> <span className="usage-muted">({formatPercent(totalPrs > 0 ? summary.prsClosedCount / totalPrs : null)})</span></span>
        </div>
      </div>

      <div className="usage-outcome-metrics">
        <div className="usage-mini-stat">
          <span>Cost / merged PR</span>
          <strong>{formatUsd(summary.costPerMergedPrUsd)}</strong>
        </div>
        <div className="usage-mini-stat">
          <span>PRs merged / day</span>
          <strong>{summary.prsMergedPerDay.toFixed(2)}</strong>
        </div>
        <div className="usage-mini-stat">
          <span>Sessions with PRs</span>
          <strong>{formatPercent(summary.sessionsWithPrRate)}</strong>
        </div>
        <div className="usage-mini-stat">
          <span>Active users</span>
          <strong>{summary.activeUsersCount}</strong>
        </div>
      </div>
    </section>
  )
}

export default function UsageAnalyticsPanel({
  onOpenSession,
}: {
  onOpenSession: (sessionId: string) => void
}) {
  const [days, setDays] = React.useState<UsageAnalyticsDays>(30)
  const [scope, setScope] = React.useState<UsageAnalyticsScope>("all")
  const [teamId, setTeamId] = React.useState<string>("")
  const [harnessId, setHarnessId] = React.useState<string>("")
  const [metric, setMetric] = React.useState<ChartMetric>("spend")
  const [tab, setTab] = React.useState<BreakdownTab>("sessions")
  const [search, setSearch] = React.useState("")
  const [sortKey, setSortKey] = React.useState<SessionSortKey>("spendUsd")
  const [sortDesc, setSortDesc] = React.useState(true)
  const [data, setData] = React.useState<UsageAnalyticsResponse | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [refreshing, setRefreshing] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const load = React.useCallback(async (opts?: { refresh?: boolean; signal?: AbortSignal }) => {
    const isRefresh = Boolean(opts?.refresh)
    if (isRefresh) setRefreshing(true)
    else setLoading(true)
    setError(null)
    try {
      const next = await api.getUsageAnalytics({
        days,
        scope,
        teamId: teamId || undefined,
        harnessId: harnessId || undefined,
        refresh: isRefresh,
      }, opts?.signal)
      setData(next)
    } catch (err) {
      if (opts?.signal?.aborted) return
      setError(err instanceof Error ? err.message : "Could not load usage analytics.")
    } finally {
      if (!opts?.signal?.aborted) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [days, scope, teamId, harnessId])

  React.useEffect(() => {
    const controller = new AbortController()
    void load({ signal: controller.signal })
    return () => controller.abort()
  }, [load])

  function toggleSort(nextKey: SessionSortKey) {
    if (sortKey === nextKey) setSortDesc(prev => !prev)
    else {
      setSortKey(nextKey)
      setSortDesc(true)
    }
  }

  const query = search.trim().toLowerCase()
  const visibleSessions = React.useMemo(() => {
    if (!data) return []
    const filtered = query
      ? data.sessions.filter(row =>
        row.title.toLowerCase().includes(query)
        || row.userName.toLowerCase().includes(query)
        || (row.userEmail?.toLowerCase().includes(query) ?? false)
        || row.harnessId.toLowerCase().includes(query)
        || row.modelId.toLowerCase().includes(query)
        || row.prs.some(pr => `${pr.repository}#${pr.prNumber}`.toLowerCase().includes(query)))
      : data.sessions
    const sorted = [...filtered].sort((a: UsageAnalyticsSessionRow, b: UsageAnalyticsSessionRow) => {
      const dir = sortDesc ? -1 : 1
      switch (sortKey) {
        case "costPerPrUsd": {
          const av = a.costPerPrUsd ?? -1
          const bv = b.costPerPrUsd ?? -1
          return (av - bv) * dir
        }
        case "prs":
          return (a.prs.length - b.prs.length) * dir
        case "runsCount":
          return (a.runsCount - b.runsCount) * dir
        case "totalTokens":
          return (a.totalTokens - b.totalTokens) * dir
        case "createdAt":
          return a.createdAt.localeCompare(b.createdAt) * dir
        case "spendUsd":
        default:
          return (a.spendUsd - b.spendUsd) * dir
      }
    })
    return sorted
  }, [data, query, sortKey, sortDesc])

  const visibleUsers = React.useMemo(() => {
    if (!data) return []
    if (!query) return data.users
    return data.users.filter(user =>
      user.name.toLowerCase().includes(query)
      || (user.email?.toLowerCase().includes(query) ?? false)
      || (user.teamLabel?.toLowerCase().includes(query) ?? false))
  }, [data, query])

  const spendDelta = data ? computeDelta(data.summary.totalSpendUsd, data.summary.previousSpendUsd) : null
  const sessionsDelta = data ? computeDelta(data.summary.sessionsCount, data.summary.previousSessionsCount) : null

  return (
    <div className="management-panel">
      <div className="management-inner usage-analytics">
        <PanelHeader
          title="Usage analytics"
          description="Gateway spend, session activity, and pull request efficiency across Moyai."
        >
          <div className="usage-actions">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void load({ refresh: true })}
              disabled={loading || refreshing}
            >
              <RefreshCw size={14} className={refreshing ? "animate-spin" : undefined} />
              Refresh
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => data && exportSessionsCsv(data)}
              disabled={!data || data.sessions.length === 0}
            >
              <Download size={14} />
              Export CSV
            </Button>
          </div>
        </PanelHeader>

        <div className="usage-toolbar">
          <div className="usage-filters">
            <div className="usage-segment" role="group" aria-label="Date range">
              {USAGE_ANALYTICS_DAYS.map(option => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={days === option}
                  onClick={() => setDays(option)}
                >
                  {option}d
                </button>
              ))}
            </div>

            {data?.scope.canViewAll && (
              <div className="usage-segment" role="group" aria-label="Usage scope">
                <button
                  type="button"
                  aria-pressed={scope === "all"}
                  onClick={() => setScope("all")}
                >
                  All users
                </button>
                <button
                  type="button"
                  aria-pressed={scope === "mine"}
                  onClick={() => setScope("mine")}
                >
                  My usage
                </button>
              </div>
            )}

            {data && data.filters.teams.length > 0 && (
              <select
                className="usage-select"
                aria-label="Filter by team"
                value={teamId}
                onChange={event => setTeamId(event.target.value)}
              >
                <option value="">All teams</option>
                {data.filters.teams.map(team => (
                  <option key={team.id} value={team.id}>{team.label}</option>
                ))}
              </select>
            )}

            {data && data.filters.harnesses.length > 0 && (
              <select
                className="usage-select"
                aria-label="Filter by harness"
                value={harnessId}
                onChange={event => setHarnessId(event.target.value)}
              >
                <option value="">All harnesses</option>
                {data.filters.harnesses.map(harness => (
                  <option key={harness} value={harness}>{harness}</option>
                ))}
              </select>
            )}
          </div>

          {data && (
            <span className="usage-muted">
              {formatShortDate(data.range.startDate)} - {formatShortDate(data.range.endDate)} (UTC)
            </span>
          )}
        </div>

        {error && <ErrorNotice>{error}</ErrorNotice>}

        {data && data.gateway.source === "unavailable" && (
          <div className="usage-banner" role="status">
            <AlertTriangle size={16} />
            <div>
              <strong>Gateway spend unavailable.</strong>{" "}
              {data.gateway.message ?? "Showing Moyai session and PR metrics without LiteLLM Gateway spend."}
            </div>
          </div>
        )}

        {data && data.gateway.truncated && (
          <div className="usage-banner" role="status">
            <AlertTriangle size={16} />
            <div>
              Showing the most recent 2,000 Gateway spend log rows in this window. Narrow the date range for complete totals.
            </div>
          </div>
        )}

        {loading && !data ? (
          <EmptyState
            icon={BarChart3}
            title="Loading usage analytics"
            description="Fetching sessions, pull requests, and LiteLLM Gateway spend logs."
          />
        ) : data && (
          <>
            <section className="usage-kpis" aria-label="Usage summary">
              <article className="usage-kpi">
                <div className="usage-kpi-top">
                  <span>Total spend</span>
                  {spendDelta && <span className={`usage-delta usage-delta-${spendDelta.tone}`}>{spendDelta.label}</span>}
                </div>
                <div className="usage-kpi-value">
                  {data.gateway.source === "litellm" ? formatUsd(data.summary.totalSpendUsd) : "--"}
                </div>
                <div className="usage-kpi-sub">
                  <span>{formatCompactNumber(data.summary.totalTokens)} tokens</span>
                </div>
              </article>

              <article className="usage-kpi">
                <div className="usage-kpi-top">
                  <span>Sessions</span>
                  {sessionsDelta && <span className={`usage-delta usage-delta-${sessionsDelta.tone}`}>{sessionsDelta.label}</span>}
                </div>
                <div className="usage-kpi-value">{data.summary.sessionsCount}</div>
                <div className="usage-kpi-sub">
                  <span>{data.summary.manualSessionsCount} manual</span>
                  <span>&middot;</span>
                  <span>{data.summary.automatedSessionsCount} auto</span>
                  {data.summary.botSessionsCount > 0 && (
                    <>
                      <span>&middot;</span>
                      <span>{data.summary.botSessionsCount} bot</span>
                    </>
                  )}
                </div>
              </article>

              <article className="usage-kpi">
                <div className="usage-kpi-top">
                  <span>PRs merged</span>
                  <GitMerge size={14} />
                </div>
                <div className="usage-kpi-value">{data.summary.prsMergedCount}</div>
                <div className="usage-kpi-sub">
                  <span>{data.summary.prsCreatedCount} opened</span>
                  <span>&middot;</span>
                  <span>{formatPercent(data.summary.mergeRate)} merge rate</span>
                </div>
              </article>

              <article className="usage-kpi">
                <div className="usage-kpi-top">
                  <span>Cost per PR</span>
                  <GitPullRequest size={14} />
                </div>
                <div className="usage-kpi-value">
                  {data.gateway.source === "litellm" ? formatUsd(data.summary.costPerPrUsd) : "--"}
                </div>
                <div className="usage-kpi-sub">
                  <span>{data.gateway.source === "litellm" ? `${formatUsd(data.summary.costPerMergedPrUsd)} / merged` : "Gateway spend required"}</span>
                </div>
              </article>

              <article className="usage-kpi">
                <div className="usage-kpi-top">
                  <span>Cost per session</span>
                </div>
                <div className="usage-kpi-value">
                  {data.gateway.source === "litellm" ? formatUsd(data.summary.costPerSessionUsd) : "--"}
                </div>
                <div className="usage-kpi-sub">
                  <span>{formatPercent(data.summary.sessionsWithPrRate)} opened a PR</span>
                </div>
              </article>
            </section>

            <div className="usage-charts">
              <DailyBarChart daily={data.daily} metric={metric} onMetricChange={setMetric} />
              <PullRequestOutcomesCard data={data} />
            </div>

            <section className="usage-table-card">
              <div className="usage-table-head">
                <div className="usage-tabs" role="tablist" aria-label="Usage breakdowns">
                  <button type="button" role="tab" aria-selected={tab === "sessions"} onClick={() => setTab("sessions")}>
                    Sessions <span className="usage-tab-count">{data.sessions.length}</span>
                  </button>
                  <button type="button" role="tab" aria-selected={tab === "users"} onClick={() => setTab("users")}>
                    Users <span className="usage-tab-count">{data.users.length}</span>
                  </button>
                  <button type="button" role="tab" aria-selected={tab === "models"} onClick={() => setTab("models")}>
                    Models &amp; Harnesses <span className="usage-tab-count">{data.models.length}</span>
                  </button>
                </div>

                {tab !== "models" && (
                  <SearchField
                    value={search}
                    onChange={setSearch}
                    placeholder={tab === "sessions" ? "Search sessions, users, PRs..." : "Search users or teams..."}
                  />
                )}
              </div>

              {tab === "sessions" && (
                visibleSessions.length === 0 ? (
                  <EmptyState
                    icon={BarChart3}
                    title="No sessions in this window"
                    description="Adjust the date range or filters to see session spend and pull request costs."
                  />
                ) : (
                  <div className="usage-table-scroll">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>Session</th>
                          <th>User</th>
                          <th>Harness / Model</th>
                          <th>
                            <button type="button" className="usage-sort" onClick={() => toggleSort("prs")}>
                              Pull requests <ArrowUpDown size={12} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" className="usage-sort" onClick={() => toggleSort("runsCount")}>
                              Runs <ArrowUpDown size={12} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" className="usage-sort" onClick={() => toggleSort("totalTokens")}>
                              Tokens <ArrowUpDown size={12} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" className="usage-sort" onClick={() => toggleSort("spendUsd")}>
                              Spend <ArrowUpDown size={12} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" className="usage-sort" onClick={() => toggleSort("costPerPrUsd")}>
                              Cost / PR <ArrowUpDown size={12} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" className="usage-sort" onClick={() => toggleSort("createdAt")}>
                              Created <ArrowUpDown size={12} />
                            </button>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleSessions.map(session => (
                          <tr key={session.id}>
                            <td>
                              <div className="usage-cell-stack">
                                <button
                                  type="button"
                                  className="usage-session-link"
                                  onClick={() => onOpenSession(session.id)}
                                  title={session.title}
                                >
                                  {session.title}
                                </button>
                                <div>
                                  <span className="usage-origin-pill">{session.origin}</span>
                                </div>
                              </div>
                            </td>
                            <td>
                              <div className="usage-cell-stack">
                                <span>{session.userName}</span>
                                {session.teamLabel && <span className="usage-muted">{session.teamLabel}</span>}
                              </div>
                            </td>
                            <td>
                              <div className="usage-cell-stack">
                                <span className="usage-harness-cell">
                                  <HarnessLogo harnessId={session.harnessId} size={14} />
                                  {session.harnessId}
                                </span>
                                <span className="usage-muted">{session.modelId}</span>
                              </div>
                            </td>
                            <td>
                              {session.prs.length === 0 ? (
                                <span className="usage-muted">--</span>
                              ) : (
                                <div className="usage-pr-list">
                                  {session.prs.map(pr => (
                                    <a
                                      key={`${pr.repository}#${pr.prNumber}`}
                                      href={pr.url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className={`usage-pr-pill usage-pr-${pr.status}`}
                                      title={`${pr.repository}#${pr.prNumber} (${pr.status})`}
                                    >
                                      #{pr.prNumber} {pr.status}
                                      <ExternalLink size={10} />
                                    </a>
                                  ))}
                                </div>
                              )}
                            </td>
                            <td className="num">{session.runsCount}</td>
                            <td className="num">{formatCompactNumber(session.totalTokens)}</td>
                            <td className="num">{data.gateway.source === "litellm" ? formatUsd(session.spendUsd) : "--"}</td>
                            <td className="num">{data.gateway.source === "litellm" ? formatUsd(session.costPerPrUsd) : "--"}</td>
                            <td className="num usage-muted">{formatShortDate(session.createdAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              )}

              {tab === "users" && (
                visibleUsers.length === 0 ? (
                  <EmptyState
                    icon={BarChart3}
                    title="No user activity"
                    description="No users matched the current filters in this date range."
                  />
                ) : (
                  <div className="usage-table-scroll">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>User</th>
                          <th>Team</th>
                          <th className="num">Sessions</th>
                          <th className="num">PRs opened</th>
                          <th className="num">PRs merged</th>
                          <th className="num">Merge rate</th>
                          <th className="num">Tokens</th>
                          <th className="num">Spend</th>
                          <th className="num">Cost / PR</th>
                          <th className="num">Cost / session</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleUsers.map(user => (
                          <tr key={user.userId}>
                            <td>
                              <div className="usage-cell-stack">
                                <span>{user.name}</span>
                                {user.email && <span className="usage-muted">{user.email}</span>}
                              </div>
                            </td>
                            <td>{user.teamLabel ?? <span className="usage-muted">--</span>}</td>
                            <td className="num">{user.sessionsCount}</td>
                            <td className="num">{user.prsCreatedCount}</td>
                            <td className="num">{user.prsMergedCount}</td>
                            <td className="num">{formatPercent(user.mergeRate)}</td>
                            <td className="num">{formatCompactNumber(user.totalTokens)}</td>
                            <td className="num">{data.gateway.source === "litellm" ? formatUsd(user.spendUsd) : "--"}</td>
                            <td className="num">{data.gateway.source === "litellm" ? formatUsd(user.costPerPrUsd) : "--"}</td>
                            <td className="num">{data.gateway.source === "litellm" ? formatUsd(user.costPerSessionUsd) : "--"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              )}

              {tab === "models" && (
                <div className="usage-split-grid">
                  <div className="usage-subtable-box">
                    <div className="usage-subtable-title">By model</div>
                    <div className="usage-table-scroll">
                      <table className="usage-table">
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
                          {data.models.map(model => (
                            <tr key={model.modelId}>
                              <td>
                                <div className="usage-cell-stack">
                                  <span>{model.modelId}</span>
                                  <span className="usage-muted">{model.provider}</span>
                                </div>
                              </td>
                              <td className="num">{model.sessionsCount}</td>
                              <td className="num">{formatCompactNumber(model.totalTokens)}</td>
                              <td className="num">{data.gateway.source === "litellm" ? formatUsd(model.spendUsd) : "--"}</td>
                              <td className="num">
                                <span className="usage-share-bar">
                                  <span className="usage-share-fill" style={{ width: `${Math.round(model.shareOfSpend * 100)}%` }} />
                                </span>
                                {formatPercent(model.shareOfSpend)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="usage-subtable-box">
                    <div className="usage-subtable-title">By harness</div>
                    <div className="usage-table-scroll">
                      <table className="usage-table">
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
                                <span className="usage-harness-cell">
                                  <HarnessLogo harnessId={harness.harnessId} size={15} />
                                  {harness.harnessId}
                                </span>
                              </td>
                              <td className="num">{harness.sessionsCount}</td>
                              <td className="num">{harness.prsCreatedCount} ({harness.prsMergedCount} merged)</td>
                              <td className="num">{data.gateway.source === "litellm" ? formatUsd(harness.spendUsd) : "--"}</td>
                              <td className="num">{data.gateway.source === "litellm" ? formatUsd(harness.costPerPrUsd) : "--"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}
