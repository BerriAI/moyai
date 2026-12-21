import { z } from "zod"
import { looksLikeAutoRouterModel } from "./catalog.js"
import { profileHarnessPattern, profileModelPattern, profileNamePattern, type SessionProfiles } from "./profiles.js"

export const SessionPreferenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("harness"), id: z.string().regex(profileHarnessPattern) }).strict(),
  z.object({ kind: z.literal("model"), id: z.string().regex(profileModelPattern) }).strict(),
  z.object({ kind: z.literal("profile"), id: z.string().regex(profileNamePattern) }).strict(),
])

export type SessionPreference = z.infer<typeof SessionPreferenceSchema>

const chatFamilies: ReadonlyMap<string, RegExp> = new Map([
  ["claude-code", /(?:^|[/.])(?:claude(?:-[\d.]+)?-(?:haiku|sonnet|opus|fable)|(?:haiku|sonnet|opus|fable)-\d)(?:$|[-.:\d])/i],
  ["codex", /(?:^|[/.])(?:gpt-[34](?:o|\.\d+)?|gpt-[5-9](?:\.\d+)?|o[1-9]|codex)(?:$|[-.:])/i],
  ["antigravity", /(?:^|[/.])(?:gemini-\d+(?:\.\d+)?-(?:flash|pro)|antigravity-default)(?:$|[-.:])/i],
])
const nonChatVariant = /(?:^|[-_.])(?:audio|realtime|live|transcribe|tts|image|imagen|embedding|moderation|search|robotics)(?:$|[-_.:])/i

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
      const family = chatFamilies.get(choice.id)
      const model = models.find(model => !isRouter(model) && family?.test(model.id) && !nonChatVariant.test(model.id))
        ?? models.find(isRouter)
      const modelId = model?.id ?? (!models.length || offered(defaults.modelId) ? defaults.modelId : undefined)
      return modelId ? { harnessId: choice.id, modelId } : undefined
    }
  }
}
