import type { AppConfig } from "../config.js"

export function gatewayIdentityHeaders(config: AppConfig, harnessId?: string): Record<string, string> {
  if (!config.gatewayRequestTagsEnabled) return {}
  const tags = new Set(["commit", ...(harnessId ? [`commit-harness:${harnessId}`] : []), ...config.gatewayExtraRequestTags])
  return { "x-litellm-tags": [...tags].join(","), "user-agent": "Commit" }
}

export function isDirectProvider(base: string) {
  const url = URL.parse(base.trim())
  return url?.hostname === "api.openai.com" || url?.hostname === "api.anthropic.com"
}
