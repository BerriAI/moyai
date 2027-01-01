import type { UsageAnalyticsToolDailyPoint, UsageAnalyticsToolRow } from "@moyai/shared"
import { brandIcon } from "./connectorIcons"

export type UsageToolKind = "mcp" | "skill"

/** Which existing logo a ranked MCP server or skill row shows. Anything unmatched gets a monogram tile. */
export type UsageToolLogo =
  | { type: "moyai" }
  | { type: "litellm" }
  | { type: "connector"; name: string; logoUrl?: string }

const LITELLM_SERVERS = new Set(["litellm", "litellm_admin"])
const BRANDED_BUILTINS: Record<string, string> = { slack: "slack", slack_files: "slack", onepassword: "1password" }

/** The brand a skill is named after, such as `linear-triage`, when Moyai bundles its mark. */
function skillBrand(name: string): string | undefined {
  return [name, ...name.split("-")].find(part => part.length > 2 && brandIcon(undefined, part))
}

export function usageToolLogo(row: Pick<UsageAnalyticsToolRow, "id" | "name" | "source" | "logoUrl">, kind: UsageToolKind): UsageToolLogo {
  if (kind === "skill") return { type: "connector", name: skillBrand(row.name) ?? row.name }
  if (LITELLM_SERVERS.has(row.id)) return { type: "litellm" }
  if (row.source === "builtin") {
    const brand = BRANDED_BUILTINS[row.id]
    return brand ? { type: "connector", name: brand } : { type: "moyai" }
  }
  return { type: "connector", name: row.name, ...(row.logoUrl ? { logoUrl: row.logoUrl } : {}) }
}

/** Up to two initials for a name like `release-notes` or `Google Drive`. */
export function monogram(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const letters = words.length > 1 ? words.slice(0, 2).map(word => [...word][0]).join("") : [...(words[0] ?? "")].slice(0, 2).join("")
  return letters.toUpperCase() || "?"
}

export function filterUsageTools(rows: UsageAnalyticsToolRow[], search: string): UsageAnalyticsToolRow[] {
  const q = search.trim().toLowerCase()
  return q ? rows.filter(row => row.name.toLowerCase().includes(q) || row.id.toLowerCase().includes(q)) : rows
}

/** How many MCP servers or skills get their own colour in the daily chart. The rest fold into "Other". */
export const USAGE_TOOL_SERIES_LIMIT = 6
/** The combined "Other" series. Empty, so it can never equal a real server or skill key. */
export const USAGE_TOOL_OTHER = ""

export interface UsageToolChartDay {
  date: string
  total: number
  /** Distinct MCP servers or skills used from the start of the range through this day. */
  toDate: number
  /** Calls per series key, in series order, with `USAGE_TOOL_OTHER` last. */
  segments: Array<{ key: string; value: number }>
}

/**
 * The daily chart's series and stacks. The busiest rows of the whole range keep their own series
 * and colour, whatever the search box shows, so a colour always means the same server or skill.
 */
export function usageToolChart(
  rows: UsageAnalyticsToolRow[],
  daily: UsageAnalyticsToolDailyPoint[],
  kind: UsageToolKind,
): { series: UsageAnalyticsToolRow[]; hasOther: boolean; days: UsageToolChartDay[]; maxTotal: number } {
  const series = rows.slice(0, USAGE_TOOL_SERIES_LIMIT)
  const own = new Set(series.map(row => row.key))
  let hasOther = false
  const days = daily.map(point => {
    // Entries, not lookups: a skill may be named `constructor`.
    const counts = new Map(Object.entries(kind === "mcp" ? point.mcpCalls : point.skillLoads))
    const total = [...counts.values()].reduce((sum, value) => sum + value, 0)
    const other = [...counts].reduce((sum, [key, value]) => own.has(key) ? sum : sum + value, 0)
    if (other > 0) hasOther = true
    const segments = series.map(row => ({ key: row.key, value: counts.get(row.key) ?? 0 }))
    if (other > 0) segments.push({ key: USAGE_TOOL_OTHER, value: other })
    return { date: point.date, total, toDate: kind === "mcp" ? point.mcpsToDate : point.skillsToDate, segments: segments.filter(segment => segment.value > 0) }
  })
  return { series, hasOther, days, maxTotal: Math.max(0, ...days.map(day => day.total)) }
}

/** A round axis maximum at or above `value`, with a whole-number step for four gridlines. */
export function niceAxisMax(value: number): number {
  if (value <= 4) return 4
  const step = 10 ** Math.floor(Math.log10(value / 4))
  const unit = [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10].find(multiple => multiple * step * 4 >= value)! * step
  return Math.ceil(unit) * 4
}
