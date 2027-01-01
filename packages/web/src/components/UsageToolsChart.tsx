import { useState } from "react"
import type { UsageAnalyticsToolDailyPoint, UsageAnalyticsToolRow } from "@moyai/shared"
import { niceAxisMax, usageToolChart, USAGE_TOOL_OTHER, type UsageToolKind } from "../usageTools"
import { ToolLogo } from "./UsageToolsTable"

const seriesColor = (index: number) => `var(--an-series-${index + 1})`
const OTHER_COLOR = "var(--an-series-other)"
const TICKS = [0, 0.25, 0.5, 0.75, 1]
const SEGMENT_GAP = 2
const BAR_RADIUS = 4

function shortDate(isoDate: string): string {
  const date = new Date(`${isoDate}T00:00:00Z`)
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
}

/** A bar segment. Only the top of a stack is rounded: it is the data end. */
function segmentPath(x: number, y: number, width: number, height: number, top: boolean): string {
  const r = top ? Math.min(BAR_RADIUS, height, width / 2) : 0
  return `M${x},${y + height}V${y + r}a${r},${r} 0 0 1 ${r},${-r}H${x + width - r}a${r},${r} 0 0 1 ${r},${r}V${y + height}Z`
}

/**
 * Two charts over the selected range: how many different MCP servers or skills have been
 * used so far, and calls per day stacked by the busiest ones. They share one hovered day.
 */
