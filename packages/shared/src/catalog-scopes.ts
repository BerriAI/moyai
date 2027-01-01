import { z } from "zod"

/** Who a skill or MCP server is available to. One vocabulary for every customization. */
export const CatalogScope = z.enum(["personal", "team", "org", "global"])
export type CatalogScope = z.infer<typeof CatalogScope>

export const CatalogAudience = z.object({ scope: CatalogScope, id: z.string().optional(), name: z.string().optional() })
export type CatalogAudience = z.infer<typeof CatalogAudience>

/** What the gateway grants beyond the signed-in person, keyed by skill name and MCP server ID. */
export const CatalogScopes = z.object({
  skills: z.record(z.array(CatalogAudience)),
  mcps: z.record(z.array(CatalogAudience)),
})
export type CatalogScopes = z.infer<typeof CatalogScopes>

const widestFirst: readonly CatalogScope[] = ["global", "org", "team", "personal"]

/** Everyone an item reaches, widest first. Something nobody else was granted is personal. */
export function catalogAudiences(granted: readonly CatalogAudience[] | undefined, everyone = false): CatalogAudience[] {
  const shared = [...(everyone ? [{ scope: "global" as const }] : []), ...(granted ?? []).filter(item => item.scope !== "global" || !everyone)]
  if (!shared.length) return [{ scope: "personal" }]
  return shared.sort((a, b) => widestFirst.indexOf(a.scope) - widestFirst.indexOf(b.scope))
}

export type CatalogScopeFilter = { scope: CatalogScope | "all"; id?: string }

export function inCatalogScope(audiences: readonly CatalogAudience[], filter: CatalogScopeFilter) {
  return filter.scope === "all" || audiences.some(item => item.scope === filter.scope && (!filter.id || item.id === filter.id))
}
