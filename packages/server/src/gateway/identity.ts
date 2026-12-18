import type { AppConfig } from "../config.js"

export const MOYAI_TAG = "moyai"
export const MOYAI_SESSION_TAG_PREFIX = "moyai-session:"

export function gatewayIdentityHeaders(config: AppConfig, harnessId?: string, sessionId?: string): Record<string, string> {
  if (!config.gatewayRequestTagsEnabled) return {}
  const tags = new Set([
    MOYAI_TAG,
    ...(harnessId ? [`moyai-harness:${harnessId}`] : []),
    ...(sessionId ? [`${MOYAI_SESSION_TAG_PREFIX}${sessionId}`] : []),
    ...config.gatewayExtraRequestTags,
  ])
  return { "x-litellm-tags": [...tags].join(","), "user-agent": "Moyai" }
}

export function isDirectProvider(base: string) {
  const url = URL.parse(base.trim())
  return url?.hostname === "api.openai.com" || url?.hostname === "api.anthropic.com"
}
