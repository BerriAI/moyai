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

export function rankModel(id: string): number {
  const lower = id.toLowerCase()
  const { provider, base } = splitModelId(lower)
  if (NON_CHAT_MODEL.test(lower) || NON_CHAT_MODEL.test(base)) return 99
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

export function sortModels<T extends { id: string }>(models: readonly T[]): T[] {
  return [...models].sort((a, b) => {
    const diff = rankModel(a.id) - rankModel(b.id)
    if (diff !== 0) return diff
    const aLatest = /-latest$/i.test(a.id) ? 1 : 0
    const bLatest = /-latest$/i.test(b.id) ? 1 : 0
    if (aLatest !== bLatest) return aLatest - bLatest
    return b.id.localeCompare(a.id)
  })
}

export function modelForHarness<T extends { id: string }>(models: readonly T[], harness: string): string | undefined {
  if (harness === "claude-code") return models.find(m => /claude|fable|opus|sonnet/i.test(m.id))?.id
  if (harness === "codex") return models.find(m => /sol|astra|gpt-|codex/i.test(m.id))?.id
  return undefined
}
