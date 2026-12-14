import type { AttributionHeaders, GatewayMcpServer } from "@moyai/shared"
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
      const models: ModelEntry[] = (data.data ?? []).map((m) => ({
        id: m.id,
        provider: m.owned_by ?? "litellm",
        ownedBy: m.owned_by,
      }))
      let isOpenAiDirect = false
      try {
        isOpenAiDirect = new URL(this.config.litellmApiBase).hostname === "api.openai.com"
      } catch {
        isOpenAiDirect = false
      }
      if (this.config.anthropicApiKey && isOpenAiDirect) {
        const extras: ModelEntry[] = [
          { id: "claude-opus-4-6", provider: "anthropic" },
          { id: "claude-sonnet-4-6", provider: "anthropic" },
        ]
        for (const extra of extras) {
          if (!models.some((m) => m.id === extra.id)) models.unshift(extra)
        }
      }
      return models.length > 0 ? models : this.fallbackModels()
    } catch {
      return this.fallbackModels()
    }
  }

  /**
   * Lists MCP servers registered on the LiteLLM / AI Gateway so agents can use
   * gateway-managed MCP tools without per-provider integration boilerplate.
   */
  async listMcpServers(): Promise<GatewayMcpServer[]> {
    let base = this.config.litellmApiBase.trim()
    while (base.endsWith("/")) base = base.slice(0, -1)
    const root = base.replace(/\/v1$/, "")
    const headers: Record<string, string> = this.config.litellmApiKey
      ? { authorization: `Bearer ${this.config.litellmApiKey}` }
      : {}

    for (const path of ["/v1/mcp/server", "/mcp/server"]) {
      try {
        const res = await fetch(`${root}${path}`, {
          headers,
          signal: AbortSignal.timeout(4000),
        })
        if (!res.ok) continue
        const raw = (await res.json()) as unknown
        const items = Array.isArray(raw)
          ? raw
          : Array.isArray((raw as { data?: unknown[] })?.data)
            ? (raw as { data: unknown[] }).data
            : null
        if (!items) continue
        const servers = items
          .map((item) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) return null
            const rec = item as Record<string, unknown>
            const id = String(rec.server_id ?? rec.id ?? rec.alias ?? rec.server_name ?? "")
            const name = String(rec.alias ?? rec.server_name ?? rec.name ?? id)
            if (!id) return null
            return {
              id,
              name,
              ...(rec.url ? { url: String(rec.url) } : {}),
              ...(rec.transport ? { transport: String(rec.transport) } : {}),
              ...(rec.description ? { description: String(rec.description) } : {}),
            } satisfies GatewayMcpServer
          })
          .filter((x): x is GatewayMcpServer => x !== null)
        if (items.length > 0 && servers.length === 0) continue
        return servers
      } catch {
        // Try the alternate endpoint without exposing gateway response details.
      }
    }
    throw new Error("AI gateway MCP registry unavailable")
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
