import { DEFAULT_HARNESSES, FollowUpModeSchema, preferredHarness, SessionPreferenceSchema, type FollowUpMode, type SessionPreference } from "@moyai/shared"
import { z } from "zod"
import { findDirectoryUser } from "./auth/accounts.js"
import type { AppConfig } from "./config.js"
import type { Store } from "./db/store.js"
import { firstEnabledHarnessId, readDisabledHarnesses } from "./harness-policy.js"

export const SESSION_DEFAULTS_KEY = "session_defaults"

const HarnessId = z.string().trim().refine(id => !id || DEFAULT_HARNESSES.some(harness => harness.id === id))
const ModelId = z.string().trim().max(512)

async function personalKey(store: Store, id: string, setting: string) {
  return `${setting}:${(await findDirectoryUser(store, id))?.id ?? id}`
}
const sessionPreferenceKey = (store: Store, id: string) => personalKey(store, id, "session_preference")

export async function readSessionPreference(store: Store, id: string) {
  return SessionPreferenceSchema.safeParse((await store.getSetting(await sessionPreferenceKey(store, id)))?.value).data ?? null
}

export async function writeSessionPreference(store: Store, id: string, choice: SessionPreference | null) {
  await store.putSetting(await sessionPreferenceKey(store, id), choice)
}

/** Steering is the default, so only a choice to queue is stored. */
export async function readFollowUpMode(store: Store, id: string): Promise<FollowUpMode> {
  const saved = (await store.getSetting(await personalKey(store, id, "follow_up_mode")))?.value
  return FollowUpModeSchema.safeParse(saved?.mode).data ?? "steer"
}

export async function writeFollowUpMode(store: Store, id: string, mode: FollowUpMode) {
  await store.putSetting(await personalKey(store, id, "follow_up_mode"), mode === "steer" ? null : { mode })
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
