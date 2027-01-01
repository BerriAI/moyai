import { z } from "zod"
import type { CatalogAudience, CatalogScopes } from "@moyai/shared"

/** Reads one gateway route with the person's own sign-in. Undefined when it is not found there, and throws when refused. */
type Read = (path: string) => Promise<unknown>

// Each team costs two gateway reads. Past this many the answer says it is incomplete.
const MAX_TEAMS = 25
const names = z.array(z.string()).nullish()
const Me = z.object({ teams: names, user_role: z.string().nullish() })
const Team = z.object({ team_info: z.object({
  team_alias: z.string().nullish(),
  object_permission: z.object({ skills: names }).nullish(),
  access_group_skill_names: names,
}) })
const Server = z.object({ server_id: z.string().min(1), allow_all_keys: z.boolean().nullish() })
const Servers = z.union([z.array(Server), z.object({ data: z.array(Server) }).transform(page => page.data)])

/** The registry, by either path the gateway serves it on. Undefined when it serves neither. */
async function servers(read: Read, query = "") {
  for (const path of ["/v1/mcp/server", "/mcp/server"]) {
    const raw = await read(path + query)
    if (raw !== undefined) return Servers.parse(raw)
  }
}

/**
 * Who each skill and MCP server is shared with, as LiteLLM grants them.
 *
 * Global: a published skill (the list already says so) or an MCP server with `allow_all_keys`.
 * Team: a skill the team's object permission or access groups name, or an MCP server the
 * gateway's own team filter returns. Anything left is personal, but only when `complete`:
 * a gateway admin lists items granted to teams they are not in, and past MAX_TEAMS some
 * teams go unread, so in both cases an item without a grant here has an unknown audience.
 * A gateway with no MCP registry still answers for skills, and leaves `mcps` out.
 * LiteLLM has no organization grant for either yet: an organization's MCP list caps what its
 * teams may use and its skill list is not read, so nothing is reported as organization-wide.
 */
export async function catalogScopes(read: Read): Promise<CatalogScopes> {
  const skills = new Map<string, CatalogAudience[]>()
  const mcps = new Map<string, CatalogAudience[]>()
  const add = (map: Map<string, CatalogAudience[]>, key: string, audience: CatalogAudience) =>
    map.set(key, [...map.get(key) ?? [], audience])

  // Membership comes from the gateway on every read, so a stale or missing answer cannot pass as "no teams".
  const me = Me.parse(await read("/v2/user/info"))
  const mine = [...new Set(me.teams ?? [])]
  const teamIds = mine.slice(0, MAX_TEAMS)
  const [everyone, ...perTeam] = await Promise.all([
    servers(read),
    ...teamIds.map(async id => {
      const query = new URLSearchParams({ team_id: id })
      // A team the gateway no longer has grants nothing.
      const found = await read(`/team/info?${query}&include_members=false`)
      if (found === undefined) return
      return { info: Team.parse(found).team_info, servers: await servers(read, `?${query}`) }
    }),
  ])

  const global = new Set((everyone ?? []).filter(server => server.allow_all_keys).map(server => server.server_id))
  for (const id of global) add(mcps, id, { scope: "global" })
  perTeam.forEach((granted, index) => {
    if (!granted) return
    const { info, servers } = granted
    const id = teamIds[index]
    const audience: CatalogAudience = { scope: "team", id, name: info.team_alias || id }
    for (const name of new Set([...info.object_permission?.skills ?? [], ...info.access_group_skill_names ?? []])) add(skills, name, audience)
    // The team filter also returns every global server. Those are not the team's own.
    for (const server of servers ?? []) if (!server.allow_all_keys && !global.has(server.server_id)) add(mcps, server.server_id, audience)
  })
  const seesEverything = ["proxy_admin", "proxy_admin_viewer"].includes(me.user_role ?? "")
  // One team's registry read going missing would make its servers look personal, so then none are labelled.
  const registry = everyone && perTeam.every(granted => !granted || granted.servers)
  return { skills: Object.fromEntries(skills), ...(registry && { mcps: Object.fromEntries(mcps) }), complete: !seesEverything && mine.length <= MAX_TEAMS }
}
