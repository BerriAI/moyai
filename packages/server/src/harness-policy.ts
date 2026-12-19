import { DEFAULT_HARNESSES, type HarnessEntry } from "@moyai/shared"
import { z } from "zod"
import type { Store } from "./db/store.js"

export const DISABLED_HARNESSES_KEY = "disabled_harnesses"

const knownHarnessIds = new Set(DEFAULT_HARNESSES.map(harness => harness.id))

const HarnessId = z.string().refine(id => knownHarnessIds.has(id), id => ({ message: `Unknown harness '${id}'` }))

export const DisabledHarnessesInput = z.object({
  disabledHarnessIds: z.array(HarnessId).max(DEFAULT_HARNESSES.length),
}).strict()

/**
 * The set of harness ids an admin disabled. Unknown ids are dropped, and a
 * stored value that would disable every harness is ignored entirely so a bad
 * write can never leave a deployment without any usable harness.
 */
export async function readDisabledHarnesses(store: Pick<Store, "getSetting">): Promise<Set<string>> {
  const value = (await store.getSetting(DISABLED_HARNESSES_KEY))?.value
  const ids = Array.isArray(value?.disabledHarnessIds) ? value.disabledHarnessIds : []
  const disabled = new Set(ids.filter((id): id is string => typeof id === "string" && knownHarnessIds.has(id)))
  return disabled.size >= knownHarnessIds.size ? new Set() : disabled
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

  constructor(harnessId: string) {
    const name = DEFAULT_HARNESSES.find(harness => harness.id === harnessId)?.name ?? harnessId
    super(`The ${name} harness is disabled by an administrator.`)
  }
}

export async function assertHarnessEnabled(store: Pick<Store, "getSetting">, harnessId: string): Promise<void> {
  if ((await readDisabledHarnesses(store)).has(harnessId)) throw new HarnessDisabledError(harnessId)
}
