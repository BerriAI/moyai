import { looksLikeAutoRouterModel, modelAvailableForHarness, NATIVE_DEFAULT_MODEL, nonChatVariant, preferredHarness } from "@moyai/shared"
import type { HarnessModel, SessionPreference, SessionProfiles } from "@moyai/shared"
import type { SessionDefaults } from "./v2-api"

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

export function modelForHarness<T extends HarnessModel>(
  models: readonly T[], harness: string,
): string | undefined {
  models = models.filter(model => modelAvailableForHarness(model, harness))
  if (models.some(model => model.id === NATIVE_DEFAULT_MODEL)) return NATIVE_DEFAULT_MODEL
  // An auto router serves either harness, so it backstops a catalog without a family match.
  const isAutoRouter = (model: T) => model.isAutoRouter || looksLikeAutoRouterModel(model.id)
  const directModel = (family: RegExp) => models.find(m => !isAutoRouter(m) && family.test(m.id))?.id
  const autoRouter = () => models.find(isAutoRouter)?.id
  if (harness === "claude-code") return directModel(/claude|fable|opus|sonnet/i) ?? autoRouter()
  if (harness === "codex") return directModel(/sol|astra|gpt-|codex/i) ?? autoRouter()
  return undefined
}

// Harnesses that preferredHarness ties to one model family. The rest run any model.
const FAMILY_HARNESSES = new Set(["claude-code", "codex", "antigravity"])

function isNonChat(id: string): boolean {
  // Fine-tuned models rank with the non-chat ones to sort last, but they can chat.
  const fineTuned = /(?:^|\/)ft:/i.test(id)
  return (rankModel(id) === 99 && !fineTuned) || (!looksLikeAutoRouterModel(id) && nonChatVariant.test(id))
}

/** Up to four models to offer first for a harness, from a catalog already in sortModels order. */
export function suggestedModels<T extends HarnessModel>(models: readonly T[], harness: string): T[] {
  models = models.filter(model => modelAvailableForHarness(model, harness))
  const native = models.find(model => model.id === NATIVE_DEFAULT_MODEL)
  if (native) return [native]
  const fits = models.filter(({ id, isAutoRouter }) => !isAutoRouter && !looksLikeAutoRouterModel(id)
    && !isNonChat(id) && rankModel(id) < 50 && (!FAMILY_HARNESSES.has(harness) || preferredHarness(id) === harness))
  const isLatest = (model: T) => /-latest$/i.test(model.id)
  return [...fits.filter(isLatest), ...fits.filter(model => !isLatest(model))].slice(0, 4)
}

/** The model to pair with a newly picked harness: the current one when offered and suitable, else the harness's own. */
export function modelAfterHarnessChange(
  models: readonly HarnessModel[], harness: string, current: string,
): string {
  const scoped = models.some(model => model.harnessIds)
  models = models.filter(model => modelAvailableForHarness(model, harness))
  const chat = models.filter(({ id, isAutoRouter }) => isAutoRouter || !isNonChat(id))
  const offered = chat.some(model => model.id === current)
  if (offered && (!FAMILY_HARNESSES.has(harness) || preferredHarness(current) === harness)) return current
  return modelForHarness(chat, harness) ?? suggestedModels(chat, harness)[0]?.id ?? (offered ? current : chat[0]?.id ?? (scoped ? "" : current))
}

/** A draft's choices, with a model the gateway offers: its own pick, else its chosen harness's model. */
export function resolveDraftChoice<T extends HarnessModel>(
  models: readonly T[], choice?: Partial<SessionDefaults>,
): Partial<SessionDefaults> {
  const offered = (id?: string) => models.find(model => model.id === id
    && (!choice?.harnessId || modelAvailableForHarness(model, choice.harnessId)))?.id
  const agentModel = choice?.harnessId ? modelForHarness(models, choice.harnessId) : undefined
  return { ...choice, modelId: offered(choice?.modelId) ?? agentModel }
}

export function selectDraftDefaults(
  models: readonly HarnessModel[], defaults: SessionDefaults, choice?: Partial<SessionDefaults>,
): SessionDefaults {
  const harnessId = choice?.harnessId ?? defaults.harnessId
  const available = models.filter(model => modelAvailableForHarness(model, harnessId))
  const modelId = choice?.modelId ?? (harnessId === defaults.harnessId ? defaults.modelId : undefined)
  const fallback = harnessId === "claude-code" || harnessId === "codex"
    ? modelForHarness(available, harnessId)
    : available[0]?.id
  return {
    harnessId,
    modelId: modelId && available.some(model => model.id === modelId) ? modelId : fallback ?? "",
  }
}

export function retainEnabledDraftChoice(
  harnesses: readonly HarnessModel[], choice?: Partial<SessionDefaults>,
): Partial<SessionDefaults> | undefined {
  return choice?.harnessId && !harnesses.some(harness => harness.id === choice.harnessId) ? undefined : choice
}

// The draft composer must hold the first prompt while the model catalog is
// still loading: submitting earlier would make draftSessionOptions reject it.
export function draftAwaitingModels(hasSession: boolean, modelsLoading: boolean): boolean {
  return !hasSession && modelsLoading
}

export function draftPreferenceCatalogStatus(
  preference: SessionPreference | null | undefined, choice: Partial<SessionDefaults> | undefined,
  defaults: SessionDefaults | undefined, catalogFailed: boolean, awaitingProfile = false,
) {
  if (!preference || choice) return
  if (!defaults) return catalogFailed ? "unavailable" : "loading"
  if (awaitingProfile) return "loading"
}

