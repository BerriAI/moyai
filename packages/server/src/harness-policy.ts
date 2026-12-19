import { DEFAULT_HARNESSES, type HarnessEntry } from "@moyai/shared"
import { z } from "zod"
import type { Store } from "./db/store.js"

export const DISABLED_HARNESSES_KEY = "disabled_harnesses"
export const HARNESS_SETTINGS_KEY = "harness_settings"

// Caps the admin-provided settings document so a single setting row can never
// bloat every turn payload sent to runners.
export const MAX_HARNESS_SETTINGS_BYTES = 64 * 1024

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

const SettingsDocument = z.record(z.unknown())
  .refine(value => !Array.isArray(value), { message: "Harness settings must be a JSON object" })
  .refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_HARNESS_SETTINGS_BYTES,
    { message: `Harness settings must stay under ${MAX_HARNESS_SETTINGS_BYTES / 1024}KB` })

export const HarnessSettingsInput = z.object({ settings: SettingsDocument.nullable() }).strict()

function isSettingsDocument(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Admin-managed per-harness settings documents, keyed by harness id. Each
 * document is merged into the harness's native config file in the sandbox
 * workspace before the harness starts (for Claude Code, `.claude/settings.json`).
 * Unknown harness ids and malformed documents are dropped.
 */
export async function readHarnessSettings(store: Pick<Store, "getSetting">): Promise<Record<string, Record<string, unknown>>> {
  const value = (await store.getSetting(HARNESS_SETTINGS_KEY))?.value
  if (!isSettingsDocument(value)) return {}
  const documents: Record<string, Record<string, unknown>> = {}
  for (const [harnessId, entry] of Object.entries(value)) {
    if (!knownHarnessIds.has(harnessId) || !isSettingsDocument(entry)) continue
    const settings = (entry as { settings?: unknown }).settings
    if (isSettingsDocument(settings) && Object.keys(settings).length > 0) documents[harnessId] = settings
  }
  return documents
}

/** The settings document a turn on this harness should apply, if any. */
export async function harnessSettingsFor(store: Pick<Store, "getSetting">, harnessId: string): Promise<Record<string, unknown> | undefined> {
  return (await readHarnessSettings(store))[harnessId]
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
