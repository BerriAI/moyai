import type { AttributionHeaders } from "@moyai/shared"
import type { AppConfig } from "../config.js"

export interface ModelEntry {
  id: string
  provider: string
  ownedBy?: string
}

export class LiteLLMGateway {
  constructor(private readonly config: AppConfig) {}

  get baseUrl(): string {
    return this.config.litellmApiBase
  }

  get apiKey(): string {
    return this.config.litellmApiKey
  }

  buildAttributionHeaders(params: {
    userId: string
    teamId?: string | null
    sessionId: string
    runId: string
    harnessId: string
    traceparent?: string
  }): AttributionHeaders {
    return {
      "x-moyai-user-id": params.userId,
      ...(params.teamId ? { "x-moyai-team-id": params.teamId } : {}),
      "x-moyai-session-id": params.sessionId,
      "x-moyai-run-id": params.runId,
      "x-moyai-harness-id": params.harnessId,
      ...(params.traceparent ? { traceparent: params.traceparent } : {}),
    }
  }

  async listModels(): Promise<ModelEntry[]> {
    let base = this.config.litellmApiBase.trim()
    while (base.endsWith("/")) base = base.slice(0, -1)
    const url = `${base}/models`
    try {
      const res = await fetch(url, {
        headers: this.config.litellmApiKey
          ? { authorization: `Bearer ${this.config.litellmApiKey}` }
          : {},
        signal: AbortSignal.timeout(4000),
      })
      if (!res.ok) return this.fallbackModels()
      const data = (await res.json()) as { data?: Array<{ id: string; owned_by?: string }> }
      const models = (data.data ?? []).map((m) => ({
        id: m.id,
        provider: m.owned_by ?? "litellm",
        ownedBy: m.owned_by,
      }))
      return models.length > 0 ? models : this.fallbackModels()
    } catch {
      return this.fallbackModels()
    }
  }

  private fallbackModels(): ModelEntry[] {
    const defaults: ModelEntry[] = [
      { id: "claude-fable", provider: "anthropic" },
      { id: "claude-opus-4-6", provider: "anthropic" },
      { id: "gpt-6.2-sol", provider: "openai" },
      { id: "gpt-6.3-astra", provider: "openai" },
    ]
    if (!defaults.some((m) => m.id === this.config.defaultModel)) {
      defaults.unshift({ id: this.config.defaultModel, provider: "litellm" })
    }
    return defaults
  }
}
