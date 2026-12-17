import { z } from "zod"
import type { Store } from "./db/store.js"

/**
 * Admin-set display names for gateway teams, keyed by the raw team id. The id stays the
 * identifier everywhere; the alias only changes how a team is shown to people.
 */
export const TEAM_ALIASES_KEY = "team_aliases"

export const MAX_TEAM_ALIAS_LENGTH = 120
export const TeamAlias = z.string().trim()
  .min(1, "Use a non-empty alias, or clear it to show the team ID.")
  .max(MAX_TEAM_ALIAS_LENGTH, `Use at most ${MAX_TEAM_ALIAS_LENGTH} characters.`)
export const TeamAliasInput = z.object({ teamId: z.string().min(1), alias: TeamAlias.nullable() }).strict()

const StoredAliases = z.array(z.tuple([z.string(), TeamAlias]))

type SettingsReader = Pick<Store, "getSetting">

export async function readTeamAliases(store: SettingsReader): Promise<Map<string, string>> {
  const aliases = (await store.getSetting(TEAM_ALIASES_KEY))?.value.aliases
  if (!aliases || typeof aliases !== "object" || Array.isArray(aliases)) return new Map()
  return new Map(StoredAliases.safeParse(Object.entries(aliases)).data)
}

export async function teamAlias(store: SettingsReader, teamId: string | null | undefined): Promise<string | null> {
  if (!teamId) return null
  return (await readTeamAliases(store)).get(teamId) ?? null
}

export async function writeTeamAlias(store: Store, teamId: string, alias: string | null): Promise<void> {
  await store.withDirectoryLock(async tx => {
    const aliases = await readTeamAliases(tx)
    if (alias === null) aliases.delete(teamId)
    else aliases.set(teamId, alias)
    await tx.putSetting(TEAM_ALIASES_KEY, aliases.size ? { aliases: Object.fromEntries(aliases) } : null)
  })
}
