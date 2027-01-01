import { z } from "zod"
import { looksLikeAutoRouterModel, NATIVE_DEFAULT_MODEL, preferredHarness } from "./catalog.js"
import { ReasoningEffortSchema, type ReasoningEffort } from "./model-policy.js"
import { profileHarnessPattern, profileModelPattern, profileNamePattern, SessionProfileSchema, type SessionProfiles } from "./profiles.js"

// A default that names its model (a model, a preset or a harness and model pair) can carry the reasoning effort new sessions start at.
const effort = { reasoningEffort: ReasoningEffortSchema.optional() }
export const SessionPreferenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("harness"), id: z.string().regex(profileHarnessPattern) }).strict(),
  z.object({ kind: z.literal("model"), id: z.string().regex(profileModelPattern), ...effort }).strict(),
  z.object({ kind: z.literal("profile"), id: z.string().regex(profileNamePattern), ...effort }).strict(),
  SessionProfileSchema.extend({ kind: z.literal("pair"), ...effort }).strict(),
])

export type SessionPreference = z.infer<typeof SessionPreferenceSchema>

/** What a message does when its sender's turn is still running: join that turn, or wait behind it. */
export const FollowUpModeSchema = z.enum(["steer", "queue"])
export type FollowUpMode = z.infer<typeof FollowUpModeSchema>

export interface HarnessModel { id: string; isAutoRouter?: boolean; harnessIds?: string[] }

/** An omitted scope preserves hosted catalogs that offer every model to every harness. */
export function modelAvailableForHarness(model: HarnessModel, harnessId: string): boolean {
  return !model.harnessIds || model.harnessIds.includes(harnessId)
}

const chatModelName = /(?:^|[/.])(?:claude-(?:\d[\d.-]*-)?(?:haiku|sonnet|opus|fable)|gpt-(?:3\.5|4o?|[5-9]\d*)|o[1-9]|codex|gemini-\d+(?:\.\d+)?-(?:flash|pro)|antigravity-default)(?:$|[-.:])/i
export const nonChatVariant = /(?:^|[/_.-])(?:audio|realtime|live|transcribe|tts|image|imagen|embeddings?|moderation|search|robotics)(?:$|[/_.:-])/i
// A wildcard gateway catalog advertises every Bedrock route, but not all are invokable:
// a geo-prefixed inference profile (us., eu., ca., …) only works from its own AWS
// geography, and a bare foundation-model id fails for profile-only models. Rank routes
// by how likely the gateway can call them: direct-provider, then global. profiles, then
// bare Bedrock ids, with geo-prefixed profiles last. converse/ and invoke/ are Bedrock too.
const bedrockPrefix = "^bedrock/(?:(?:converse|invoke)/)?"
const bedrockRoute = new RegExp(bedrockPrefix, "i")
const globalRoute = new RegExp(`${bedrockPrefix}global\\.`, "i")
const regionBoundRoute = new RegExp(`${bedrockPrefix}(?:us|us-gov|eu|apac|jp|au|in|ca)\\.`, "i")
const portability = (id: string) =>
  regionBoundRoute.test(id) ? 3 : !bedrockRoute.test(id) ? 0 : globalRoute.test(id) ? 1 : 2

export function resolveSessionPreference(
  choice: SessionPreference | null | undefined,
  defaults: { harnessId: string; modelId: string },
  harnessAvailable: (id: string) => boolean,
  models: readonly HarnessModel[],
  profiles?: SessionProfiles,
): { harnessId: string; modelId: string; reasoningEffort?: ReasoningEffort } | undefined {
  const offered = (id: string, harnessId: string) => models.some(model => model.id === id && modelAvailableForHarness(model, harnessId))
  const withEffort = (resolved: { harnessId: string; modelId: string }, reasoningEffort?: ReasoningEffort) =>
    reasoningEffort ? { ...resolved, reasoningEffort } : resolved
  switch (choice?.kind) {
    case "profile": {
      const profile = profiles && Object.hasOwn(profiles, choice.id) ? profiles[choice.id] : undefined
      return profile && harnessAvailable(profile.harnessId) && offered(profile.modelId, profile.harnessId) ? withEffort(profile, choice.reasoningEffort) : undefined
    }
    case "pair":
      return harnessAvailable(choice.harnessId) && offered(choice.modelId, choice.harnessId)
        ? withEffort({ harnessId: choice.harnessId, modelId: choice.modelId }, choice.reasoningEffort) : undefined
    case "model":
      return offered(choice.id, defaults.harnessId) ? withEffort({ ...defaults, modelId: choice.id }, choice.reasoningEffort) : undefined
    case "harness": {
      if (!harnessAvailable(choice.id)) return undefined
      const available = models.filter(model => modelAvailableForHarness(model, choice.id))
      if (available.some(model => model.id === NATIVE_DEFAULT_MODEL)) return { harnessId: choice.id, modelId: NATIVE_DEFAULT_MODEL }
      const isRouter = (model: typeof models[number]) => model.isAutoRouter || looksLikeAutoRouterModel(model.id)
      const chat = available.filter(model => !isRouter(model) && chatModelName.test(model.id) && !nonChatVariant.test(model.id))
      const configured = (!models.length || offered(defaults.modelId, choice.id)) && !nonChatVariant.test(defaults.modelId)
        ? defaults.modelId : undefined
      // The configured default wins when it suits the harness: catalog order can lead with a route the gateway cannot call.
      const fits = (id: string) => preferredHarness(id) === choice.id
      const portable = (candidates: typeof chat) => candidates.length
        ? candidates.reduce((best, model) => portability(model.id) < portability(best.id) ? model : best)
        : undefined
      const model = (configured && fits(configured) ? { id: configured } : undefined)
        ?? portable(chat.filter(model => fits(model.id))) ?? available.find(isRouter)
      const modelId = model?.id ?? configured ?? portable(chat)?.id
      return modelId ? { harnessId: choice.id, modelId } : undefined
    }
  }
}

