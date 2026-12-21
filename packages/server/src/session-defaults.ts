import { DEFAULT_HARNESSES, preferredHarness } from "@moyai/shared"
import { z } from "zod"
import { findDirectoryUser } from "./auth/accounts.js"
import type { AppConfig } from "./config.js"
import type { Store } from "./db/store.js"
import { firstEnabledHarnessId, readDisabledHarnesses } from "./harness-policy.js"

export const SESSION_DEFAULTS_KEY = "session_defaults"

const HarnessId = z.string().trim().refine(id => !id || DEFAULT_HARNESSES.some(harness => harness.id === id))
const ModelId = z.string().trim().max(512)

export const ModelPreferenceInput = z.object({ accountId: z.string().min(1), modelId: ModelId.min(1) })

/** Where a person's last model pick is kept. Their web and Slack sign-in IDs resolve to one directory row. */
async function modelPreferenceKey(store: Store, id: string) {
  return `session_model:${(await findDirectoryUser(store, id))?.id ?? id}`
}

/** The model this person last picked on the web or in Slack. */
export async function preferredModel(store: Store, id: string) {
  return ModelId.min(1).safeParse((await store.getSetting(await modelPreferenceKey(store, id)))?.value.modelId).data
}

/** Makes a model this person picked their starting model for new sessions. */
export async function rememberModel(store: Store, id: string, modelId: string) {
  await store.putSetting(await modelPreferenceKey(store, id), { modelId })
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

/**
 * The harness and model a new session starts on. A person's own model pick replaces the
 * admin or deployment model, and the harness is inferred from whichever model wins unless
 * an admin pinned one; a pick that does not fit a pinned harness is set aside.
 */
export async function resolveSessionDefaults(
  store: Store, config: Pick<AppConfig, "defaultModel">, disabledHarnesses?: ReadonlySet<string>, pickedModelId?: string,
) {
  const [saved, disabled] = await Promise.all([readSessionDefaults(store), disabledHarnesses ?? readDisabledHarnesses(store)])
  const picked = pickedModelId && (!saved.harnessId || preferredHarness(pickedModelId) === saved.harnessId) ? pickedModelId : undefined
  const modelId = picked ?? saved.modelId ?? config.defaultModel
  const harnessId = saved.harnessId ?? preferredHarness(modelId)
  return { harnessId: disabled.has(harnessId) ? firstEnabledHarnessId(disabled) : harnessId, modelId }
}
