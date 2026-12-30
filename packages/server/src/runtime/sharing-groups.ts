import { z } from "zod"
import type { SharingGroups } from "@moyai/shared"
import { findDirectoryUser, groupsKey } from "../auth/accounts.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { readTeamAliases } from "../team-aliases.js"

/** How soon a change in LiteLLM reaches Moyai. */
const FRESH_MS = 5 * 60_000
/** How long the last answer stands when LiteLLM or the person's sign-in is unavailable. */
const USABLE_MS = 24 * 60 * 60_000
const RETRY_MS = 60_000
const LOAD_TIMEOUT_MS = 6_000
const MAX_TEAM_PAGES = 20
const ORGANIZATION_NAMES_KEY = "gateway-organization-names"

const Team = z.object({ id: z.string(), name: z.string().nullable(), organizationId: z.string().nullable() })
const Membership = z.object({ teams: z.array(Team), organizationIds: z.array(z.string()) })
type Membership = z.infer<typeof Membership>
// `left` names teams LiteLLM once listed for the person and no longer does.
const Saved = Membership.extend({ checkedAt: z.number(), left: z.array(z.string()).default([]) })
const Names = z.record(z.string())

type GroupSource = (userId: string) => Promise<Membership>
type Refresh = { source: GroupSource; running: Map<string, Promise<void>>; retryAt: Map<string, number> }
// Keyed by store, so a check inside a transaction reads the saved answer and
// never calls the gateway while it holds locks.
const refreshes = new WeakMap<Store, Refresh>()

export function useGroupSource(store: Store, source: GroupSource) {
  refreshes.set(store, { source, running: new Map(), retryAt: new Map() })
}

async function saved(store: Store, key: string) {
  return Saved.safeParse((await store.getSetting(key))?.value).data
}

async function membership(store: Store, userId: string, directoryId?: string): Promise<{ found?: Membership; left: readonly string[] }> {
  const key = groupsKey(directoryId ?? userId)
  let last = await saved(store, key)
  const refresh = refreshes.get(store)
  if (refresh && !(last && Date.now() - last.checkedAt < FRESH_MS) && !((refresh.retryAt.get(key) ?? 0) > Date.now())) {
    let run = refresh.running.get(key)
    if (!run) {
      const before = [...last?.left ?? [], ...last?.teams.map(team => team.id) ?? []]
      run = refresh.source(userId)
        .then(async found => {
          const left = [...new Set(before)].filter(id => !found.teams.some(team => team.id === id))
          await store.putSetting(key, { ...found, left, checkedAt: Date.now() })
          refresh.retryAt.delete(key)
        })
        .catch(() => { refresh.retryAt.set(key, Date.now() + RETRY_MS) })
        .finally(() => refresh.running.delete(key))
      refresh.running.set(key, run)
    }
    await run
    last = await saved(store, key)
  }
  return { found: last && Date.now() - last.checkedAt < USABLE_MS ? last : undefined, left: last?.left ?? [] }
}

export interface GroupIds { teamIds: ReadonlySet<string>; organizationIds: ReadonlySet<string> }

function idsOf(found: Membership | undefined, teamId: string | null): GroupIds {
  return {
    // The team of the current sign-in counts even when the gateway cannot be asked.
    teamIds: new Set([...(found?.teams.map(team => team.id) ?? []), ...(teamId ? [teamId] : [])]),
    // Being in one of an organization's teams is being in the organization.
    organizationIds: new Set([...(found?.organizationIds ?? []), ...(found?.teams.flatMap(team => team.organizationId ?? []) ?? [])]),
  }
}

/**
 * The teamId a caller passes can come from a session, which keeps the team it was
 * started in. Someone who moved teams must not get back in through an old chat, so
 * the directory's current team wins. The caller's counts only without a directory row.
 * The directory learns of a move only at the next sign-in, so a team LiteLLM has since
 * dropped the person from does not count. One it never listed does: an admin can assign
 * it here, or the identity provider can know it by another ID.
 */
async function currentGroups(store: Store, userId: string, teamId: string | null) {
  const person = await findDirectoryUser(store, userId)
  const { found, left } = await membership(store, userId, person?.id)
  const current = person ? person.teamId : teamId
  return { found, teamId: current && left.includes(current) ? null : current }
}

export async function groupIdsOf(store: Store, userId: string, teamId: string | null): Promise<GroupIds> {
  const current = await currentGroups(store, userId, teamId)
  return idsOf(current.found, current.teamId)
}

/** Whether a share reaches someone in these groups. An organization share names no teams. */
export function sharedWithGroups(share: { teamIds?: readonly string[]; organizationId?: string | null }, groups: GroupIds) {
  return share.organizationId ? groups.organizationIds.has(share.organizationId)
    : (share.teamIds ?? []).some(id => groups.teamIds.has(id))
}

