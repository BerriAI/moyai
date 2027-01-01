import { z } from "zod"
import type { Store } from "../db/store.js"

const Team = z.object({ id: z.string(), name: z.string().nullable(), organizationId: z.string().nullable() })
export const Membership = z.object({ teams: z.array(Team), organizationIds: z.array(z.string()) })
export type Membership = z.infer<typeof Membership>
// `left` names teams LiteLLM once listed for the person and no longer does.
const SavedGroups = Membership.extend({ checkedAt: z.number(), left: z.array(z.string()).default([]) })
type SavedGroups = z.infer<typeof SavedGroups>

/** What LiteLLM last said about a person's teams and organizations, by their directory ID. */
export const groupsKey = (id: string) => "gateway-groups:" + id

export async function savedGroups(store: Store, id: string) {
  return SavedGroups.safeParse((await store.getSetting(groupsKey(id)))?.value).data
}

// Every change starts from the row as it is now, so a refresh, an admin's edit and another
// replica cannot undo each other. The lock covers one read and one write, never a gateway call.
// Admin edits take it inside the directory lock, so `change` must not take another lock.
function changeGroups(store: Store, id: string, change: (last?: SavedGroups) => SavedGroups | undefined) {
  return store.withSettingLock(groupsKey(id), async tx => {
    const next = change(await savedGroups(tx, id))
    if (next) await tx.putSetting(groupsKey(id), next)
  })
}

export const saveGroups = (store: Store, id: string, found: Membership) => changeGroups(store, id, last => {
  const before = new Set([...last?.left ?? [], ...last?.teams.map(team => team.id) ?? []])
  return { ...found, left: [...before].filter(teamId => !found.teams.some(team => team.id === teamId)), checkedAt: Date.now() }
})

/** Stops the answer from counting, but still remembers which teams the person left. */
export const expireGroups = (store: Store, id: string) => changeGroups(store, id, last => last && { ...last, checkedAt: 0 })

/** An admin's assignment outranks what LiteLLM said about that team. The person's other groups stay. */
export const assignTeam = (store: Store, id: string, teamId: string | null) => changeGroups(store, id, last => last && {
  ...last,
  left: last.left.filter(left => left !== teamId),
  // Forgotten here, or the next answer without it would count as leaving it.
  teams: last.teams.filter(team => team.id !== teamId),
  organizationIds: [...new Set([...last.organizationIds, ...last.teams.flatMap(team => team.id === teamId ? team.organizationId ?? [] : [])])],
})
