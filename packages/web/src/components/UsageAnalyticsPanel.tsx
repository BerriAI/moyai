import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  Plug,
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
  type UsageAnalyticsSessionRow,
  type UsageAnalyticsUserRow,
  type UsageSessionSizeBucket,
  type UsageSessionSizeCounts,
} from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { usePhone } from "../phone"
import { showsUsageChartLabel, usageChartIndexAt, usageChartLayout } from "../usageChart"
import { EmptyState, ErrorNotice, PanelHeader, SearchField } from "./ManagementUI"
import { HarnessLogo } from "./HarnessLogo"
import { UsageToolsChart } from "./UsageToolsChart"
import { UsageToolsTable } from "./UsageToolsTable"
import "./management.css"
import "./analytics.css"

type BreakdownTab = "users" | "sessions" | "models" | "mcps" | "skills"
const SEARCH_PLACEHOLDERS: Record<Exclude<BreakdownTab, "models">, string> = {
  users: "Search users or emails...",
  sessions: "Search sessions, features, PRs...",
  mcps: "Search MCP servers...",
  skills: "Search skills...",
}
type SessionSortKey = "spendUsd" | "costPerPrUsd" | "costPerMergedPrUsd" | "prs" | "runsCount" | "totalTokens" | "createdAt"
type UserSortKey = "sessionsCount" | "spendUsd" | "costPerSessionUsd" | "costPerPrUsd" | "costPerMergedPrUsd"

const FEATURE_META: Record<UsageAnalyticsFeature, { label: string; color: string }> = {
  bots: { label: "Bots", color: "#76b900" },
  sessions: { label: "Sessions", color: "#2563eb" },
  automations: { label: "Automations", color: "#06b6d4" },
  subagents: { label: "Subagents", color: "#c27832" },
}

const SIZE_BUCKET_META: Record<UsageSessionSizeBucket, { label: string; range: string; color: string }> = {
  xs: { label: "XS", range: "< $1", color: "#2563eb" },
  s: { label: "S", range: "$1-$5", color: "#16a34a" },
  m: { label: "M", range: "$5-$15", color: "#ca8a04" },
  l: { label: "L", range: "$15-$50", color: "#ea580c" },
  xl: { label: "XL", range: "$50+", color: "#dc2626" },
}

function formatUsd(value: number | null | undefined, compact = false): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "--"
  if (compact && value >= 1000) return `$${(value / 1000).toFixed(1)}k`
  if (value >= 1000) return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  if (value >= 100) return `$${value.toFixed(0)}`
  if (value >= 1) return `$${value.toFixed(2)}`
  if (value >= 0.01) return `$${value.toFixed(2)}`
  if (value > 0) return `$${value.toFixed(4)}`
  return "$0.00"
}

function formatAxisUsd(value: number): string {
  if (value <= 0) return "$0"
  if (value >= 1000) return `$${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}k`
  if (value >= 10) return `$${Math.round(value)}`
  return `$${value.toFixed(2)}`
}

function formatCompactNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "--"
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