/** Why a new share is refused. Groups that were already on it may stay after the person leaves them. */
export async function shareRefusal(store: Store, user: { id: string; teamId: string | null },
  next: { teamIds: readonly string[]; organizationId: string | null }, previous?: { teamIds?: readonly string[]; organizationId?: string | null }) {
  if (next.organizationId ? next.teamIds.length > 0 : !next.teamIds.length) return "Choose at least one team, or one organization."
  const groups = await groupIdsOf(store, user.id, user.teamId)
  const allowed = next.organizationId
    ? next.organizationId === previous?.organizationId || groups.organizationIds.has(next.organizationId)
    : next.teamIds.every(id => previous?.teamIds?.includes(id) || groups.teamIds.has(id))
  return allowed ? undefined : "You can only share with teams and organizations you belong to."
}

/** The same groups with the names people know them by. */
export async function sharingGroups(store: Store, userId: string, signInTeamId: string | null): Promise<SharingGroups> {
  // Reading the membership can learn names, so read those after it.
  const { found, teamId } = await currentGroups(store, userId, signInTeamId)
  const [aliases, stored] = await Promise.all([readTeamAliases(store), store.getSetting(ORGANIZATION_NAMES_KEY)])
  const names = Names.safeParse(stored?.value).data ?? {}
  const teamNames = new Map(found?.teams.map(team => [team.id, team.name]))
  const { teamIds, organizationIds } = idsOf(found, teamId)
  const sorted = <T extends { name: string }>(items: T[]) => items.sort((a, b) => a.name.localeCompare(b.name))
  return {
    teams: sorted([...teamIds].map(id => ({ id, name: aliases.get(id) ?? teamNames.get(id) ?? id }))),
    organizations: sorted([...organizationIds].map(id => ({ id, name: names[id] ?? "My organization" }))),
  }
}

const Me = z.object({ user_id: z.string().min(1), teams: z.array(z.string()).nullish() })
const TeamPage = z.object({
  teams: z.array(z.object({ team_id: z.string(), team_alias: z.string().nullish(), organization_id: z.string().nullish() })),
  total_pages: z.number().int().nullish(),
})
const Organization = z.object({ organization_id: z.string(), organization_alias: z.string().min(1) })
const Organizations = z.array(Organization.extend({ members: z.array(z.object({ user_id: z.string() })).nullish() }))

/** Reads a person's own teams and organizations from LiteLLM, with their own sign-in. */
export function gatewayGroupSource(config: AppConfig, store: Store, gateway: LiteLLMGateway): GroupSource | undefined {
  const login = gateway.login
  if (!login || (config.authMode !== "litellm" && !login.connectorRequest)) return
  return async userId => {
    const signal = AbortSignal.timeout(LOAD_TIMEOUT_MS)
    const { revision } = await login.account(userId)
    const read = async (path: string) => {
      const response = await (login.connectorRequest
        ? login.connectorRequest(userId, path, { signal }, revision) : login.request(userId, path, { signal }, revision))
      if (response.ok) return response.json()
      await response.body?.cancel()
      throw new Error("LiteLLM did not list this person's groups")
    }
    const me = Me.parse(await read("/v2/user/info"))
    // An organization admin's own listing also names teams they only administer.
    const mine = new Set(me.teams ?? [])
    const teams: Membership["teams"] = []
    for (let page = 1; mine.size && page <= MAX_TEAM_PAGES; page++) {
      const listed = TeamPage.parse(await read(`/v2/team/list?${new URLSearchParams({ user_id: me.user_id, page: String(page), page_size: "100" })}`))
      for (const team of listed.teams) if (mine.has(team.team_id)) {
        teams.push({ id: team.team_id, name: team.team_alias || null, organizationId: team.organization_id ?? null })
      }
      if (page >= (listed.total_pages ?? 1)) break
    }
    // An admin sees every organization here, so membership comes from its member list.
    const organizations = Organizations.parse(await read("/organization/list"))
    const organizationIds = organizations.filter(item => item.members?.some(member => member.user_id === me.user_id)).map(item => item.organization_id)
    await learnNames(store, gateway, organizations, teams.flatMap(team => team.organizationId ?? []), signal)
    return { teams, organizationIds }
  }
}

// LiteLLM hides an organization's name from people who are in it only through a
// team, so remember the names others could see and ask the service account last.
async function learnNames(store: Store, gateway: LiteLLMGateway, listed: z.infer<typeof Organization>[], needed: string[], signal: AbortSignal) {
  const known = Names.safeParse((await store.getSetting(ORGANIZATION_NAMES_KEY))?.value).data ?? {}
  const next = { ...known, ...Object.fromEntries(listed.map(item => [item.organization_id, item.organization_alias])) }
  for (const id of new Set(needed)) {
    if (next[id]) continue
    const response = await gateway.serviceModelRequest(`/organization/info?${new URLSearchParams({ organization_id: id })}`, { signal }).catch(() => undefined)
    const found = response?.ok ? Organization.safeParse(await response.json().catch(() => null)).data : undefined
    if (!response?.ok) await response?.body?.cancel()
    if (found) next[id] = found.organization_alias
  }
  if (JSON.stringify(next) !== JSON.stringify(known)) await store.putSetting(ORGANIZATION_NAMES_KEY, next)
}