const NON_CHAT_MODEL = /(?:^|\/)(?:tts-|whisper|text-embedding|dall-e|gpt-image|gpt-audio|gpt-realtime|gpt-live|gpt-transcribe|omni-moderation|ft:|sora-|container$)/i
const SPECIALIZED_MODEL = /(?:^|[-/.])(healthcare|law)(?:$|[-/.])/i

function splitModelId(id: string): { provider: string; base: string } {
  const lower = id.toLowerCase()
  const slash = lower.indexOf("/")
  if (slash < 0) return { provider: "", base: lower }
  return { provider: lower.slice(0, slash), base: lower.slice(slash + 1) }
}

function providerPenalty(provider: string, base: string): number {
  if (!provider || provider === "anthropic" || provider === "openai") return 0
  if (base.startsWith("global.") || !/^[a-z0-9-]+\./.test(base)) return 10
  if (base.startsWith("us.")) return 11
  return 15
}

export function rankModel(id: string, isAutoRouter?: boolean): number {
  const lower = id.toLowerCase()
  const { provider, base } = splitModelId(lower)
  if (NON_CHAT_MODEL.test(lower) || NON_CHAT_MODEL.test(base)) return 99
  if (isAutoRouter || looksLikeAutoRouterModel(id)) return -30
  if (SPECIALIZED_MODEL.test(lower)) return 50
  if (lower === "anthropic/claude-fable-5") return -21
  if (/(?:^|\.)claude-fable-5(?:$|[-.:])/.test(base)) return -20 + providerPenalty(provider, base)
  let family = 20
  if (/fable/.test(base)) family = 0
  else if (/opus/.test(base)) family = 1
  else if (/^gpt-6\.2-sol$/.test(base)) family = 2
  else if (/sol/.test(base)) family = 3
  else if (/^gpt-6\.3-astra$/.test(base)) family = 4
  else if (/astra/.test(base)) family = 5
  else if (/sonnet/.test(base)) family = 6
  return family + providerPenalty(provider, base)
}

export function sortModels<T extends HarnessModel>(models: readonly T[]): T[] {
  return [...models].sort((a, b) => {
    const diff = rankModel(a.id, a.isAutoRouter) - rankModel(b.id, b.isAutoRouter)
    if (diff !== 0) return diff
    const aLatest = /-latest$/i.test(a.id) ? 1 : 0
    const bLatest = /-latest$/i.test(b.id) ? 1 : 0
    if (aLatest !== bLatest) return aLatest - bLatest
    return b.id.localeCompare(a.id)
  })
}

/**
 * The model a workspace default runs on one harness. A native default names no gateway model, so a gateway
 * harness takes one its own catalog offers. The automation editor and the server must agree on this choice.
 */
export function workspaceDefaultModel(
  defaultModelId: string, harnessId: string, models: readonly HarnessModel[],
): string | undefined {
  const offered = models.filter(model => modelAvailableForHarness(model, harnessId))
  if (offered.some(model => model.id === NATIVE_DEFAULT_MODEL)) return NATIVE_DEFAULT_MODEL
  if (defaultModelId !== NATIVE_DEFAULT_MODEL) return defaultModelId
  if (!offered.length) return undefined
  const sorted = sortModels(offered)
  return resolveSessionPreference({ kind: "harness", id: harnessId }, { harnessId, modelId: defaultModelId }, () => true, sorted)?.modelId
    ?? sorted[0]?.id
}
