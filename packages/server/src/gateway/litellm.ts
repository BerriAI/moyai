import { createHash } from "node:crypto"
import { SpanKind } from "@opentelemetry/api"
import { AUTO_ROUTER_MODEL_PREFIX, looksLikeAutoRouterModel, ConnectorCatalogSchema, ConnectorReceiptSchema, type ConnectorSetup } from "@moyai/shared"
import type { AttributionHeaders, GatewayMcpServer, ModelPolicy, SkillRef } from "@moyai/shared"
import { AccountError } from "../auth/accounts.js"
import { SignInRequired, type DelegatedGatewayLogin } from "./login.js"
import { SkillsHub } from "./skills.js"
import { stripTrailingSlashes } from "./url.js"
import type { GatewaySettings } from "./settings.js"
import type { AppConfig } from "../config.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import { injectTraceHeaders, withSpan } from "../telemetry.js"

export interface ModelEntry {
  id: string
  provider: string
  ownedBy?: string
  /** True for LiteLLM auto routers, which pick the underlying model per request. */
  isAutoRouter?: boolean
}

interface ModelCapabilities extends ModelPolicy {
  chat: boolean | undefined
}

const chatModes = new Set(["chat", "responses"])
const chatEndpoints = new Set(["chat/completions", "responses", "messages"])
const nonChatModes = new Set([
  "completion", "text_completion", "embedding", "image_generation", "image_edit", "audio_transcription",
  "audio_speech", "moderation", "rerank", "realtime", "search", "video_generation",
])

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function modelCapabilities(body: unknown) {
  const rows = record(body).data
  const deployments = new Map<string, ModelCapabilities[]>()
  if (Array.isArray(rows)) for (const row of rows) {
    const { model_name: id, model_info } = record(row)
    const {
      mode, supported_endpoints: endpoints, blocked, supports_reasoning: reasoning,
      supports_adaptive_thinking: adaptive, max_output_tokens: max,
    } = record(model_info)
    if (typeof id !== "string" || !id || blocked === true) continue
    const chat = (typeof mode === "string" && chatModes.has(mode)) ||
      (Array.isArray(endpoints) && endpoints.some(endpoint => typeof endpoint === "string" &&
        chatEndpoints.has(endpoint.replace(/^\/?(?:v1\/)?/, "")))) ? true
      : typeof mode === "string" && nonChatModes.has(mode) ? false : undefined
    const entry: ModelCapabilities = {
      chat,
      reasoningEffort: reasoning === true ? "medium" : undefined,
      ...(adaptive === true && { adaptiveThinking: true }),
      maxOutputTokens: typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : undefined,
    }
    const existing = deployments.get(id)
    if (existing) existing.push(entry)
    else deployments.set(id, [entry])
  }
  const models = new Map<string, ModelCapabilities>()
  for (const [id, entries] of deployments) {
    const eligible = entries.filter(entry => entry.chat !== false)
    const limits = eligible.flatMap(entry => entry.maxOutputTokens ?? [])
    models.set(id, {
      chat: eligible.some(entry => entry.chat) ? true : eligible.length ? undefined : false,
      reasoningEffort: eligible.length && eligible.every(entry => entry.reasoningEffort) ? "medium" : undefined,
      ...(eligible.length > 0 && eligible.every(entry => entry.adaptiveThinking) && { adaptiveThinking: true }),
      maxOutputTokens: limits.length ? Math.min(...limits) : undefined,
    })
  }
  return models
}

function policyFor(model?: ModelCapabilities): ModelPolicy | undefined {
  if (!model || model.chat === false || (!model.maxOutputTokens && !model.reasoningEffort)) return
  const { chat: _, ...policy } = model
  return policy
}

