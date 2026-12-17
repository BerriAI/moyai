import { DEFAULT_HARNESSES, preferredHarness } from "@moyai/shared"
import { z } from "zod"
import type { AppConfig } from "./config.js"
import type { Store } from "./db/store.js"
import { firstEnabledHarnessId, readDisabledHarnesses } from "./harness-policy.js"

export const SESSION_DEFAULTS_KEY = "session_defaults"

const HarnessId = z.string().trim().refine(id => !id || DEFAULT_HARNESSES.some(harness => harness.id === id))
const ModelId = z.string().trim().max(512)

export const StoredModelPreference = z.object({
  modelId: ModelId.min(1),
  version: z.number().int().safe().nonnegative().default(0),
})

export const ModelPreferenceInput = StoredModelPreference.extend({
  accountId: z.string().min(1),
  // Bound clock skew so a bad client timestamp cannot permanently block later picks.
  version: z.number().int().safe().positive().refine(version => version <= Date.now() + 300_000),
}).strict()

export function modelPreferenceKey(directoryId: string) {
  return `session_model:${directoryId}`
}

type PreferenceStore = Pick<Store, "getUser" | "findUserByGrant" | "getSetting" | "putSettingIfNewer">

async function readModelPreference(store: PreferenceStore, id: string) {
  // Slack knows a person by a sign-in ID; /api/me keys the same pick by their directory row.
  const key = modelPreferenceKey(((await store.getUser(id)) ?? await store.findUserByGrant(id))?.id ?? id)
  return { key, saved: StoredModelPreference.safeParse((await store.getSetting(key))?.value).data }
}

/** The model this person last picked on any surface. */
export async function preferredModel(store: PreferenceStore, id: string) {
  return (await readModelPreference(store, id)).saved?.modelId
}

/** Makes a pick from outside the browser the person's default, ahead of every saved browser pick. */
export async function rememberModel(store: PreferenceStore, id: string, modelId: string) {
  const { key, saved } = await readModelPreference(store, id)
  await store.putSettingIfNewer(key, { modelId, version: Math.max(Date.now(), (saved?.version ?? 0) + 1) })
}

export const SessionDefaultsInput = z.object({
  harnessId: HarnessId.nullable().optional(),
  modelId: ModelId.nullable().optional(),
}).strict()

export async function readSessionDefaults(store: Store) {
  const value = (await store.getSetting(SESSION_DEFAULTS_KEY))?.value
  return {
    harnessId: HarnessId.safeParse(value?.harnessId).data || null,
    modelId: ModelId.safeParse(value?.modelId).data || null,
  }
}

export function deploymentSessionDefaults(config: Pick<AppConfig, "defaultModel">) {
  return { harnessId: preferredHarness(config.defaultModel), modelId: config.defaultModel }
}

export async function resolveSessionDefaults(
  store: Store, config: Pick<AppConfig, "defaultModel">, disabledHarnesses?: ReadonlySet<string>,
) {
  const [saved, disabled] = await Promise.all([readSessionDefaults(store), disabledHarnesses ?? readDisabledHarnesses(store)])
  const modelId = saved.modelId ?? config.defaultModel
  const harnessId = saved.harnessId ?? preferredHarness(modelId)
  return { harnessId: disabled.has(harnessId) ? firstEnabledHarnessId(disabled) : harnessId, modelId }
}