export function UsageToolsChart({ rows, daily, kind }: {
  rows: UsageAnalyticsToolRow[]
  daily: UsageAnalyticsToolDailyPoint[]
  kind: UsageToolKind
}) {
  const [hoveredIndex, setHovered] = useState<number | null>(null)
  const { series, hasOther, days, maxTotal } = usageToolChart(rows, daily, kind)
  if (rows.length === 0 || days.length === 0) return null
  // The range can shrink while a day of the old, longer one is still hovered.
  const hovered = hoveredIndex !== null && hoveredIndex < days.length ? hoveredIndex : null

  const mcp = kind === "mcp"
  const noun = mcp ? "MCP servers" : "skills"
  const unit = mcp ? "calls" : "loads"
  const colorOf = new Map(series.map((row, index) => [row.key, seriesColor(index)]))
  const nameOf = new Map(series.map(row => [row.key, row.name]))
  const color = (key: string) => key === USAGE_TOOL_OTHER ? OTHER_COLOR : colorOf.get(key)!
  const active = days[hovered ?? days.length - 1]
  const last = days[days.length - 1]
  const labelEvery = days.length <= 10 ? 1 : days.length <= 31 ? 4 : 12
  const showLabel = (index: number) =>
    index === days.length - 1 || (index % labelEvery === 0 && days.length - 1 - index >= Math.ceil(labelEvery / 2))

  const height = 220
  const pad = { left: 40, right: 14, top: 14, bottom: 30 }
  const plotH = height - pad.top - pad.bottom
  const frame = (width: number) => {
    const plotW = width - pad.left - pad.right
    const slot = plotW / days.length
    return { width, plotW, slot, center: (index: number) => pad.left + index * slot + slot / 2 }
  }
  const axis = (f: ReturnType<typeof frame>, max: number) => TICKS.map(tick => {
    const y = pad.top + plotH * (1 - tick)
    return (
      <g key={tick}>
        <line x1={pad.left} x2={f.width - pad.right} y1={y} y2={y} className="an-chart-grid" />
        <text x={pad.left - 8} y={y + 4} textAnchor="end" className="an-chart-axis">{Math.round(max * tick).toLocaleString("en-US")}</text>
      </g>
    )
  })
  const dates = (f: ReturnType<typeof frame>) => days.map((day, index) => showLabel(index) && (
    <text key={day.date} x={f.center(index)} y={height - 9} textAnchor="middle" className="an-chart-axis">{shortDate(day.date)}</text>
  ))
  // Each day's full-height slot is the hover target, so thin bars and the line are easy to hit.
  const hits = (f: ReturnType<typeof frame>) => days.map((day, index) => (
    <rect key={day.date} x={pad.left + index * f.slot} y={pad.top} width={f.slot} height={plotH}
      fill={hovered === index ? "var(--ui-secondary)" : "transparent"} fillOpacity={0.55}
      onMouseEnter={() => setHovered(index)} />
  ))

  const growth = frame(360)
  const growthMax = niceAxisMax(last.toDate)
  const growthY = (value: number) => pad.top + plotH - (value / growthMax) * plotH
  const growthLine = days.map((day, index) => `${index === 0 ? "M" : "L"}${growth.center(index).toFixed(1)},${growthY(day.toDate).toFixed(1)}`).join(" ")
  const growthArea = `${growthLine}L${growth.center(days.length - 1).toFixed(1)},${pad.top + plotH}L${growth.center(0).toFixed(1)},${pad.top + plotH}Z`
  const marked = hovered ?? days.length - 1

  const bars = frame(640)
  const barsMax = niceAxisMax(maxTotal)
  const barW = Math.max(3, Math.min(24, bars.slot * 0.68))

  return (
    <div className="an-tools-charts" onMouseLeave={() => setHovered(null)}>
      <div className="an-tools-chart-row">
        <figure className="an-tools-chart">
          <figcaption>
            <strong>{last.toDate.toLocaleString("en-US")}</strong>
            <span>different {noun} used, {shortDate(days[0].date)} to {shortDate(last.date)}</span>
          </figcaption>
          <svg className="an-chart-svg" viewBox={`0 0 ${growth.width} ${height}`} role="img"
            aria-label={`Different ${noun} used so far, by day`}>
            {axis(growth, growthMax)}
            {hits(growth)}
            <path d={growthArea} className="an-tools-growth-area" />
            <path d={growthLine} className="an-tools-growth-line" />
            <circle cx={growth.center(marked)} cy={growthY(days[marked].toDate)} r={4.5} className="an-tools-growth-dot" />
            {dates(growth)}
          </svg>
        </figure>

        <figure className="an-tools-chart">
          <figcaption>
            <strong>{days.reduce((sum, day) => sum + day.total, 0).toLocaleString("en-US")}</strong>
            <span>{mcp ? "MCP tool calls" : "skill loads"} per day, by {mcp ? "server" : "skill"}</span>
          </figcaption>
          <svg className="an-chart-svg" viewBox={`0 0 ${bars.width} ${height}`} role="img"
            aria-label={`${mcp ? "MCP tool calls" : "Skill loads"} per day, stacked by ${mcp ? "server" : "skill"}`}>
            {axis(bars, barsMax)}
            {hits(bars)}
            {days.map((day, index) => {
              const x = bars.center(index) - barW / 2
              let base = pad.top + plotH
              return (
                <g key={day.date} pointerEvents="none">
                  {day.segments.map((segment, position) => {
                    const full = (segment.value / barsMax) * plotH
                    const top = position === day.segments.length - 1
                    // The gap between segments is surface, taken from the segment so the stack height stays true.
                    // A sliver keeps its full height: a gap would erase it.
                    const drawn = top || full < SEGMENT_GAP * 2 ? full : full - SEGMENT_GAP
                    base -= full
                    return <path key={segment.key} d={segmentPath(x, base + (full - drawn), barW, drawn, top)} fill={color(segment.key)} />
                  })}
                </g>
              )
            })}
            {dates(bars)}
          </svg>
        </figure>
      </div>

      <div className="an-tools-legend">
        {series.map(row => (
          <span key={row.key} className="an-tools-legend-item">
            <i style={{ backgroundColor: color(row.key) }} />
            <span className="an-tools-legend-logo"><ToolLogo row={row} kind={kind} size={13} /></span>
            {row.name}
          </span>
        ))}
        {hasOther && (
          <span className="an-tools-legend-item">
            <i style={{ backgroundColor: OTHER_COLOR }} />
            Other ({rows.length - series.length})
          </span>
        )}
      </div>

      <div className="an-chart-readout" role="status">
        <strong>{shortDate(active.date)}</strong>
        <span>{active.total.toLocaleString("en-US")} {unit}</span>
        <span><b>{active.toDate}</b> different {noun} so far</span>
        {active.segments.map(segment => (
          <span key={segment.key} className="an-readout-feature">
            <i style={{ backgroundColor: color(segment.key) }} />
            {segment.key === USAGE_TOOL_OTHER ? "Other" : nameOf.get(segment.key)}: {segment.value.toLocaleString("en-US")}
          </span>
        ))}
      </div>
    </div>
  )
}
