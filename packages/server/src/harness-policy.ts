import { DEFAULT_HARNESSES, type HarnessEntry } from "@moyai/shared"
import { z } from "zod"
import type { Store } from "./db/store.js"

export const DISABLED_HARNESSES_KEY = "disabled_harnesses"
export const TEAM_HARNESS_POLICIES_KEY = "team_harness_policies"

const knownHarnessIds = new Set(DEFAULT_HARNESSES.map(harness => harness.id))

const HarnessId = z.string().refine(id => knownHarnessIds.has(id), id => ({ message: `Unknown harness '${id}'` }))

export const DisabledHarnessesInput = z.object({
  disabledHarnessIds: z.array(HarnessId).max(DEFAULT_HARNESSES.length),
}).strict()

export const TeamHarnessPolicyInput = z.object({
  teamId: z.string().trim().min(1).max(255),
  disabledHarnessIds: z.array(HarnessId).max(DEFAULT_HARNESSES.length),
}).strict()

function sanitize(ids: unknown): Set<string> {
  const list = Array.isArray(ids) ? ids : []
  const disabled = new Set(list.filter((id): id is string => typeof id === "string" && knownHarnessIds.has(id)))
  return disabled.size >= knownHarnessIds.size ? new Set() : disabled
}

/**
 * The set of harness ids an admin disabled, merged with the given team's own
 * policy when a teamId is passed. Unknown ids are dropped, and a stored value
 * that would disable every harness — org-wide or for one team — is ignored
 * entirely so a bad write can never leave anyone without a usable harness.
 */
export async function readDisabledHarnesses(store: Pick<Store, "getSetting">, teamId?: string | null): Promise<Set<string>> {
  const org = sanitize((await store.getSetting(DISABLED_HARNESSES_KEY))?.value?.disabledHarnessIds)
  if (!teamId) return org
  const team = (await readTeamHarnessPolicies(store)).get(teamId)
  if (!team) return org
  const merged = new Set([...org, ...team])
  return merged.size >= knownHarnessIds.size ? org : merged
}

/** Per-team disabled harness ids, keyed by team id. Teams without a policy are absent. */
export async function readTeamHarnessPolicies(store: Pick<Store, "getSetting">): Promise<Map<string, Set<string>>> {
  const value = (await store.getSetting(TEAM_HARNESS_POLICIES_KEY))?.value
  const teams = value?.teams && typeof value.teams === "object" ? value.teams as Record<string, unknown> : {}
  const policies = new Map<string, Set<string>>()
  for (const [teamId, ids] of Object.entries(teams)) {
    const disabled = sanitize(ids)
    if (disabled.size) policies.set(teamId, disabled)
  }
  return policies
}

export async function writeTeamHarnessPolicy(
  store: Pick<Store, "getSetting" | "putSetting">, teamId: string, disabledHarnessIds: readonly string[],
): Promise<void> {
  const teams = Object.fromEntries([...await readTeamHarnessPolicies(store)].map(([id, ids]) => [id, [...ids]]))
  if (disabledHarnessIds.length) teams[teamId] = [...disabledHarnessIds]
  else delete teams[teamId]
  await store.putSetting(TEAM_HARNESS_POLICIES_KEY, Object.keys(teams).length ? { teams } : null)
}

export function enabledHarnesses(harnesses: HarnessEntry[], disabled: ReadonlySet<string>): HarnessEntry[] {
  return harnesses.filter(harness => !disabled.has(harness.id))
}

/** The fallback when a configured or requested default harness is disabled. */
export function firstEnabledHarnessId(disabled: ReadonlySet<string>): string {
  const enabled = DEFAULT_HARNESSES.find(harness => !disabled.has(harness.id))
  return (enabled ?? DEFAULT_HARNESSES[0]).id
}

export class HarnessDisabledError extends Error {
  readonly statusCode = 400

  constructor(harnessId: string, scope: "org" | "team" = "org") {
    const name = DEFAULT_HARNESSES.find(harness => harness.id === harnessId)?.name ?? harnessId
    super(scope === "team"
      ? `The ${name} agent is disabled for your team by an administrator.`
      : `The ${name} agent is disabled by an administrator.`)
  }
}

export async function assertHarnessEnabled(
  store: Pick<Store, "getSetting">, harnessId: string, teamId?: string | null,
): Promise<void> {
  if ((await readDisabledHarnesses(store)).has(harnessId)) throw new HarnessDisabledError(harnessId)
  if (teamId && (await readDisabledHarnesses(store, teamId)).has(harnessId)) {
    throw new HarnessDisabledError(harnessId, "team")
  }
}
