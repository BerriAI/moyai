import { SpanKind } from "@opentelemetry/api"
import { AUTO_ROUTER_MODEL_PREFIX, looksLikeAutoRouterModel } from "@moyai/shared"
import type { AttributionHeaders, GatewayMcpServer, SkillRef } from "@moyai/shared"
import { AccountError } from "../auth/accounts.js"
import { SignInRequired, type DelegatedGatewayLogin } from "./login.js"
import { SkillsHub } from "./skills.js"
import { stripTrailingSlashes } from "./url.js"
import type { GatewaySettings } from "./settings.js"
import type { AppConfig } from "../config.js"
import { injectTraceHeaders, withSpan } from "../telemetry.js"

export interface ModelEntry {
  id: string
  provider: string
  ownedBy?: string
  /** True for LiteLLM auto routers, which pick the underlying model per request. */
  isAutoRouter?: boolean
}

export class LiteLLMGateway {
  readonly skills: SkillsHub

  constructor(private readonly config: AppConfig, readonly login?: DelegatedGatewayLogin, private readonly settings?: GatewaySettings) {
    if (config.authMode === "litellm" && !login) throw new SignInRequired()
    this.skills = new SkillsHub(login)
  }

  get baseUrl(): string {
    return this.config.litellmApiBase
  }

  async endpoints() {
    if (!this.settings) return { gatewayBaseUrl: this.baseUrl, dashboardUrl: this.login?.mcpDashboardUrl }
    const connection = await this.settings.current()
    return connection ? { gatewayBaseUrl: connection.url + "/v1", dashboardUrl: connection.url + "/ui/mcp-servers" } : {}
  }

  async runnerAccess(userId: string, runId: string, traceparent: string, allowMcp = false, loginRevision?: string, skills?: SkillRef[]) {
    if (this.settings && !(await this.settings.current())) {
      throw Object.assign(new Error("An administrator has not configured the AI gateway."), { statusCode: 503 })
    }
    const login = this.login
    if (!login && skills) throw new SignInRequired()
    if (!login) return { gatewayBaseUrl: this.baseUrl, gatewayApiKey: this.config.litellmApiKey }
    const { revision, user } = await login.account(userId, loginRevision)
    const access = { userId, revision, runId, traceparent, expires: Date.now() + 3600000 }
    const relayBase = stripTrailingSlashes(this.config.internalUrl || login.publicUrl)
    return {
      gatewayBaseUrl: `${relayBase}/api/internal/gateway/v1`,
      gatewayApiKey: login.seal("run", access),
      // Password accounts have no delegated subject. Never spend a deployment key on images.
      gatewayImageToken: allowMcp && user.subject ? login.seal("run-images", { ...access, teamId: user.teamId }) : undefined,
      gatewayMcpToken: allowMcp ? login.seal("run-mcp", access) : undefined,
      skills: allowMcp ? { selected: skills ?? [], token: login.seal("run-skills", access) } : undefined,
      teamId: user.teamId,
    }
  }

  private async catalog(userId: string | undefined, path: string, revision?: string, onUpstreamRequest?: () => void) {
    const signal = AbortSignal.timeout(4000)
    const headers = new Headers(injectTraceHeaders())
    const beforeRequest = onUpstreamRequest && (() => {
      signal.throwIfAborted()
      onUpstreamRequest()
    })
    if (this.login) {
      if (!userId) throw new SignInRequired()
      return this.login.request(userId, path, { headers, signal }, revision, beforeRequest)
    }
    const base = stripTrailingSlashes(this.baseUrl.trim())
    const url = path === "/v1/models" ? `${base}/models` : base.replace(/\/v1$/, "") + path
    if (this.config.litellmApiKey) headers.set("authorization", `Bearer ${this.config.litellmApiKey}`)
    beforeRequest?.()
    return fetch(url, { headers, signal })
  }

  buildAttributionHeaders(params: {
    userId: string
    teamId?: string | null
    sessionId: string
    runId: string
    harnessId: string
    traceparent?: string
    tracestate?: string
  }): AttributionHeaders {
    return {
      "x-moyai-user-id": params.userId,
      ...(params.teamId ? { "x-moyai-team-id": params.teamId } : {}),
      "x-moyai-session-id": params.sessionId,
      "x-moyai-run-id": params.runId,
      "x-moyai-harness-id": params.harnessId,
      ...(params.traceparent ? { traceparent: params.traceparent } : {}),
      ...(params.tracestate ? { tracestate: params.tracestate } : {}),
    }
  }

