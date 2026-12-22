import type { AppConfig } from "../config.js"

export type GatewayIdentityOptions = Pick<AppConfig, "gatewayRequestTagsEnabled" | "gatewayExtraRequestTags">

export function gatewayIdentityHeaders(config: GatewayIdentityOptions, harnessId?: string, sessionId?: string): Record<string, string> {
  if (!config.gatewayRequestTagsEnabled) return {}
  const tags = new Set([
    "moyai",
    ...(harnessId ? [`moyai-harness:${harnessId}`] : []),
    // Lets usage analytics read per-session spend from LiteLLM's daily tag rollups.
    ...(sessionId ? [`moyai-session:${sessionId}`] : []),
    ...config.gatewayExtraRequestTags,
  ])
  return { "x-litellm-tags": [...tags].join(","), "user-agent": "Moyai" }
}

export function isDirectProvider(base: string) {
  const url = URL.parse(base.trim())
  return url?.hostname === "api.openai.com" || url?.hostname === "api.anthropic.com"
}
