import { DEFAULT_HARNESSES, preferredHarness, ReasoningEffortSchema, SessionPreferenceSchema, type ReasoningEffort, type SessionPreference } from "@moyai/shared"
import { z } from "zod"
import { findDirectoryUser } from "./auth/accounts.js"
import type { AppConfig } from "./config.js"
import type { Store } from "./db/store.js"
import { firstEnabledHarnessId, readDisabledHarnesses } from "./harness-policy.js"

export const SESSION_DEFAULTS_KEY = "session_defaults"

const HarnessId = z.string().trim().refine(id => !id || DEFAULT_HARNESSES.some(harness => harness.id === id))
const ModelId = z.string().trim().max(512)

const ModelPreference = z.object({ modelId: ModelId.min(1), reasoningEffort: ReasoningEffortSchema.nullish() })
export const ModelPreferenceInput = ModelPreference.extend({ accountId: z.string().min(1) })

/** Where a person's last model pick is kept. Their web and Slack sign-in IDs resolve to one directory row. */
async function modelPreferenceKey(store: Store, id: string) {
  return `session_model:${(await findDirectoryUser(store, id))?.id ?? id}`
}

async function sessionPreferenceKey(store: Store, id: string) {
  return `session_preference:${(await findDirectoryUser(store, id))?.id ?? id}`
}

export async function readSessionPreference(store: Store, id: string) {
  return SessionPreferenceSchema.safeParse((await store.getSetting(await sessionPreferenceKey(store, id)))?.value).data ?? null
}

export async function writeSessionPreference(store: Store, id: string, choice: SessionPreference | null) {
  await store.putSetting(await sessionPreferenceKey(store, id), choice)
}

/** The model this person last picked on the web or in Slack, with the reasoning effort they picked for it. */
export async function preferredModel(store: Store, id: string) {
  return ModelPreference.safeParse((await store.getSetting(await modelPreferenceKey(store, id)))?.value).data
}

/** Makes a model this person picked, and any effort picked for it, their start for new sessions. */
export async function rememberModel(store: Store, id: string, modelId: string, reasoningEffort?: ReasoningEffort | null) {
  await store.putSetting(await modelPreferenceKey(store, id), { modelId, reasoningEffort })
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
