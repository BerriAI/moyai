import type { UsageAnalyticsToolRow } from "@moyai/shared"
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
