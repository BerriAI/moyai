import { z } from "zod"
import type { CatalogAudience, CatalogScopes, SharingGroups } from "@moyai/shared"

/** Reads one gateway route with the person's own sign-in. Undefined when it is not found there, and throws when refused. */
type Read = (path: string) => Promise<unknown>

// Each team costs two gateway reads, so a person in very many teams sees only these labelled.
const MAX_TEAMS = 25
const names = z.array(z.string()).nullish()
const Team = z.object({ team_info: z.object({
  object_permission: z.object({ skills: names }).nullish(),
  access_group_skill_names: names,
}) })
const Server = z.object({ server_id: z.string().min(1), allow_all_keys: z.boolean().nullish() })
const Servers = z.union([z.array(Server), z.object({ data: z.array(Server) }).transform(page => page.data)])

/**
 * Who each skill and MCP server is shared with, as LiteLLM grants them.
 *
 * Global: a published skill (the list already says so) or an MCP server with `allow_all_keys`.
 * Team: a skill the team's object permission or access groups name, or an MCP server the
 * gateway's own team filter returns. Anything left is personal.
 * LiteLLM has no organization grant for either yet: an organization's MCP list caps what its
 * teams may use and its skill list is not read, so nothing is reported as organization-wide.
 */
export async function catalogScopes(read: Read, groups: SharingGroups): Promise<CatalogScopes> {
  const skills = new Map<string, CatalogAudience[]>()
  const mcps = new Map<string, CatalogAudience[]>()
  const add = (map: Map<string, CatalogAudience[]>, key: string, audience: CatalogAudience) =>
    map.set(key, [...map.get(key) ?? [], audience])

  const teams = groups.teams.slice(0, MAX_TEAMS)
  const [everyone, ...perTeam] = await Promise.all([
    read("/v1/mcp/server").then(raw => Servers.parse(raw ?? [])),
    ...teams.map(async team => {
      const query = new URLSearchParams({ team_id: team.id })
      // Moyai can know a team the gateway does not, and a team unknown there grants nothing.
      const found = await read(`/team/info?${query}&include_members=false`)
      if (found === undefined) return
      const servers = Servers.parse(await read(`/v1/mcp/server?${query}`) ?? [])
      return { info: Team.parse(found).team_info, servers }
    }),
  ])

  const global = new Set(everyone.filter(server => server.allow_all_keys).map(server => server.server_id))
  for (const id of global) add(mcps, id, { scope: "global" })
  perTeam.forEach((granted, index) => {
    if (!granted) return
    const { info, servers } = granted
    const audience: CatalogAudience = { scope: "team", ...teams[index] }
    for (const name of new Set([...info.object_permission?.skills ?? [], ...info.access_group_skill_names ?? []])) add(skills, name, audience)
    // The team filter also returns every global server. Those are not the team's own.
    for (const server of servers) if (!server.allow_all_keys && !global.has(server.server_id)) add(mcps, server.server_id, audience)
  })
  return { skills: Object.fromEntries(skills), mcps: Object.fromEntries(mcps) }
}
