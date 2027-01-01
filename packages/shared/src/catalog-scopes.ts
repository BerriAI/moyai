import { z } from "zod"

/** Who a skill or MCP server is available to. One vocabulary for every customization. */
export const CatalogScope = z.enum(["personal", "team", "org", "global"])
export type CatalogScope = z.infer<typeof CatalogScope>

export const CatalogAudience = z.object({ scope: CatalogScope, id: z.string().optional(), name: z.string().optional() })
export type CatalogAudience = z.infer<typeof CatalogAudience>

/** What the gateway grants beyond the signed-in person, keyed by skill name and MCP server ID. */
export const CatalogScopes = z.object({
  skills: z.record(z.array(CatalogAudience)),
  /** Absent when the gateway's MCP registry could not be read. */
  mcps: z.record(z.array(CatalogAudience)).optional(),
  /** False when some grants could not be read, so an item without one here has an unknown audience. */
  complete: z.boolean(),
})
export type CatalogScopes = z.infer<typeof CatalogScopes>

const widestFirst: readonly CatalogScope[] = ["global", "org", "team", "personal"]

/**
 * Everyone an item reaches, widest first. Something no team and not everyone was granted is personal.
 * Personal does not promise one person: the gateway can grant an item to other people or keys directly.
 * Undefined when that cannot be told: no grant is known and the grants are incomplete.
 */
export function catalogAudiences(scopes: Pick<CatalogScopes, "complete">, granted: readonly CatalogAudience[] | undefined, everyone = false): CatalogAudience[] | undefined {
  const shared = [...(everyone ? [{ scope: "global" as const }] : []), ...(granted ?? []).filter(item => item.scope !== "global" || !everyone)]
  if (!shared.length) return scopes.complete ? [{ scope: "personal" }] : undefined
  return shared.sort((a, b) => widestFirst.indexOf(a.scope) - widestFirst.indexOf(b.scope))
}

export type CatalogScopeFilter = { scope: CatalogScope | "all"; id?: string }

/** An item with an unknown audience shows under All only. */
export function inCatalogScope(audiences: readonly CatalogAudience[] | undefined, filter: CatalogScopeFilter) {
  return filter.scope === "all" || Boolean(audiences?.some(item => item.scope === filter.scope && (!filter.id || item.id === filter.id)))
}
