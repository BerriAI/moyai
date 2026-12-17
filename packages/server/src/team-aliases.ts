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
export const TeamAliasInput = z.object({ alias: TeamAlias.nullable() }).strict()

const StoredAliases = z.record(z.string(), z.string().trim().min(1).max(MAX_TEAM_ALIAS_LENGTH))

type SettingsReader = Pick<Store, "getSetting">

export async function readTeamAliases(store: SettingsReader): Promise<Record<string, string>> {
  const value = (await store.getSetting(TEAM_ALIASES_KEY))?.value
  return StoredAliases.safeParse(value?.aliases).data ?? {}
}

export async function teamAlias(store: SettingsReader, teamId: string | null | undefined): Promise<string | null> {
  if (!teamId) return null
  return (await readTeamAliases(store))[teamId] ?? null
}

/** Sets or, with null, clears one team's alias. Returns the aliases after the change. */
export async function writeTeamAlias(store: Store, teamId: string, alias: string | null): Promise<Record<string, string>> {
  return store.withDirectoryLock(async tx => {
    const aliases = await readTeamAliases(tx)
    if (alias === null) delete aliases[teamId]
    else aliases[teamId] = alias
    await tx.putSetting(TEAM_ALIASES_KEY, Object.keys(aliases).length ? { aliases } : null)
    return aliases
  })
}