export type AppliedProfile = { accountId?: string; sessionId: string | null; name: string }

export function beginProfileApply(requests: Map<string, symbol>, accountId: string | undefined, sessionId: string | null) {
  const key = JSON.stringify([accountId, sessionId])
  const request = Symbol()
  requests.set(key, request)
  const isCurrent = () => requests.get(key) === request
  return {
    isCurrent,
    finish() { if (isCurrent()) requests.delete(key) },
  }
}

export function profileAfterDraftCreation(
  applied: AppliedProfile | undefined, accountId: string | undefined, profiles: SessionProfiles | undefined,
  session: SessionDefaults & { id: string },
): AppliedProfile | undefined {
  if (!applied || applied.accountId !== accountId || applied.sessionId !== null) return applied
  const profile = profiles?.[applied.name]
  return profile?.harnessId === session.harnessId && profile.modelId === session.modelId
    ? { ...applied, sessionId: session.id } : undefined
}

export function draftSessionOptions(
  models: readonly HarnessModel[], selectedModel: string, draftChoice: Partial<SessionDefaults> | undefined,
  defaults: SessionDefaults | undefined, signedIn: boolean, modelError: string,
  preferenceCatalogStatus?: ReturnType<typeof draftPreferenceCatalogStatus>,
) {
  if (preferenceCatalogStatus === "loading") throw new Error("Your session default is still loading.")
  if (preferenceCatalogStatus === "unavailable") {
    throw new Error("Couldn’t load your session default. Retry or choose a model.")
  }
  const modelId = draftChoice?.modelId ?? (defaults ? selectedModel : undefined)
  const harnessId = draftChoice?.harnessId ?? defaults?.harnessId
  if ((modelId || (signedIn && defaults)) && !models.some(model => model.id === modelId
    && (!harnessId || modelAvailableForHarness(model, harnessId)))) {
    throw new Error(modelError || (models.length ? "Select an available model." : "Waiting for your LiteLLM models."))
  }
  return {
    harnessId,
    modelId: modelId || undefined,
  }
}

export function selectDraftHarness(
  models: readonly HarnessModel[], harnessId: string, previous?: Partial<SessionDefaults>,
): Partial<SessionDefaults> {
  const previousModel = models.find(model => model.id === previous?.modelId)
  const retained = previousModel ? (modelAvailableForHarness(previousModel, harnessId) ? previousModel.id : undefined)
    : models.some(model => model.harnessIds) ? undefined : previous?.modelId
  const modelId = modelForHarness(models, harnessId) ?? retained
  return modelId ? { harnessId, modelId } : { harnessId }
}

/** Keep catalog IDs recognizable while naming the native agent's implicit model. */
export function modelLabel(id: string): string {
  return id === NATIVE_DEFAULT_MODEL ? "Agent’s configured model" : id
}

/** Shorten only well-known direct IDs so two IDs from one provider never share a name. */
export function modelDisplay(id: string): { name: string; provider: string } {
  if (id === NATIVE_DEFAULT_MODEL) return { name: modelLabel(id), provider: "" }
  const slash = id.indexOf("/")
  const provider = slash < 0 ? "" : id.slice(0, slash)
  const base = id.slice(slash + 1)
  const title = (word: string) => word[0].toUpperCase() + word.slice(1)
  const claude = /^claude-([a-z]+)-(latest|\d{1,2}(?:-\d{1,2})?)$/.exec(base)
  if (claude) return { provider, name: `${title(claude[1])} ${title(claude[2]).replace("-", ".")}` }
  const latest = /^gpt-([a-z]+)-latest$/.exec(base)
  if (latest) return { provider, name: `GPT ${title(latest[1])} Latest` }
  const gpt = /^gpt-(\d+(?:\.\d+)?)(?:-([a-z]+))?$/.exec(base)
  if (gpt) return { provider, name: `GPT ${gpt[1]}${gpt[2] ? ` ${title(gpt[2])}` : ""}` }
  return { provider, name: base }
}

/** Available models, with the harness’s model family first. */
export function modelsForHarness<T extends HarnessModel>(models: readonly T[], harnessId: string): T[] {
  models = models.filter(model => modelAvailableForHarness(model, harnessId))
  if (!FAMILY_HARNESSES.has(harnessId)) return [...models]
  const suits = (model: T) => preferredHarness(model.id) === harnessId
  return [...models.filter(suits), ...models.filter(model => !suits(model))]
}

/** The profile these choices match. When several are identical, the first matching preferred name wins. */
export function matchingProfile(
  profiles: SessionProfiles | undefined, choice: SessionDefaults, preferred: readonly (string | undefined)[] = [],
): string | undefined {
  const names = Object.keys(profiles ?? {}).sort((a, b) => a.localeCompare(b, "en"))
    .filter(name => profiles![name].harnessId === choice.harnessId && profiles![name].modelId === choice.modelId)
  return preferred.find(name => name !== undefined && names.includes(name)) ?? names[0]
}

/** An unused, valid profile name for these choices. */
export function suggestProfileName(profiles: SessionProfiles, choice: SessionDefaults): string {
  const base = `${choice.harnessId}-${modelDisplay(choice.modelId).name.replace(/ Latest$/, "")}`.toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 21).replace(/-+$/, "") || "profile"
  let name = base
  for (let next = 2; Object.hasOwn(profiles, name); next++) name = `${base}-${next}`
  return name
}
