import { z } from "zod"
import { looksLikeAutoRouterModel, preferredHarness } from "./catalog.js"
import { profileHarnessPattern, profileModelPattern, profileNamePattern, type SessionProfiles } from "./profiles.js"

export const SessionPreferenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("harness"), id: z.string().regex(profileHarnessPattern) }).strict(),
  z.object({ kind: z.literal("model"), id: z.string().regex(profileModelPattern) }).strict(),
  z.object({ kind: z.literal("profile"), id: z.string().regex(profileNamePattern) }).strict(),
])

export type SessionPreference = z.infer<typeof SessionPreferenceSchema>

const chatModelName = /(?:^|[/.])(?:claude-(?:\d[\d.-]*-)?(?:haiku|sonnet|opus|fable)|gpt-(?:3\.5|4o?|[5-9]\d*)|o[1-9]|codex|gemini-\d+(?:\.\d+)?-(?:flash|pro)|antigravity-default)(?:$|[-.:])/i
const nonChatVariant = /(?:^|[/_.-])(?:audio|realtime|live|transcribe|tts|image|imagen|embeddings?|moderation|search|robotics)(?:$|[/_.:-])/i
// A geo-prefixed Bedrock inference profile (us., eu., ca., …) is only invokable from
// its own AWS geography, while a wildcard gateway catalog advertises all of them;
// elsewhere Bedrock rejects the id outright and the session fails on every turn.
const regionBoundRoute = /^bedrock\/(?:us|us-gov|eu|apac|jp|au|in|ca)\./i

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
      const chat = models.filter(model => !isRouter(model) && chatModelName.test(model.id) && !nonChatVariant.test(model.id))
      const configured = (!models.length || offered(defaults.modelId)) && !nonChatVariant.test(defaults.modelId)
        ? defaults.modelId : undefined
      // The configured default wins when it suits the harness: catalog order can lead with a route the gateway cannot call.
      const fits = (id: string) => preferredHarness(id) === choice.id
      const portable = (candidates: typeof chat) => candidates.find(model => !regionBoundRoute.test(model.id)) ?? candidates[0]
      const model = (configured && fits(configured) ? { id: configured } : undefined)
        ?? portable(chat.filter(model => fits(model.id))) ?? models.find(isRouter)
      const modelId = model?.id ?? configured ?? portable(chat)?.id
      return modelId ? { harnessId: choice.id, modelId } : undefined
    }
  }
}