function formatDelta(current: number, previous: number | null): { text: string; tone: "up" | "down" | "flat" } | null {
  if (previous === null || !Number.isFinite(previous)) return null
  if (previous === 0) {
    if (current === 0) return { text: "0%", tone: "flat" }
    return { text: "New", tone: "up" }
  }
  const pct = ((current - previous) / previous) * 100
  const rounded = Math.round(pct)
  if (rounded === 0) return { text: "0%", tone: "flat" }
  return {
    text: `${rounded > 0 ? "+" : ""}${rounded}%`,
    tone: rounded > 0 ? "up" : "down",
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

const USER_SORT_OPTIONS: Array<[UserSortKey, string]> = [
  ["spendUsd", "Total cost"],
  ["sessionsCount", "Sessions created"],
  ["costPerSessionUsd", "$ per session"],
  ["costPerPrUsd", "Cost / PR"],
  ["costPerMergedPrUsd", "Cost / merged PR"],
]

const SESSION_SORT_OPTIONS: Array<[SessionSortKey, string]> = [
  ["spendUsd", "Spend"],
  ["prs", "Pull requests"],
  ["costPerPrUsd", "Cost / PR"],
  ["costPerMergedPrUsd", "Cost / merged"],
  ["createdAt", "Created"],
]

/** Sorting for the phone, where rows are cards and the column headers that sort on desktop are not shown. */
function PhoneSort<Key extends string>({ options, value, dir, onSelect, onFlip }: {
  options: Array<[Key, string]>
  value: Key
  dir: "desc" | "asc"
  onSelect: (key: Key) => void
  onFlip: () => void
}) {
  const byDate = value === "createdAt"
  const order = dir === "desc" ? (byDate ? "Newest first" : "Highest first") : (byDate ? "Oldest first" : "Lowest first")
  return (
    <div className="an-phone-sort">
      <select className="an-select" aria-label="Sort by" value={value} onChange={e => onSelect(e.target.value as Key)}>
        {options.map(([key, label]) => <option key={key} value={key}>Sort by {label.toLowerCase()}</option>)}
      </select>
      <button type="button" className="an-sort-dir" onClick={onFlip}>
        {dir === "desc" ? <ArrowDown size={15} aria-hidden /> : <ArrowUp size={15} aria-hidden />}
        {order}
      </button>
    </div>
  )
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
    return <span className="an-empty-cell">--</span>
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

function StackedSpendChart({
  daily,
  selectedFeature,
}: {
  daily: UsageAnalyticsDailyPoint[]
  selectedFeature: UsageAnalyticsFeature | ""
}) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const [containerWidth, setContainerWidth] = useState<number | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const visibleFeatures = selectedFeature ? [selectedFeature] : USAGE_ANALYTICS_FEATURES

  // Draw at the width on screen, so the axis text is not scaled down with the chart on a phone.
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(entries => {
      const measured = entries[0]?.contentRect.width
      if (measured) setContainerWidth(Math.round(measured))
    })
    observer.observe(wrap)
    return () => observer.disconnect()
  }, [])

  // A day picked by tap belongs to the range it was picked in.
  useEffect(() => setHoveredIndex(null), [daily])

  const layout = usageChartLayout(containerWidth, daily.length)
  const { width, height, padLeft, padRight, padTop, plotW, plotH, slotW, barW } = layout

  const maxDaily = Math.max(...daily.map(d => d.spendUsd), 1)
  const maxCumulative = Math.max(...daily.map(d => d.cumulativeSpendUsd), maxDaily, 1)

  // A finger has no hover, so the day follows the pointer and stays selected after a tap.
  const selectAt = (event: React.PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    const index = usageChartIndexAt(event.clientX - box.left, box.width, layout, daily.length)
    // Over the axis margins the last picked day stays, as it did before; leaving the chart clears it.
    if (index !== null) setHoveredIndex(index)
  }
  const shownIndex = hoveredIndex !== null && hoveredIndex < daily.length ? hoveredIndex : null
  const activePoint = shownIndex !== null ? daily[shownIndex] : daily[daily.length - 1]

  const cumulativePath = daily.map((point, index) => {
    const x = padLeft + index * slotW + slotW / 2
    const y = padTop + plotH - (point.cumulativeSpendUsd / maxCumulative) * plotH
    return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`
  }).join(" ")

  const yTicks = [0, 0.25, 0.5, 0.75, 1]

  return (
    <div className="an-chart-wrap" ref={wrapRef}>
      <svg
        className="an-chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Daily spend by software factory area with cumulative spend line"
        onPointerDown={selectAt}
        onPointerMove={selectAt}
        onPointerLeave={event => { if (event.pointerType === "mouse") setHoveredIndex(null) }}
      >
        {yTicks.map(tick => {
          const y = padTop + plotH * (1 - tick)
          return (
            <g key={tick}>
              <line x1={padLeft} x2={width - padRight} y1={y} y2={y} className="an-chart-grid" />
              <text x={padLeft - 8} y={y + 4} textAnchor="end" className="an-chart-axis">
                {formatAxisUsd(maxDaily * tick)}
              </text>
              <text x={width - padRight + 8} y={y + 4} textAnchor="start" className="an-chart-axis an-chart-axis-right">
                {formatAxisUsd(maxCumulative * tick)}
              </text>
            </g>
          )
        })}

        {daily.map((point, index) => {
          const x = padLeft + index * slotW + (slotW - barW) / 2
          const isHovered = shownIndex === index
          let stackedHeight = 0

          return (
            <g key={point.date} className={`an-chart-col${isHovered ? " hovered" : ""}`}>
              <rect
                x={padLeft + index * slotW}
                y={padTop}
                width={slotW}
                height={plotH}
                fill={isHovered ? "var(--ui-secondary)" : "transparent"}
                fillOpacity={isHovered ? 0.55 : 0}
              />
              {visibleFeatures.map(feature => {
                const value = point.spendByFeature[feature] ?? 0
                if (value <= 0) return null
                const segH = Math.max(1.5, (value / maxDaily) * plotH)
                const y = padTop + plotH - stackedHeight - segH
                stackedHeight += segH
                return (
                  <rect
                    key={feature}
                    x={x}
                    y={y}
                    width={barW}
                    height={segH}
                    fill={FEATURE_META[feature].color}
                    rx={Math.min(1.5, barW / 2)}
                  />
                )
              })}
              {showsUsageChartLabel(index, daily.length, layout) && (
                <text
                  x={padLeft + index * slotW + slotW / 2}
                  y={height - 10}
                  textAnchor="middle"
                  className="an-chart-axis"
                >
                  {formatShortDate(point.date)}
                </text>
              )}
            </g>
          )
        })}

        {daily.length > 1 && (
          <path d={cumulativePath} fill="none" className="an-cumulative-line" />
        )}
        {shownIndex !== null && daily[shownIndex] && (
          <circle
            cx={padLeft + shownIndex * slotW + slotW / 2}
            cy={padTop + plotH - (daily[shownIndex].cumulativeSpendUsd / maxCumulative) * plotH}
            r={3.5}
            className="an-cumulative-dot"
          />
        )}
      </svg>

      {activePoint && (
        <div className="an-chart-readout">
          <strong>{formatShortDate(activePoint.date)}</strong>
          <span>Daily: <b>{formatUsd(activePoint.spendUsd)}</b></span>
          <span>Cumulative: <b>{formatUsd(activePoint.cumulativeSpendUsd)}</b></span>
          {visibleFeatures
            .filter(feature => (activePoint.spendByFeature[feature] ?? 0) > 0)
            .map(feature => (
              <span key={feature} className="an-readout-feature">
                <i style={{ backgroundColor: FEATURE_META[feature].color }} />
                {FEATURE_META[feature].label}: {formatUsd(activePoint.spendByFeature[feature])}
              </span>
            ))}
          <span>Sessions: {activePoint.sessionsCount}</span>
          <span>PRs: {activePoint.prsCreatedCount} ({activePoint.prsMergedCount} merged)</span>
        </div>
      )}
    </div>
  )
}

export default function UsageAnalyticsPanel({
  onOpenSession,
  gatewayUsageUrl,
}: {
  onOpenSession: (sessionId: string) => void
  /** The gateway's own usage dashboard, filtered to Moyai traffic, for detail this page leaves out. */
  gatewayUsageUrl?: string
}) {
  const [days, setDays] = useState<UsageAnalyticsDays>(30)
  const [scope, setScope] = useState<UsageAnalyticsScope>("all")
  const [feature, setFeature] = useState<UsageAnalyticsFeature | "">("")
  const [teamId, setTeamId] = useState("")
  const [harnessId, setHarnessId] = useState("")
  const [tab, setTab] = useState<BreakdownTab>("users")
  const [search, setSearch] = useState("")
  const [userSortBy, setUserSortBy] = useState<UserSortKey>("sessionsCount")
  const [userSortDir, setUserSortDir] = useState<"desc" | "asc">("desc")
  const [sessionSortBy, setSessionSortBy] = useState<SessionSortKey>("spendUsd")
  const [sessionSortDir, setSessionSortDir] = useState<"desc" | "asc">("desc")
  const [expandSizeLegend, setExpandSizeLegend] = useState(false)
  const [data, setData] = useState<UsageAnalyticsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const phone = usePhone()

  const activeRequestRef = useRef<AbortController | null>(null)
  const requestSeqRef = useRef(0)

  const load = useCallback(async (forceRefresh = false) => {
    activeRequestRef.current?.abort()
    const controller = new AbortController()
    activeRequestRef.current = controller
    const seq = ++requestSeqRef.current

    if (forceRefresh) setRefreshing(true)
    else setLoading(prev => prev && !data)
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

    const dir = userSortDir === "desc" ? -1 : 1
    const numeric = (user: UsageAnalyticsUserRow) => {
      if (userSortBy === "sessionsCount") return user.sessionsCount
      if (userSortBy === "spendUsd") return user.spendUsd
      if (userSortBy === "costPerSessionUsd") return user.costPerSessionUsd ?? -1
      if (userSortBy === "costPerPrUsd") return user.costPerPrUsd ?? -1
      return user.costPerMergedPrUsd ?? -1
    }
    return [...rows].sort((a, b) => (numeric(a) - numeric(b)) * dir)
  }, [data, search, userSortBy, userSortDir])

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

    const dir = sessionSortDir === "desc" ? -1 : 1
    return [...rows].sort((a, b) => {
      const val = (row: UsageAnalyticsSessionRow) => {
        if (sessionSortBy === "prs") return row.prs.length
        if (sessionSortBy === "costPerPrUsd") return row.costPerPrUsd ?? -1
        if (sessionSortBy === "costPerMergedPrUsd") return row.costPerMergedPrUsd ?? -1
        if (sessionSortBy === "createdAt") return Date.parse(row.createdAt)
        return row[sessionSortBy]
      }
      return (val(a) - val(b)) * dir
    })
  }, [data, search, sessionSortBy, sessionSortDir])

  const toggleUserSort = (key: UserSortKey) => {
    if (userSortBy === key) setUserSortDir(d => d === "desc" ? "asc" : "desc")
    else {
      setUserSortBy(key)
      setUserSortDir("desc")
    }
  }

  const toggleSessionSort = (key: SessionSortKey) => {
    if (sessionSortBy === key) setSessionSortDir(d => d === "desc" ? "asc" : "desc")
    else {
      setSessionSortBy(key)
      setSessionSortDir("desc")
    }
  }

  const spendDelta = data ? formatDelta(data.summary.totalSpendUsd, data.summary.previousSpendUsd) : null

  return (
    <div className="an-panel">
      <div className="an-inner">
        <PanelHeader
          title="Usage analytics"
          description="Gateway spend by software factory area, user efficiency, and cost per pull request."
        >
          {gatewayUsageUrl && (
            <Button variant="secondary" size="sm" asChild>
              <a href={gatewayUsageUrl} target="_blank" rel="noreferrer">
                <ExternalLink size={14} aria-hidden />
                Open in AI gateway
              </a>
            </Button>
          )}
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
            <select
              className="an-select"
              aria-label="Filter by feature area"
              value={feature}
              onChange={e => setFeature(e.target.value as UsageAnalyticsFeature | "")}
            >
              <option value="">All features</option>
              {USAGE_ANALYTICS_FEATURES.map(item => (
                <option key={item} value={item}>{FEATURE_META[item].label}</option>
              ))}
            </select>

            <div className="an-segmented" role="group" aria-label="Date range">
              {USAGE_ANALYTICS_DAYS.map(option => (
                <button
                  key={option}
                  type="button"
                  className={days === option ? "active" : undefined}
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
                  onClick={() => setScope("all")}
                >
                  All users
                </button>
                <button
                  type="button"
                  className={scope === "mine" ? "active" : undefined}
                  onClick={() => setScope("mine")}
                >
                  My usage
                </button>
              </div>
            )}

            {data && data.filters.teams.length > 0 && (
              <select
                className="an-select"
                aria-label="Filter by team"
                value={teamId}
                onChange={e => setTeamId(e.target.value)}
              >
                <option value="">All teams</option>
                {data.filters.teams.map(team => (
                  <option key={team.id} value={team.id}>{team.label}</option>
                ))}
              </select>
            )}

            {data && data.filters.harnesses.length > 0 && (
              <select
                className="an-select"
                aria-label="Filter by harness"
                value={harnessId}
                onChange={e => setHarnessId(e.target.value)}
              >
                <option value="">All harnesses</option>
                {data.filters.harnesses.map(h => (
                  <option key={h} value={h}>{h}</option>
                ))}
              </select>
            )}
          </div>

          {data && (
            <span className="an-range-label">
              {formatShortDate(data.range.startDate)} - {formatShortDate(data.range.endDate)} ({timeZoneLabel(data.range.timeZone ?? "UTC")})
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
          <div className="an-loading">Loading usage analytics...</div>
        ) : !data ? null : (
          <>
            <section className="an-card an-hero-card" aria-label="Spend by software factory area">
              <div className="an-hero-top">
                <div className="an-hero-spend">
                  <div className="an-hero-figure-row">
                    <span className="an-hero-amount">{formatUsd(data.summary.totalSpendUsd)}</span>
                    {spendDelta && (
                      <span className={`an-delta ${spendDelta.tone}`}>{spendDelta.text}</span>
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
                  <div className="an-hero-stat an-hero-stat-accent">
                    <span className="an-hero-stat-label">
                      <GitMerge size={13} /> Cost per merged PR
                    </span>
                    <strong className="an-hero-stat-value">{formatUsd(data.summary.costPerMergedPrUsd)}</strong>
                    <span className="an-hero-stat-sub">
                      {data.summary.prsMergedCount} merged · {formatPercent(data.summary.mergeRate)} rate
                    </span>
                  </div>
                  <div className="an-hero-stat">
                    <span className="an-hero-stat-label">Cost per session</span>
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
                      className={`an-legend-item${isSelected ? " active" : ""}${feature && !isSelected ? " dimmed" : ""}`}
                      onClick={() => setFeature(prev => prev === row.feature ? "" : row.feature)}
                    >
                      <span className="an-legend-dot" style={{ backgroundColor: FEATURE_META[row.feature].color }} />
                      <span className="an-legend-label">{row.label}</span>
                      <span className="an-legend-val">{formatUsd(row.spendUsd)}</span>
                    </button>
                  )
                })}
                <span className="an-legend-cumulative">
                  <span className="an-legend-line" />
                  Cumulative
                </span>
              </div>

              <StackedSpendChart daily={data.daily} selectedFeature={feature} />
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
                    Models &amp; Harnesses <span>{data.models.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "mcps"}
                    className={tab === "mcps" ? "active" : undefined}
                    onClick={() => setTab("mcps")}
                  >
                    MCPs <span>{data.mcps.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "skills"}
                    className={tab === "skills" ? "active" : undefined}
                    onClick={() => setTab("skills")}
                  >
                    Skills <span>{data.skills.length}</span>
                  </button>
                </div>

                {tab !== "models" && (
                  <SearchField
                    value={search}
                    onChange={setSearch}
                    placeholder={SEARCH_PLACEHOLDERS[tab]}
                  />
                )}
                {phone && tab === "users" && (
                  <PhoneSort options={USER_SORT_OPTIONS} value={userSortBy} dir={userSortDir}
                    onSelect={toggleUserSort} onFlip={() => setUserSortDir(d => d === "desc" ? "asc" : "desc")} />
                )}
                {phone && tab === "sessions" && (
                  <PhoneSort options={SESSION_SORT_OPTIONS} value={sessionSortBy} dir={sessionSortDir}
                    onSelect={toggleSessionSort} onFlip={() => setSessionSortDir(d => d === "desc" ? "asc" : "desc")} />
                )}
              </div>

              {tab === "users" && (expandSizeLegend || (phone && filteredUsers.length > 0)) && (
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
                          <th>Email</th>
                          <th>Name</th>
                          <th className="num">
                            <button type="button" className={userSortBy === "spendUsd" ? "active" : undefined} onClick={() => toggleUserSort("spendUsd")}>
                              Total cost <ArrowUpDown size={11} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" className={userSortBy === "sessionsCount" ? "active" : undefined} onClick={() => toggleUserSort("sessionsCount")}>
                              Sessions created <ArrowUpDown size={11} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" className={userSortBy === "costPerSessionUsd" ? "active" : undefined} onClick={() => toggleUserSort("costPerSessionUsd")}>
                              $ per session <ArrowUpDown size={11} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" className={userSortBy === "costPerPrUsd" ? "active" : undefined} onClick={() => toggleUserSort("costPerPrUsd")}>
                              Cost / PR <ArrowUpDown size={11} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" className={userSortBy === "costPerMergedPrUsd" ? "active" : undefined} onClick={() => toggleUserSort("costPerMergedPrUsd")}>
                              Cost / merged PR <ArrowUpDown size={11} />
                            </button>
                          </th>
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
                              Sessions with merged PRs by size
                            </button>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredUsers.map(userRow => (
                          <tr key={userRow.userId}>
                            <td className="an-email-cell">{userRow.email || userRow.userId}</td>
                            <td className="an-name-cell">
                              <strong>{userRow.name}</strong>
                              {userRow.teamLabel && <span className="an-sub-inline">{userRow.teamLabel}</span>}
                            </td>
                            <td className="num strong an-lead-stat" data-label="Total cost">{formatUsd(userRow.spendUsd)}</td>
                            <td className="num" data-label="Sessions created">{userRow.sessionsCount.toLocaleString("en-US")}</td>
                            <td className="num" data-label="$ per session">{formatUsd(userRow.costPerSessionUsd)}</td>
                            <td className="num" data-label="Cost / PR">{formatUsd(userRow.costPerPrUsd)}</td>
                            <td className="num strong" data-label="Cost / merged PR">{formatUsd(userRow.costPerMergedPrUsd)}</td>
                            <td className="an-size-col" data-label="Sessions by size">
                              <SizeDistributionBar counts={userRow.sessionsBySize} expanded={expandSizeLegend || phone} />
                            </td>
                            <td className="an-size-col" data-label="Sessions with merged PRs by size">
                              <SizeDistributionBar counts={userRow.mergedPrSessionsBySize} expanded={expandSizeLegend || phone} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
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
                          <th>Area</th>
                          <th>User</th>
                          <th>Harness / Model</th>
                          <th>
                            <button type="button" onClick={() => toggleSessionSort("prs")}>
                              Pull requests <ArrowUpDown size={11} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" onClick={() => toggleSessionSort("spendUsd")}>
                              Spend <ArrowUpDown size={11} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" onClick={() => toggleSessionSort("costPerPrUsd")}>
                              Cost / PR <ArrowUpDown size={11} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" onClick={() => toggleSessionSort("costPerMergedPrUsd")}>
                              Cost / merged <ArrowUpDown size={11} />
                            </button>
                          </th>
                          <th className="num">
                            <button type="button" onClick={() => toggleSessionSort("createdAt")}>
                              Created <ArrowUpDown size={11} />
                            </button>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredSessions.map(session => (
                          <tr key={session.id}>
                            <td className="an-session-cell">
                              {session.canOpen ? (
                                <button
                                  type="button"
                                  className="an-session-link"
                                  onClick={() => onOpenSession(session.id)}
                                  title={session.title}
                                >
                                  {session.title || session.id}
                                </button>
                              ) : (
                                <span className="an-session-title" title={session.title}>
                                  {session.title || session.id}
                                </span>
                              )}
                            </td>
                            <td data-label="Area">
                              <span className="an-area-pill">
                                <i style={{ backgroundColor: FEATURE_META[session.feature].color }} />
                                {FEATURE_META[session.feature].label}
                              </span>
                            </td>
                            <td data-label="User">
                              <div className="an-user-cell">
                                <span>{session.userName}</span>
                                {session.teamLabel && <span className="an-sub">{session.teamLabel}</span>}
                              </div>
                            </td>
                            <td className="an-wide-cell" data-label="Harness / Model">
                              <div className="an-harness-cell">
                                <span className="an-harness-badge">
                                  <HarnessLogo harnessId={session.harnessId} size={13} />
                                  {session.harnessId}
                                </span>
                                <span className="an-sub an-mono">{session.modelId}</span>
                              </div>
                            </td>
                            <td className="an-wide-cell" data-label="Pull requests">
                              {session.prs.length === 0 ? (
                                <span className="an-empty-cell">--</span>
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
                            <td className="num strong" data-label="Spend">{formatUsd(session.spendUsd)}</td>
                            <td className="num" data-label="Cost / PR">{formatUsd(session.costPerPrUsd)}</td>
                            <td className="num strong" data-label="Cost / merged">{formatUsd(session.costPerMergedPrUsd)}</td>
                            <td className="num" data-label="Created">{formatLocalDate(session.createdAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              )}

              {tab === "mcps" && <UsageToolsChart rows={data.mcps} daily={data.toolsDaily} kind="mcp" />}
              {tab === "mcps" && (
                <UsageToolsTable
                  rows={data.mcps}
                  search={search}
                  kind="mcp"
                  icon={Plug}
                  note="MCP tool calls made in this period, grouped by server."
                />
              )}

              {tab === "skills" && <UsageToolsChart rows={data.skills} daily={data.toolsDaily} kind="skill" />}
              {tab === "skills" && (
                <UsageToolsTable
                  rows={data.skills}
                  search={search}
                  kind="skill"
                  icon={BookOpen}
                  note="Skills Hub loads in this period, from the tool or the composer. Counting began when this view shipped, and built-in skills are not counted."
                />
              )}

              {tab === "models" && (
                <div className="an-models-grid">
                  <div>
                    <h4 className="an-subtable-title">By model</h4>
                    {data.models.length === 0 ? (
                      <p className="an-empty-note">No model usage recorded in this window.</p>
                    ) : (
                      <table className="an-table">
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
                              <td className="an-wide-cell">
                                <div className="an-user-cell">
                                  <span className="an-mono">{model.modelId}</span>
                                  <span className="an-sub">{model.provider}</span>
                                </div>
                              </td>
                              <td className="num" data-label="Sessions">{model.sessionsCount}</td>
                              <td className="num" data-label="Tokens">{formatCompactNumber(model.totalTokens)}</td>
                              <td className="num strong" data-label="Spend">{formatUsd(model.spendUsd)}</td>
                              <td className="num" data-label="Share">{formatPercent(model.shareOfSpend)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>

                  <div>
                    <h4 className="an-subtable-title">By harness</h4>
                    {data.harnesses.length === 0 ? (
                      <p className="an-empty-note">No harness activity recorded in this window.</p>
                    ) : (
                      <table className="an-table">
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
                              <td className="an-wide-cell">
                                <span className="an-harness-badge">
                                  <HarnessLogo harnessId={harness.harnessId} size={13} />
                                  {harness.harnessId}
                                </span>
                              </td>
                              <td className="num" data-label="Sessions">{harness.sessionsCount}</td>
                              <td className="num" data-label="PRs">{harness.prsCreatedCount} ({harness.prsMergedCount} merged)</td>
                              <td className="num strong" data-label="Spend">{formatUsd(harness.spendUsd)}</td>
                              <td className="num" data-label="Cost / PR">{formatUsd(harness.costPerPrUsd)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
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
