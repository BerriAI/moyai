import type { OutcomeMetric } from "@moyai/shared"

export function isPercent(unit: string) { return unit.includes("%") || unit.toLowerCase().includes("percent") }

export function formatMetric(value: number | null | undefined, unit = ""): string {
  if (value == null || !Number.isFinite(value)) return "—"
  if (isPercent(unit)) return `${value > 0 ? "+" : ""}${value.toFixed(1)}%`
  const abs = Math.abs(value)
  const suffix = unit && !/^(count|downloads?|#)$/i.test(unit) ? ` ${unit}` : ""
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B${suffix}`
  if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M${suffix}`
  if (abs >= 1e4) return `${(value / 1e3).toFixed(1)}k${suffix}`
  return `${Number.isInteger(value) ? value.toLocaleString() : value.toFixed(2)}${suffix}`
}

export function shortDate(date: string) {
  const value = new Date(date.length === 10 ? `${date}T00:00:00Z` : date)
  return Number.isNaN(value.getTime()) ? date : value.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: date.length === 10 ? "UTC" : undefined })
}

const DAYS = 8
const dayBefore = (day: string, count: number) => new Date(Date.parse(`${day}T00:00:00Z`) - count * 864e5).toISOString().slice(0, 10)

/** A count for each of the last days. A day without work is a zero, not a gap. */
export function dailyCounts(points: OutcomeMetric["points"], today: string, days = DAYS): OutcomeMetric["points"] {
  const byDay = new Map(points.map(point => [point.date.slice(0, 10), point.value]))
  const first = points[0]?.date.slice(0, 10) ?? today
  return Array.from({ length: days }, (_, index) => dayBefore(today, days - 1 - index))
    .filter(day => day >= first).map(date => ({ date, value: byDay.get(date) ?? 0 }))
}

/** The number to show first, and what it is compared with. */
export function outcomeHeadline(metric: OutcomeMetric, today: string): { value: string; detail: string } {
  if (metric.kind === "count") {
    const days = dailyCounts(metric.points, today, 7)
    const total = days.reduce((sum, day) => sum + day.value, 0)
    return { value: formatMetric(days.at(-1)?.value ?? 0, metric.unit), detail: `${metric.name} today, ${formatMetric(total, metric.unit)} in the last 7 days` }
  }
  const last = metric.points.at(-1)
  if (!last) return { value: "–", detail: `${metric.name}, not measured yet` }
  // Compare with a week earlier, or with the first reading of a newer number.
  const from = dayBefore(last.date.slice(0, 10), 7)
  const earlier = metric.points.filter(point => point.date.slice(0, 10) <= from).at(-1) ?? metric.points[0]
  return { value: formatMetric(last.value, metric.unit), detail: earlier === last ? metric.name : `${metric.name}, was ${formatMetric(earlier.value, metric.unit)} on ${shortDate(earlier.date)}` }
}

/** A supporting number over the same week. */
export function lately(metric: OutcomeMetric, today: string) {
  if (metric.kind === "count") return formatMetric(dailyCounts(metric.points, today, 7).reduce((sum, day) => sum + day.value, 0), metric.unit)
  return metric.points.length ? formatMetric(metric.points.at(-1)!.value, metric.unit) : "–"
}