export class LiteLLMGateway {
  readonly skills: SkillsHub
  private readonly metadata = new Map<string, { until: number; result: Promise<Map<string, ModelCapabilities>> }>()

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
    const { revision, user } = await withSpan("moyai.gateway.login_account",
      { "moyai.user_id": userId },
      () => login.account(userId, loginRevision))
    const access = { userId, revision, runId, traceparent, expires: Date.now() + RUN_CREDENTIAL_TTL_MS }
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
    const metadata = path === "/model/info"
    const signal = metadata ? undefined : AbortSignal.timeout(4000)
    const headers = new Headers(injectTraceHeaders())
    const beforeRequest = metadata ? () => AbortSignal.timeout(1000) : onUpstreamRequest && (() => {
      signal?.throwIfAborted()
      onUpstreamRequest()
    })
    if (this.login) {
      if (!userId) throw new SignInRequired()
      return this.login.request(userId, path, { headers, signal }, revision, beforeRequest)
    }
    const base = stripTrailingSlashes(this.baseUrl.trim())
    const url = path === "/v1/models" ? `${base}/models` : base.replace(/\/v1$/, "") + path
    if (this.config.litellmApiKey) headers.set("authorization", `Bearer ${this.config.litellmApiKey}`)
    const requestSignal = beforeRequest?.() ?? signal
    return fetch(url, { headers, signal: requestSignal, ...(metadata && { redirect: "error" }) })
  }

  private async modelMetadata(userId?: string, revision?: string) {
    if (this.login && (!userId || !revision)) return new Map<string, ModelCapabilities>()
    const connection = await this.settings?.current().catch(() => null)
    if (this.settings && !connection) return new Map<string, ModelCapabilities>()
    const credential = connection?.token ?? this.config.litellmApiKey
    const fingerprint = credential ? createHash("sha256").update(credential).digest("hex") : undefined
    const key = JSON.stringify([connection?.url, connection?.revision, fingerprint, userId, revision])
    const now = Date.now()
    const cached = this.metadata.get(key)
    if (cached && cached.until > now) return cached.result
    if (cached) this.metadata.delete(key)
    if (this.metadata.size >= 256) this.metadata.delete(this.metadata.keys().next().value!)
    const result = this.catalog(userId, "/model/info", revision).then(async response => {
      if (!response.ok) {
        await response.body?.cancel()
        return new Map<string, ModelCapabilities>()
      }
      return modelCapabilities(await response.json())
    }).catch(() => new Map<string, ModelCapabilities>())
    const entry = { until: now + 5 * 60_000, result }
    this.metadata.set(key, entry)
    void result.then(models => { if (!models.size) entry.until = now + 30_000 })
    return result
  }

  async modelPolicy(modelId: string, userId?: string, revision?: string): Promise<ModelPolicy | undefined> {
    return policyFor((await this.modelMetadata(userId, revision)).get(modelId))
  }

  async directModelMetadata(modelId: string) {
    if (this.login) return
    const models = await this.modelMetadata()
    const nonChat = [...models].filter(([, model]) => model.chat === false).map(([id]) => id)
    const policy = policyFor(models.get(modelId))
    if (nonChat.length || policy) return { nonChat, policy }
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
          const known = entries.length > 0 ? await this.autoRouterModelNames(userId, requestRevision) : null
          const models: ModelEntry[] = entries.map((m) => ({
            id: m.id,
            provider: m.owned_by ?? "litellm",
            ownedBy: m.owned_by,
            ...(known?.has(m.id) || looksLikeAutoRouterModel(m.id) ? { isAutoRouter: true } : {}),
          }))
          if (this.login) {
            const visible = models.filter(({ id }) => id && id !== "default" && !id.includes("*"))
            if (!visible.length) return []
            const grantRevision = requestRevision ?? (userId ? await this.login.account(userId).then(grant => grant.revision).catch(() => undefined) : undefined)
            const metadata = await this.modelMetadata(userId, grantRevision)
            return visible.filter(({ id }) => metadata.get(id)?.chat !== false)
          }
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
          if (!models.length) return this.fallbackModels()
          const metadata = await this.modelMetadata()
          return models.filter(({ id }) => metadata.get(id)?.chat !== false)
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

  private async connectorLogin(userId: string, revision?: string) {
    if (!this.login || (this.settings && (await this.settings.current())?.method === "service-account")) return
    const account = await this.login.account(userId, revision)
    if (!account.user.subject) return
    return { login: this.login, revision: account.revision }
  }

  async connectors(userId: string, revision?: string) {
    const access = await this.connectorLogin(userId, revision)
    if (access) {
      const response = await access.login.request(userId, "/v1/mcp/connectors", {
        signal: AbortSignal.timeout(6000),
      }, access.revision)
      if (response.status === 401) throw new SignInRequired()
      if (response.ok) return ConnectorCatalogSchema.parse(await response.json())
      if (![403, 404, 405].includes(response.status)) throw new Error("Could not check connector access.")
    }
    return { mcps: await this.listMcpServers(userId) }
  }

  async setupConnector(userId: string, input: ConnectorSetup) {
    const access = await this.connectorLogin(userId)
    if (!access) throw new AccountError("Sign in through LiteLLM to set up a connector.", 403)
    const response = await access.login.request(userId, "/v1/mcp/connectors", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(input), signal: AbortSignal.timeout(20000),
    }, access.revision)
    if (response.status === 401) throw new SignInRequired()
    if (response.status === 403) throw new AccountError("You don’t have permission for this action. Refresh and try again.", 403)
    if ([400, 409, 422].includes(response.status)) throw new AccountError("Could not add this connector. Check the settings and refresh to see existing connections.", 400)
    if (!response.ok) throw new Error("Setup could not be confirmed.")
    return ConnectorReceiptSchema.parse(await response.json())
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
