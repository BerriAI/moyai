import { z } from "zod"
import { looksLikeAutoRouterModel, preferredHarness } from "./catalog.js"
import { profileHarnessPattern, profileModelPattern, profileNamePattern, type SessionProfiles } from "./profiles.js"

export const SessionPreferenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("harness"), id: z.string().regex(profileHarnessPattern) }).strict(),
  z.object({ kind: z.literal("model"), id: z.string().regex(profileModelPattern) }).strict(),
  z.object({ kind: z.literal("profile"), id: z.string().regex(profileNamePattern) }).strict(),
])

export type SessionPreference = z.infer<typeof SessionPreferenceSchema>

export function resolveSessionPreference(
  choice: SessionPreference | null | undefined,
  defaults: { harnessId: string; modelId: string },
  harnessAvailable: (id: string) => boolean,
  models: readonly { id: string; isAutoRouter?: boolean }[],
  profiles?: SessionProfiles,
) {
  const offered = (id: string) => models.some(model => model.id === id)
  switch (choice?.kind) {
    case "profile": {
      const profile = profiles && Object.hasOwn(profiles, choice.id) ? profiles[choice.id] : undefined
      return profile && harnessAvailable(profile.harnessId) && offered(profile.modelId) ? profile : undefined
    }
    case "model":
      return offered(choice.id) ? { ...defaults, modelId: choice.id } : undefined
    case "harness": {
      if (!harnessAvailable(choice.id)) return undefined
      const isRouter = (model: typeof models[number]) => model.isAutoRouter || looksLikeAutoRouterModel(model.id)
      const model = models.find(model => !isRouter(model) && preferredHarness(model.id) === choice.id) ?? models.find(isRouter)
      return { harnessId: choice.id, modelId: model?.id ?? (offered(defaults.modelId) ? defaults.modelId : models[0]?.id ?? defaults.modelId) }
    }
  }
}