  async listModels(userId?: string, revision?: string, scope?: "sender"): Promise<ModelEntry[]> {
    if (this.settings && !(await this.settings.current())) return []
    return withSpan(
      "moyai.gateway.list_models",
      { ...(userId ? { "moyai.user_id": userId } : {}) },
      async (span) => {
        let upstream = false
        let responseStatus: number | undefined
        try {
          let requestRevision = revision
          if (scope === "sender" && this.login) {
            if (!userId || !revision) throw new SignInRequired()
            requestRevision = (await this.login.account(userId, revision)).revision
          }
          const res = await this.catalog(userId, "/v1/models", requestRevision, () => { upstream = true })
          upstream = true
          responseStatus = res.status
          if (!res.ok) throw new Error("Unable to load models")
          const data = (await res.json()) as { data?: Array<{ id: string; owned_by?: string }> }
          const entries = data.data ?? []
          const known = entries.length > 0 ? await this.autoRouterModelNames(userId, revision) : null
          const models: ModelEntry[] = entries.map((m) => ({
            id: m.id,
            provider: m.owned_by ?? "litellm",
            ownedBy: m.owned_by,
            ...(known?.has(m.id) || looksLikeAutoRouterModel(m.id) ? { isAutoRouter: true } : {}),
          }))
          if (this.login) return models.filter(({ id }) => id && id !== "default" && !id.includes("*"))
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
        } catch (error) {
          if (error instanceof SignInRequired || (error instanceof AccountError && error.statusCode === 403)) throw error
          if (this.login) {
            const source = upstream ? "upstream" : "local"
            const name = error instanceof DOMException ? error.name : error instanceof Error ? error.constructor.name : ""
            const type = responseStatus !== undefined && responseStatus >= 400
              ? "HTTPError"
              : /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : "UnknownError"
            const candidate = responseStatus ?? (error instanceof Error && "statusCode" in error ? error.statusCode : undefined)
            const status = typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599
              ? candidate : undefined
            span.setAttributes({
              "error.type": type,
              "moyai.gateway.error_source": source,
              ...(status === undefined ? {} : { "moyai.gateway.error_status": status }),
            })
            console.warn("LiteLLM model discovery failed", { source, type, status })
            throw Object.assign(new Error("Could not load your LiteLLM models."), { statusCode: 502 })
          }
          return this.fallbackModels()
        }
      },
      { kind: SpanKind.CLIENT },
    )
  }

  /**
   * Names of model groups whose deployments are LiteLLM auto routers
   * (litellm_params.model under "auto_router/"). The public alias is free-form,
   * so /v1/models alone cannot identify them. Best effort: null when the
   * gateway does not expose /v1/model/info to this caller.
   */
  private async autoRouterModelNames(userId?: string, revision?: string): Promise<Set<string> | null> {
    try {
      const res = await this.catalog(userId, "/v1/model/info", revision)
      if (!res.ok) return null
      const data = (await res.json()) as { data?: Array<{ model_name?: string; litellm_params?: { model?: string } }> }
      if (!Array.isArray(data.data)) return null
      const names = new Set<string>()
      for (const entry of data.data) {
        if (typeof entry?.model_name !== "string" || !entry.model_name) continue
        if (entry.litellm_params?.model?.startsWith(AUTO_ROUTER_MODEL_PREFIX)) names.add(entry.model_name)
      }
      return names
    } catch {
      return null
    }
  }

  /**
   * Lists MCP servers registered on the LiteLLM / AI Gateway so agents can use
   * gateway-managed MCP tools without per-provider integration boilerplate.
   */
  async listMcpServers(userId?: string): Promise<GatewayMcpServer[]> {
    if (this.settings && !(await this.settings.current())) return []
    return withSpan(
      "moyai.gateway.list_mcp_servers",
      { ...(userId ? { "moyai.user_id": userId } : {}) },
      async () => {
        for (const path of ["/v1/mcp/server", "/mcp/server"]) {
          try {
            const res = await this.catalog(userId, path)
            if (this.login && res.status === 401) throw new SignInRequired()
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
          } catch (error) {
            if (error instanceof SignInRequired) throw error
            // Try the alternate endpoint without exposing gateway response details.
          }
        }
        throw new Error("AI gateway MCP registry unavailable")
      },
      { kind: SpanKind.CLIENT },
    )
  }

  private fallbackModels(): ModelEntry[] {
    const defaults: ModelEntry[] = [
      { id: "anthropic/claude-fable-5", provider: "anthropic" },
      { id: "claude-opus-4-6", provider: "anthropic" },
      { id: "gpt-6.2-sol", provider: "openai" },
      { id: "gpt-6.3-astra", provider: "openai" },
    ]
    if (!defaults.some((m) => m.id === this.config.defaultModel)) {
      defaults.splice(1, 0, { id: this.config.defaultModel, provider: "litellm" })
    }
    return defaults
  }
}
