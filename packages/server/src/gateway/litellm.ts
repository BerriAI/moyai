import { createHash } from "node:crypto"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js"
import { SpanKind } from "@opentelemetry/api"
import { z } from "zod"
import { parseCatalogEntries, isMcpHeaderId, AUTO_ROUTER_MODEL_PREFIX, BotMcpToolName, MAX_MCP_TOOLS_PER_SERVER, looksLikeAutoRouterModel, REASONING_EFFORTS, NATIVE_DEFAULT_MODEL } from "@moyai/shared"
import type { AttributionHeaders, CatalogEntry, GatewayMcpServer, ModelPolicy, ReasoningEffort, SkillRef } from "@moyai/shared"
import { AccountError } from "../auth/accounts.js"
import { RenewalUnavailable, SignInRequired, type DelegatedGatewayLogin } from "./login.js"
import { checkImageModelEligibility } from "./images.js"
import { SkillsHub } from "./skills.js"
import { GatewayClient, gatewayIdentityHeaders, isDirectProvider, pickSpeechModels, stripTrailingSlashes, type SpeechModels } from "@moyai/core"
import type { GatewaySettings } from "./settings.js"
import type { AppConfig } from "../config.js"
import { RUN_CREDENTIAL_TTL_MS } from "../runtime/turn-limits.js"
import { injectTraceHeaders, withSpan } from "../telemetry.js"
import type { GatewayAppOptions } from "./app-options.js"

export interface ModelEntry {
  id: string
  harnessIds?: string[]
  name?: string
  provider: string
  ownedBy?: string
  /** True for LiteLLM auto routers, which pick the underlying model per request. */
  isAutoRouter?: boolean
}

interface ModelCapabilities extends ModelPolicy {
  chat: boolean | undefined
  /** Effort levels the model accepts, in ascending order. Absent when unknown or unsupported. */
  supportedEfforts?: ReasoningEffort[]
}

export const McpAuthStatusSchema = z.object({
  has_credential: z.boolean(),
  is_expired: z.boolean().default(false),
  expires_at: z.string().nullish(),
  connected_at: z.string().nullish(),
})
export type McpAuthStatus = z.infer<typeof McpAuthStatusSchema>

const McpAuthorizationUrlSchema = z.object({
  authorization_url: z.string().refine(value => {
    const protocol = URL.parse(value)?.protocol
    return protocol === "https:" || protocol === "http:"
  }),
  callback_url: z.string().optional(),
})

export const McpOAuthTokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().nullish(),
  expires_in: z.number().int().positive().nullish(),
  scope: z.string().nullish(),
  /** The gateway sets this when its own callback already stored the credential. */
  litellm_credential_stored: z.boolean().nullish(),
})
export type McpOAuthToken = z.infer<typeof McpOAuthTokenSchema>

const chatModes = new Set(["chat", "responses"])
const chatEndpoints = new Set(["chat/completions", "responses", "messages"])
const nonChatModes = new Set([
  "completion", "text_completion", "embedding", "image_generation", "image_edit", "audio_transcription",
  "audio_speech", "moderation", "rerank", "realtime", "search", "video_generation",
])

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/**
 * Effort levels a deployment accepts, from LiteLLM's declared
 * `reasoning_effort_levels` when present, else from its capability flags.
 * Adaptive-thinking models take effort through output_config.
 */
function deploymentEfforts(info: Record<string, unknown>, reasoning: unknown, adaptive: unknown): ReasoningEffort[] | undefined {
  const declared = info.reasoning_effort_levels
  if (Array.isArray(declared)) {
    const levels = REASONING_EFFORTS.filter(effort => declared.includes(effort))
    return levels.length ? levels : undefined
  }
  if (reasoning !== true && adaptive !== true) return undefined
  const levels = new Set<ReasoningEffort>(["low", "medium", "high"])
  if (info.supports_minimal_reasoning_effort === true) levels.add("minimal")
  if (info.supports_xhigh_reasoning_effort === true) levels.add("xhigh")
  if (info.supports_max_reasoning_effort === true || adaptive === true) levels.add("max")
  return REASONING_EFFORTS.filter(effort => levels.has(effort))
}

/** Levels every deployment of a model group accepts, so a pick cannot fail on one of them. */
function sharedEfforts(entries: ModelCapabilities[]): ReasoningEffort[] | undefined {
  if (!entries.length || !entries.every(entry => entry.supportedEfforts?.length)) return undefined
  const shared = entries.map(entry => new Set(entry.supportedEfforts))
    .reduce((left, right) => new Set([...left].filter(effort => right.has(effort))))
  const levels = REASONING_EFFORTS.filter(effort => shared.has(effort))
  return levels.length ? levels : undefined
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
      supportedEfforts: deploymentEfforts(record(model_info), reasoning, adaptive),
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
      reasoningEffort: eligible.length && eligible.every(entry => entry.reasoningEffort && entry.supportedEfforts?.includes("medium"))
        ? "medium" : undefined,
      ...(eligible.length > 0 && eligible.every(entry => entry.adaptiveThinking) && { adaptiveThinking: true }),
      maxOutputTokens: limits.length ? Math.min(...limits) : undefined,
      supportedEfforts: sharedEfforts(eligible),
    })
  }
  return models
}

/**
 * Logo URL from a gateway MCP server's `mcp_info` metadata. The gateway's logo
 * picker stores well-known logos as gateway-relative paths
 * ("/ui/assets/logos/slack.svg") and custom ones as absolute URLs, so relative
 * values resolve against the gateway root. Registry metadata is arbitrary:
 * anything that does not resolve to http(s) is dropped.
 */
function connectorLogoUrl(info: unknown, gatewayRoot?: string): string | undefined {
  if (!info || typeof info !== "object" || Array.isArray(info)) return
  const raw = (info as Record<string, unknown>).logo_url
  if (typeof raw !== "string" || !raw.trim()) return
  try {
    // A leading slash is gateway-relative, not host-relative: keep the gateway's
    // path prefix (e.g. https://host/litellm) instead of resolving to the host root.
    const url = raw.startsWith("/") && gatewayRoot
      ? new URL(gatewayRoot + raw)
      : new URL(raw, gatewayRoot ? gatewayRoot + "/" : undefined)
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined
  } catch {
    return undefined
  }
}

/** Servers whose tools exist only after the user signs in on the gateway's connect page. */
function requiresUserOAuth(rec: Record<string, unknown>): boolean {
  return rec.auth_type === "oauth2" && rec.oauth2_flow === "authorization_code"
}

function userConnectionState(rec: Record<string, unknown>, id: string, connected: ReadonlySet<string> | null): "connected" | "needed" | undefined {
  if (rec.is_byok === true) {
    return rec.has_user_credential === true ? "connected" : rec.has_user_credential === false ? "needed" : undefined
  }
  // Without the credential list we cannot tell, so claim nothing.
  if (requiresUserOAuth(rec)) return connected ? (connected.has(id) ? "connected" : "needed") : undefined
  return undefined
}

// Public LiteLLM constants ARTIFACTS_MCP_ID and LENS_MCP_ID. Unlike the
// display names, these selectors do not match ordinary aliases such as "Lens".
const nativeServerIds = ["a7f1c3d2-8e4b-4a9e-9c2f-3b5d7e1f4a8c", "5ff0a778-1048-57e6-94bc-2ae2e0f2979d"]

function policyFor(model?: ModelCapabilities, effort?: ReasoningEffort | null): ModelPolicy | undefined {
  if (!model || model.chat === false) return
  const { chat: _, supportedEfforts, ...policy } = model
  if (effort && supportedEfforts?.includes(effort)) {
    return { ...policy, reasoningEffort: effort, reasoningEffortPinned: true }
  }
  if (policy.maxOutputTokens || policy.reasoningEffort || policy.adaptiveThinking) return policy
}

export class LiteLLMGateway {
  botKnowledge?: import("./bot-knowledge.js").BotKnowledge
  readonly skills: SkillsHub
  private readonly metadata = new Map<string, { until: number; pending: boolean; result: Promise<Map<string, ModelCapabilities> | null> }>()
  private readonly imageEligibility = new Map<string, { until: number; eligible: boolean }>()
  private readonly credentialIds = new Map<string, number>()
  private nextCredentialId = 0
  private readonly modelCatalogs = new Map<string, { until: number; models: ModelEntry[] }>()
  private readonly modelCatalogLoads = new Map<string, Promise<ModelEntry[]>>()
  private modelCatalogGeneration = 0
  private readonly pendingMcpScopes = new Map<string, { startedAt: number; lookup: Promise<string | undefined> }>()
  private readonly speech = new Map<string, { until: number; models: Promise<SpeechModels> }>()

  constructor(
    private readonly config: AppConfig,
    readonly login?: DelegatedGatewayLogin,
    private readonly settings?: GatewaySettings,
    private readonly options?: GatewayAppOptions,
  ) {
    if (config.authMode === "litellm" && !login) throw new SignInRequired()
    this.skills = new SkillsHub(login)
  }

  get baseUrl(): string {
    return this.config.litellmApiBase
  }

  get enabled() { return !this.config.localWorkspace || this.config.localGatewayEnabled }

  /** Calls made with the deployment's own gateway key, where nobody signs in to the gateway. */
  private get client() {
    return new GatewayClient({ gateway: this.baseUrl, apiKey: this.config.litellmApiKey })
  }

  private identityHeaders(harnessId?: string, sessionId?: string): Record<string, string> {
    return !this.login && isDirectProvider(this.baseUrl) ? {} : gatewayIdentityHeaders(this.options?.snapshot() ?? this.config, harnessId, sessionId)
  }

  async endpoints() {
    if (!this.enabled) return {}
    if (this.settings) {
      const connection = await this.settings.current()
      return connection
        ? { gatewayBaseUrl: connection.url + "/v1", dashboardUrl: connection.url + "/ui/mcp-servers", connectUrl: connection.url + "/ui/connect" }
        : {}
    }
    // Key-based deployments often point at an in-cluster gateway address the
    // browser cannot open, so only a sign-in or saved connection yields links.
    return { gatewayBaseUrl: this.baseUrl, dashboardUrl: this.login?.mcpDashboardUrl, connectUrl: this.login?.mcpConnectUrl }
  }

  /** Browser-facing gateway root, used to resolve gateway-relative connector logos. */
  private async gatewayUiRoot(): Promise<string | undefined> {
    if (this.settings) return (await this.settings.current().catch(() => null))?.url ?? undefined
    if (this.login) return this.login.gatewayUiRoot
    return this.client.root
  }

  async adminMcpEnabled() {
    return (await this.options?.current({ fresh: true }))?.adminMcpEnabled === true
  }

  async runnerAccess(
    userId: string | null, runId: string, traceparent: string, interactive = false,
    loginRevision?: string, skills?: SkillRef[], mcp?: "task" | "owner-task" | "automation" | "inherited" | { connectorId: string },
    policyModelId?: string,
  ) {
    const connection = await this.settings?.current()
    if (this.settings && !connection) {
      throw Object.assign(new Error("An administrator has not configured the AI gateway."), { statusCode: 503 })
    }
    const login = this.login
    if (!login && skills) throw new SignInRequired()
    if (!login) return { gatewayBaseUrl: this.baseUrl, gatewayApiKey: this.config.litellmApiKey }
    const relayBase = stripTrailingSlashes(this.config.internalUrl || login.publicUrl)
    if (userId === null) {
      if (policyModelId) void this.modelMetadata(null, undefined, false).catch(() => {})
      return {
        gatewayBaseUrl: `${relayBase}/api/internal/gateway/v1`,
        gatewayApiKey: login.seal("run", { userId: "", revision: "", runId, traceparent, service: true, expires: Date.now() + RUN_CREDENTIAL_TTL_MS }),
      }
    }
    const { revision, user, runRevision } = await withSpan("moyai.gateway.login_account",
      { "moyai.user_id": userId },
      () => login.account(userId, loginRevision, "task"))
    if (user.subject && connection?.method === "personal-key") {
      // Automation and inherited child turns can still run with their service
      // credential, without the owner's MCP tools.
      if (mcp === "automation" || mcp === "inherited") throw new SignInRequired()
      throw new AccountError("Sign in with your password to use personal virtual keys.", 403)
    }
    const access = { userId, revision, runId, traceparent, expires: Date.now() + RUN_CREDENTIAL_TTL_MS }
    const perUser = this.config.authMode === "accounts" && (user.subject
      ? connection?.method === "token-exchange"
      : connection?.method === "personal-key" && !!await this.settings?.personal(userId, connection))
    if (policyModelId) void this.modelMetadata(userId, revision, false).catch(() => {})
    const runAccess = { ...access, runRevision }
    const delegatedTools = interactive && !!user.subject
    // Never delegate an installation's shared credential to Admin MCP.
    const [adminMcp, imageEligible] = await Promise.all([
      interactive && !mcp && (perUser || (!!user.subject && !this.settings)) && this.adminMcpEnabled(),
      delegatedTools && this.imageModelEligible(userId, revision, policyModelId ?? "", connection),
    ])
    let gatewayMcpToken: string | undefined
    if (mcp === "task" || mcp === "owner-task" || mcp === "automation" || mcp === "inherited") {
      gatewayMcpToken = login.seal("run-mcp", { ...runAccess, perUser, task: true, teamId: user.teamId })
    } else if (interactive) {
      gatewayMcpToken = login.seal("run-mcp", { ...runAccess, perUser, adminMcp })
    } else if (mcp?.connectorId && (perUser || (user.subject && connection?.method !== "service-account"))) {
      gatewayMcpToken = login.seal("run-mcp", { ...runAccess, perUser, connectorId: mcp.connectorId })
    }
    return {
      gatewayBaseUrl: `${relayBase}/api/internal/gateway/v1`,
      gatewayApiKey: login.seal("run", runAccess),
      gatewayRevision: revision,
      // Password accounts have no delegated subject. Never spend a deployment key on images.
      gatewayImageToken: imageEligible ? login.seal("run-images", { ...access, teamId: user.teamId }) : undefined,
      // A task the owner started from their managed-bot thread may call other models for subtasks.
      gatewayScriptToken: (delegatedTools || (mcp === "owner-task" && !!user.subject)) && connection?.method !== "service-account"
        ? login.seal("run-scripts", { ...runAccess, teamId: user.teamId }) : undefined,
      gatewayMcpToken, adminMcp,
      skills: interactive ? {
        selected: skills ?? [], token: login.seal("run-skills", access),
        management: perUser
          ? login.seal("run-management", { ...runAccess, teamId: user.teamId ?? null, personalKey: !user.subject }) : undefined,
      } : undefined,
      teamId: user.teamId,
    }
  }

  async serviceModelRequest(path: string, init: RequestInit) {
    const connection = await this.settings?.current()
    if (connection?.token) return this.settings!.request(connection, path, init)
    if (!this.config.litellmApiKey) throw new AccountError("No model service credential is configured for turns without a linked account.", 503)
    const base = stripTrailingSlashes(this.baseUrl).replace(/\/v1$/, "")
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${this.config.litellmApiKey}`)
    return fetch(base + path, { ...init, headers, redirect: "error" })
  }

  /**
   * Opens a WebRTC call with a realtime model and returns the SDP answer. The
   * person's own credential only mints a one-call secret, and that secret is
   * the only thing the call route accepts. Neither reaches the browser.
   */
  async realtimeCall(userId: string | undefined, offer: string, session: object, gone?: AbortSignal): Promise<string> {
    const unavailable = (status: number) => new AccountError(status === 401 || status === 403 || status === 404
      ? "The AI gateway refused the voice model. Check that it is deployed and that you can use it."
      : "Could not start a voice call through the AI gateway. Try again.", 502)
    const root = await this.speechRoot()
    const minted = await this.speechRequest(userId, root, "/v1/realtime/client_secrets",
      JSON.stringify({ session }), { "content-type": "application/json" })
    if (!minted.ok) {
      await minted.body?.cancel()
      throw unavailable(minted.status)
    }
    const secret = z.object({ value: z.string().min(1) }).safeParse(await minted.json().catch(() => null))
    if (!secret.success) throw unavailable(502)
    // Someone who has already hung up gets no call opened for them.
    gone?.throwIfAborted()
    const answer = await fetch(root + "/v1/realtime/calls", {
      method: "POST", redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(15000), ...(gone ? [gone] : [])]), body: offer,
      headers: { authorization: `Bearer ${secret.data.value}`, "content-type": "application/sdp" },
    })
    if (!answer.ok) {
      await answer.body?.cancel()
      throw unavailable(answer.status)
    }
    return answer.text()
  }

  /** Turns a short recording into text with a speech-to-text model. */
  async transcribe(userId: string | undefined, model: string, audio: Buffer, type: string): Promise<string> {
    const form = new FormData()
    form.set("model", model)
    form.set("file", new Blob([new Uint8Array(audio)], { type }), `speech.${/mp4|m4a|aac/.test(type) ? "mp4" : /ogg/.test(type) ? "ogg" : /wav/.test(type) ? "wav" : /mpeg|mp3/.test(type) ? "mp3" : "webm"}`)
    const response = await this.speechRequest(userId, await this.speechRoot(), "/v1/audio/transcriptions", form)
    const result = response.ok ? z.object({ text: z.string() }).safeParse(await response.json().catch(() => null)) : undefined
    if (!result?.success) {
      if (!response.ok) await response.body?.cancel()
      throw new AccountError([401, 403, 404].includes(response.status)
        ? "The AI gateway refused the speech-to-text model. Check that it is deployed and that you can use it."
        : "Could not turn the recording into text. Try again.", 502)
    }
    return result.data.text.trim()
  }

  /** The speech models this person's gateway offers. Empty when it has none, is off, or cannot be asked. */
  async speechModels(userId: string | undefined): Promise<SpeechModels> {
    if (!this.enabled) return {}
    const connection = await this.settings?.current().catch(() => null)
    if (this.settings && !connection) return {}
    // A changed gateway, sign-in or personal key must not answer with the old one's models.
    const account = this.login && userId ? await this.login.account(userId).catch(() => undefined) : undefined
    if (this.login && !account) return {}
    // A replaced gateway key keeps the connection's revision, so the key itself is part of what is remembered.
    const credential = connection?.token ?? this.config.litellmApiKey
    const fingerprint = credential ? createHash("sha256").update(credential).digest("hex") : undefined
    const key = JSON.stringify([userId, account?.revision, connection?.url ?? this.baseUrl, connection?.revision, fingerprint])
    const now = Date.now()
    for (const [id, entry] of this.speech) if (entry.until <= now) this.speech.delete(id)
    const saved = this.speech.get(key)
    if (saved) return saved.models
    // Every caller gets the same answer, including the ones that arrive while the gateway is being asked.
    const models: Promise<SpeechModels> = (async () => {
      const headers = new Headers(injectTraceHeaders(this.identityHeaders()))
      const init = { headers, signal: AbortSignal.timeout(8000) }
      let response: Response
      if (this.login) {
        if (!userId) return {}
        response = await this.login.request(userId, "/v1/models", init)
      } else {
        if (this.config.litellmApiKey) headers.set("authorization", `Bearer ${this.config.litellmApiKey}`)
        response = await fetch(await this.speechRoot() + "/v1/models", { ...init, redirect: "error" })
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error("The gateway did not list its models.")
      }
      const list = z.object({ data: z.array(z.object({ id: z.string() })) }).parse(await response.json())
      return pickSpeechModels(list.data.map(model => model.id))
    })().catch(() => {
      // A gateway that could not answer is asked again next time.
      if (this.speech.get(key)?.models === models) this.speech.delete(key)
      return {}
    })
    this.speech.set(key, { until: now + 10 * 60_000, models })
    return models
  }

  private async speechRoot() {
    if (!this.enabled) throw new AccountError("The AI gateway is turned off for this workspace.", 503)
    const connection = await this.settings?.current()
    if (this.settings && !connection) throw new AccountError("An administrator has not configured the AI gateway.", 503)
    return connection?.url ?? this.client.root
  }

  /** A speech call made as the person, or with the deployment key where nobody signs in to the gateway. */
  private speechRequest(userId: string | undefined, root: string, path: string, body: string | FormData, extra: Record<string, string> = {}) {
    const headers = new Headers({ ...injectTraceHeaders(this.identityHeaders()), ...extra })
    const init = { method: "POST", headers, body, signal: AbortSignal.timeout(30000) }
    if (this.login) {
      if (!userId) throw new SignInRequired()
      return this.login.request(userId, path, init)
    }
    if (this.config.litellmApiKey) headers.set("authorization", `Bearer ${this.config.litellmApiKey}`)
    return fetch(root + path, { ...init, redirect: "error" })
  }

  private async catalog(userId: string | undefined, path: string, revision?: string, onUpstreamRequest?: () => void, metadataTimeoutMs = 1000) {
    const metadata = path === "/model/info"
    const signal = metadata ? undefined : AbortSignal.timeout(4000)
    const headers = new Headers(injectTraceHeaders(this.identityHeaders()))
    const beforeRequest = metadata ? () => AbortSignal.timeout(metadataTimeoutMs) : onUpstreamRequest && (() => {
      signal?.throwIfAborted()
      onUpstreamRequest()
    })
    if (this.login) {
      if (!userId) throw new SignInRequired()
      return this.login.request(userId, path, { headers, signal }, revision, beforeRequest)
    }
    const requestSignal = beforeRequest?.() ?? signal
    const init: RequestInit = { headers, signal: requestSignal, ...(metadata && { redirect: "error" }) }
    return path === "/v1/models" ? this.client.models(init) : this.client.request(path, init)
  }

  private async imageModelEligible(
    userId: string, revision: string, chat: string, connection: Awaited<ReturnType<GatewaySettings["current"]>> | undefined,
  ): Promise<boolean> {
    if (!this.login) return true
    const key = this.modelCacheKey(connection, userId, revision, chat)
    const cached = this.imageEligibility.get(key)
    if (cached && cached.until > Date.now()) return cached.eligible
    this.imageEligibility.delete(key)
    const eligible = await checkImageModelEligibility(this.login, { userId, revision }, chat)
    if (eligible === undefined) return true
    if (!this.imageEligibility.has(key) && this.imageEligibility.size >= 256) {
      this.imageEligibility.delete(this.imageEligibility.keys().next().value!)
    }
    this.imageEligibility.set(key, { until: Date.now() + 5 * 60_000, eligible })
    return eligible
  }

  private modelCacheKey(
    connection: Awaited<ReturnType<GatewaySettings["current"]>> | undefined,
    userId: string | null | undefined, revision: string | undefined, chat?: string,
  ) {
    const credential = connection?.token ?? this.config.litellmApiKey
    let credentialId = credential ? this.credentialIds.get(credential) : undefined
    if (credential && credentialId === undefined) {
      if (this.credentialIds.size >= 64) this.credentialIds.delete(this.credentialIds.keys().next().value!)
      credentialId = ++this.nextCredentialId
      this.credentialIds.set(credential, credentialId)
    }
    return JSON.stringify([connection?.url, connection?.revision, credentialId, userId, revision, chat])
  }

  private async modelMetadata(userId?: string | null, revision?: string, waitForMetadata = true) {
    if (!this.enabled) return new Map<string, ModelCapabilities>()
    const service = userId === null
    if (this.login && !service && (!userId || !revision)) return new Map<string, ModelCapabilities>()
    const connection = await this.settings?.current().catch(() => null)
    if (this.settings && !connection) return new Map<string, ModelCapabilities>()
    const key = this.modelCacheKey(connection, userId, revision)
    const now = Date.now()
    const timeoutMs = waitForMetadata ? 1000 : 5_000
    const cached = this.metadata.get(key)
    if (cached && cached.until > now) {
      if (!cached.pending) return cached.result
      if (!waitForMetadata) return new Map<string, ModelCapabilities>()
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), timeoutMs)
      })
      return Promise.race([cached.result, timeout]).finally(() => clearTimeout(timer))
    }
    if (cached) this.metadata.delete(key)
    if (this.metadata.size >= 256) {
      for (const [previousKey, entry] of this.metadata) {
        if (entry.pending && entry.until > now) continue
        this.metadata.delete(previousKey)
        break
      }
    }
    if (!waitForMetadata && this.metadata.size >= 256) return new Map<string, ModelCapabilities>()
    const request = service
      ? this.serviceModelRequest("/model/info", { signal: AbortSignal.timeout(timeoutMs) })
      : this.catalog(userId, "/model/info", revision, undefined, timeoutMs)
    const result = request.then(async response => {
      if (!response.ok) {
        await response.body?.cancel()
        return null
      }
      return modelCapabilities(await response.json())
    }).catch(() => null)
    if (this.metadata.size >= 256) return result
    const entry = { until: now + 5 * 60_000, pending: true, result }
    this.metadata.set(key, entry)
    void result.then(models => {
      if (this.metadata.get(key) !== entry) return
      if (!models?.size) {
        this.metadata.delete(key)
        return
      }
      entry.pending = false
      entry.until = Date.now() + 5 * 60_000
    })
    return waitForMetadata ? result : new Map<string, ModelCapabilities>()
  }

  async modelPolicy(
    modelId: string, userId?: string | null, revision?: string, effort?: ReasoningEffort | null,
    { waitForMetadata = true } = {},
  ): Promise<ModelPolicy | undefined> {
    if (modelId === NATIVE_DEFAULT_MODEL) return
    return policyFor((await this.modelMetadata(userId, revision, waitForMetadata))?.get(modelId), effort)
  }

  /** An empty list means a known model has no levels. Undefined means no metadata. */
  async supportedEfforts(modelId: string, userId?: string | null, revision?: string): Promise<ReasoningEffort[] | undefined> {
    if (modelId === NATIVE_DEFAULT_MODEL) return []
    const account = this.login && userId ? await this.login.account(userId, revision) : undefined
    const model = (await this.modelMetadata(userId, account?.revision ?? revision))?.get(modelId)
    if (!model) return undefined
    return model.chat === false ? [] : model.supportedEfforts ?? []
  }

  async directModelMetadata(modelId: string, effort?: ReasoningEffort | null) {
    if (modelId === NATIVE_DEFAULT_MODEL) return
    if (this.login) return
    const models = await this.modelMetadata()
    if (!models) return
    const nonChat = [...models].filter(([, model]) => model.chat === false).map(([id]) => id)
    const policy = policyFor(models.get(modelId), effort)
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
      "x-litellm-session-id": params.sessionId,
      ...this.identityHeaders(params.harnessId, params.sessionId),
      ...(params.traceparent ? { traceparent: params.traceparent } : {}),
      ...(params.tracestate ? { tracestate: params.tracestate } : {}),
    }
  }

  /**
   * Drop cached model lists after the gateway's models change, so pickers show the change at once.
   * With a user id only that person's lists are dropped. Loads already running are not reused or cached.
   */
  forgetModelCatalogs(userId?: string) {
    this.modelCatalogGeneration++
    const owned = (key: string, index: number) => {
      if (!userId) return true
      try { return (JSON.parse(key) as unknown[])[index] === userId } catch { return false }
    }
    for (const key of [...this.modelCatalogs.keys()]) if (owned(key, 0)) this.modelCatalogs.delete(key)
    for (const key of [...this.modelCatalogLoads.keys()]) if (owned(key, 0)) this.modelCatalogLoads.delete(key)
    for (const key of [...this.metadata.keys()]) if (owned(key, 3)) this.metadata.delete(key)
  }

  private async cachedModelCatalog(key: string, load: (preventCaching: () => void) => Promise<ModelEntry[]>): Promise<ModelEntry[]> {
    const cached = this.modelCatalogs.get(key)
    if (cached && cached.until > Date.now()) return cached.models
    this.modelCatalogs.delete(key)
    const pending = this.modelCatalogLoads.get(key)
    if (pending) return pending
    let cacheable = true
    const generation = this.modelCatalogGeneration
    const result = load(() => { cacheable = false })
    this.modelCatalogLoads.set(key, result)
    try {
      const models = await result
      // A list read before a model change must not be cached after it.
      if (cacheable && generation === this.modelCatalogGeneration) {
        if (this.modelCatalogs.size >= 256) this.modelCatalogs.delete(this.modelCatalogs.keys().next().value!)
        this.modelCatalogs.set(key, { until: Date.now() + 30_000, models })
      }
      return models
    } finally {
      if (this.modelCatalogLoads.get(key) === result) this.modelCatalogLoads.delete(key)
    }
  }

  async listModels(
    userId?: string,
    revision?: string,
    scope?: "sender",
    { includeAutoRouterLabels = true, fallbackDefaultModel, fallback = true }: {
      includeAutoRouterLabels?: boolean
      fallbackDefaultModel?: string
      /** False when absence from the list must mean the gateway lacks the model, so a failed discovery throws. */
      fallback?: boolean
    } = {},
  ): Promise<ModelEntry[]> {
    if (!this.enabled) return []
    const connection = await this.settings?.current()
    if (this.settings && !connection) return []
    return withSpan(
      "moyai.gateway.list_models",
      { ...(userId ? { "moyai.user_id": userId } : {}) },
      async (span) => {
        let upstream = false
        let responseStatus: number | undefined
        try {
          if (this.login && (!userId || (scope === "sender" && !revision))) throw new SignInRequired()
          const account = this.login && userId ? await this.login.account(userId, revision) : undefined
          const requestRevision = account?.revision ?? revision
          if (account && connection?.method === "personal-key") {
            if (!requestRevision?.startsWith("password:")) throw new AccountError("Sign in with your password to use personal virtual keys.", 403)
            const personal = await this.settings?.personal(account.user.id, connection)
            if (!personal) throw new AccountError("Connect your virtual key in Settings → Personal credentials.", 403)
            if (!requestRevision.endsWith(":" + personal.revision)) throw new SignInRequired()
          }
          const key = JSON.stringify([account?.user.id ?? userId, account?.user.teamId, requestRevision,
            connection?.url ?? this.config.litellmApiUrl ?? this.baseUrl, connection?.revision, includeAutoRouterLabels, fallbackDefaultModel, fallback])
          const models = await this.cachedModelCatalog(key, async preventCaching => {
            const res = await this.catalog(userId, "/v1/models", requestRevision, () => { upstream = true })
            upstream = true
            responseStatus = res.status
            if (!res.ok) throw new Error("Unable to load models")
            const data = (await res.json()) as { data?: Array<{ id: string; owned_by?: string }> }
            const entries = data.data ?? []
            const known = includeAutoRouterLabels && entries.length > 0 ? await this.autoRouterModelNames(userId, requestRevision) : null
            if (includeAutoRouterLabels && entries.length > 0 && !known) preventCaching()
            const models: ModelEntry[] = entries.map((m) => ({
              id: m.id,
              provider: m.owned_by ?? "litellm",
              ownedBy: m.owned_by,
              ...(includeAutoRouterLabels && (known?.has(m.id) || looksLikeAutoRouterModel(m.id)) ? { isAutoRouter: true } : {}),
            }))
            if (this.login) {
              const visible = models.filter(({ id }) => id && id !== "default" && !id.includes("*"))
              if (!visible.length) return []
              const metadata = await this.modelMetadata(userId, requestRevision)
              if (!metadata) preventCaching()
              return visible.filter(({ id }) => metadata?.get(id)?.chat !== false)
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
            if (!models.length) return fallback ? this.fallbackModels(fallbackDefaultModel) : []
            const metadata = await this.modelMetadata()
            if (!metadata) preventCaching()
            return models.filter(({ id }) => metadata?.get(id)?.chat !== false)
          })
          return models.map(model => ({ ...model }))
        } catch (error) {
          if (error instanceof RenewalUnavailable || error instanceof SignInRequired || (error instanceof AccountError && error.statusCode === 403)) throw error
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
          if (!fallback) throw error
          return this.fallbackModels(fallbackDefaultModel)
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

  private async connectorCatalog(userId: string | undefined, path: string, revision?: string) {
    if (!revision) return this.catalog(userId, path)
    if (!userId || !this.login?.connectorRequest) throw new SignInRequired()
    return this.login.connectorRequest(userId, path, { signal: AbortSignal.timeout(4000) }, revision)
  }

  /**
   * Keep credential setup discoverable, but omit disconnected servers from executable tools.
   * `waitMs` limits how long this caller waits, counted from when the shared
   * lookup began. The lookup itself keeps running for callers that can wait.
   */
  async connectedMcpScope(userId: string, revision: string, requested?: string, waitMs?: number) {
    // Connector grants can change independently of the login revision.
    // Share only pending lookups; a later request must refresh visibility.
    const key = JSON.stringify([userId, revision, requested ?? null])
    let pending = this.pendingMcpScopes.get(key)
    if (!pending) {
      const started = { startedAt: Date.now(), lookup: this.loadConnectedMcpScope(userId, revision, requested) }
      const forget = () => {
        if (this.pendingMcpScopes.get(key) === started) this.pendingMcpScopes.delete(key)
      }
      started.lookup.then(forget, forget)
      this.pendingMcpScopes.set(key, started)
      pending = started
    }
    if (waitMs === undefined) return pending.lookup
    // Each gateway request in the lookup has its own limit, but the credential
    // work ahead of it does not. A caller with a deadline of its own stops
    // waiting here, and one that arrives after the limit does not wait at all.
    const remaining = pending.startedAt + waitMs - Date.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        pending.lookup,
        new Promise<never>((_resolve, reject) => {
          const expire = () => reject(new Error("AI gateway MCP registry timed out"))
          if (remaining > 0) timer = setTimeout(expire, remaining)
          else expire()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  private async loadConnectedMcpScope(userId: string, revision: string, requested?: string) {
    const [servers, missing] = await Promise.all([
      this.listMcpServers(userId, revision),
      this.missingUserFields(userId, revision),
    ])
    const ready = new Set(servers
      .filter(server => server.userConnection !== "needed" && !missing.has(server.id) && isMcpHeaderId(server.id))
      .map(server => server.id))
    if (requested) return requested.split(",").filter(id => ready.has(id)).join(",")
    // Preserve the gateway's aggregate endpoint (including built-ins) when
    // there is nothing to exclude. An empty header would select every server.
    if (ready.size === servers.length) return undefined
    // Native servers can be absent from the registry. Only add them for aggregate discovery.
    for (const id of nativeServerIds) {
      if (!missing.has(id) && !servers.some(server => server.name.toLowerCase() === id || server.id.toLowerCase() === id)) ready.add(id)
    }
    return [...ready].join(",")
  }

  private async missingUserFields(userId: string, revision: string) {
    const missing = new Set<string>()
    try {
      const response = await this.connectorCatalog(userId, "/v1/mcp/user-env-vars/status", revision)
      if (!response.ok) {
        await response.body?.cancel()
        return missing
      }
      const rows = z.array(z.object({ server_id: z.string(), missing_count: z.number() })).parse(await response.json())
      for (const row of rows) if (row.missing_count > 0) missing.add(row.server_id)
    } catch {
      // Older gateways do not report required user fields.
    }
    return missing
  }

  /**
   * Lists MCP servers registered on the LiteLLM / AI Gateway so agents can use
   * gateway-managed MCP tools without per-provider integration boilerplate.
   */
  async listMcpServers(userId?: string, revision?: string): Promise<GatewayMcpServer[]> {
    if (!this.enabled) return []
    if (this.settings && !(await this.settings.current())) return []
    return withSpan(
      "moyai.gateway.list_mcp_servers",
      { ...(userId ? { "moyai.user_id": userId } : {}) },
      async () => {
        for (const path of ["/v1/mcp/server", "/mcp/server"]) {
          try {
            const res = await this.connectorCatalog(userId, path, revision)
            if (this.login && res.status === 401) throw new SignInRequired()
            if (!res.ok) continue
            const raw = (await res.json()) as unknown
            const items = Array.isArray(raw)
              ? raw
              : Array.isArray((raw as { data?: unknown[] })?.data)
                ? (raw as { data: unknown[] }).data
                : null
            if (!items) continue
            const parsed = items
              .map((item) => {
                if (!item || typeof item !== "object" || Array.isArray(item)) return null
                const rec = item as Record<string, unknown>
                const id = String(rec.server_id ?? rec.id ?? rec.alias ?? rec.server_name ?? "")
                const name = String(rec.alias ?? rec.server_name ?? rec.name ?? id)
                if (!id) return null
                return { rec, id, name }
              })
              .filter((x): x is { rec: Record<string, unknown>; id: string; name: string } => x !== null)
            if (items.length > 0 && parsed.length === 0) continue
            const connected = parsed.some(({ rec }) => requiresUserOAuth(rec))
              ? await this.connectedServerIds(userId, revision)
              : null
            const gatewayRoot = await this.gatewayUiRoot()
            return parsed.map(({ rec, id, name }) => {
              const logoUrl = connectorLogoUrl(rec.mcp_info, gatewayRoot)
              const inactive = revision && rec.approval_status && rec.approval_status !== "active"
              const state = userConnectionState(rec, id, connected)
              const userConnection = inactive ? "needed" : state
              return {
                id,
                name,
                ...(rec.url ? { url: String(rec.url) } : {}),
                ...(rec.is_byok === true ? { byok: true } : {}),
                ...(rec.transport ? { transport: String(rec.transport) } : {}),
                ...(rec.description ? { description: String(rec.description) } : {}),
                ...(logoUrl ? { logoUrl } : {}),
                ...(this.login?.connectorRequest && requiresUserOAuth(rec) && !rec.is_byok ? { authType: "oauth2" } : {}),
                ...(userConnection ? { userConnection } : {}),
                ...(typeof rec.needs_oauth_client === "string" && rec.needs_oauth_client ? { needsOAuthClient: rec.needs_oauth_client } : {}),
              } satisfies GatewayMcpServer
            })
          } catch (error) {
            if (error instanceof SignInRequired || error instanceof AccountError) throw error
            // Try the alternate endpoint without exposing gateway response details.
          }
        }
        throw new Error("AI gateway MCP registry unavailable")
      },
      { kind: SpanKind.CLIENT },
    )
  }

  /**
   * The gateway's catalog of well-known remote connectors. Undefined when the
   * gateway predates the endpoint or won't share it with this user, so the
   * Connectors page can fall back to the installed-only view.
   */
  async listMcpCatalog(userId?: string, revision?: string): Promise<CatalogEntry[] | undefined> {
    if (!this.enabled) return []
    if (this.settings && !(await this.settings.current())) return undefined
    try {
      const res = await this.connectorCatalog(userId, "/v1/mcp/discover?deployment_mode=remote", revision)
      // A gateway that rejects discover (401/403/404) just has no catalog for this user; the
      // installed-server request is what reports a lapsed sign-in.
      if (!res.ok) {
        await res.body?.cancel()
        return undefined
      }
      return parseCatalogEntries(await res.json())
    } catch {
      // The catalog is optional: a rejected discover (including a sign-in or
      // account error mapped from 401/403) must not hide installed servers.
      return undefined
    }
  }

  // Ask the same MCP endpoint as the runner. The REST catalog uses native
  // names, which can differ from the gateway's prefixed or renamed tools.
  async listMcpTools(userId: string, serverId: string, boundRevision?: string) {
    const login = this.login
    if (!login) throw new SignInRequired()
    const { revision } = await login.account(userId, boundRevision)
    const send = boundRevision ? login.connectorRequest?.bind(login) : login.request.bind(login)
    if (!send) throw new SignInRequired()
    // Connector credentials can change without a login revision change.
    const client = new Client({ name: "moyai-tool-picker", version: "1" })
    const timeout = AbortSignal.timeout(15000)
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", login.publicUrl), {
      requestInit: { headers: { ...this.identityHeaders(), "x-mcp-servers": serverId } },
      fetch: (_url, init) => send(userId, "/mcp", {
        ...init, signal: init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout,
      }, revision),
    })
    try {
      await client.connect(transport, { signal: timeout })
      const tools = []
      const seen = new Set<string>()
      let cursor: string | undefined
      do {
        const page = await client.request({ method: "tools/list", params: { cursor } }, ListToolsResultSchema, { signal: timeout })
        if (tools.length + page.tools.length > MAX_MCP_TOOLS_PER_SERVER || (page.nextCursor && seen.has(page.nextCursor))) {
          throw new Error("Invalid gateway tool catalog.")
        }
        for (const { name, description } of page.tools) {
          if (BotMcpToolName.safeParse(name).success) tools.push({ name, description })
        }
        cursor = page.nextCursor
        if (cursor) seen.add(cursor)
      } while (cursor)
      return tools
    } catch (error) {
      if (error instanceof StreamableHTTPError && error.code === 401) throw new SignInRequired()
      throw error
    } finally {
      await transport.terminateSession().catch(() => {})
      await client.close()
    }
  }

  /** Never fall back to a shared credential for a personal connector. */
  private async connectorRequest(userId: string, path: string, init: RequestInit) {
    if (!this.login?.connectorRequest) {
      throw new SignInRequired()
    }
    return this.login.connectorRequest(userId, path, init)
  }

  /**
   * This account's stored OAuth credential for a gateway MCP server.
   * Null when the gateway does not expose per-user credential status.
   */
  async mcpAuthStatus(userId: string, serverId: string): Promise<McpAuthStatus | null> {
    const path = `/v1/mcp/server/${encodeURIComponent(serverId)}/oauth-user-credential/status`
    const response = await this.connectorRequest(userId, path, { signal: AbortSignal.timeout(6000) })
    if (response.status === 401) throw new SignInRequired()
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    const parsed = McpAuthStatusSchema.safeParse(await response.json().catch(() => null))
    return parsed.success ? parsed.data : null
  }

  /**
   * Where the browser goes to approve the connector. The gateway hands the provider's own page to a caller
   * holding this person's gateway credential, so the browser never needs a gateway session. Gateways without
   * that API, or without the shared store it keeps sign-in state in, still need the browser to collect a
   * state cookie from them, which takes a gateway sign-in first.
   */
  async mcpAuthorizeLocation(userId: string, serverId: string, params: {
    redirectUri: string
    state: string
    codeChallenge: string
  }): Promise<string> {
    const path = `/v1/mcp/server/oauth/${encodeURIComponent(serverId)}/authorize`
    const response = await this.connectorRequest(userId, path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uri: params.redirectUri,
        state: params.state,
        code_challenge: params.codeChallenge,
      }),
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 401) throw new SignInRequired()
    if (response.ok) {
      const parsed = McpAuthorizationUrlSchema.safeParse(await response.json().catch(() => null))
      if (!parsed.success) {
        throw Object.assign(new Error("The gateway returned an unusable connector sign-in link."), { statusCode: 502 })
      }
      // The gateway builds its callback from the address this server called it on. When that is not the
      // address the browser uses, the provider would send the browser somewhere it cannot reach.
      const callback = parsed.data.callback_url === undefined ? undefined : URL.parse(parsed.data.callback_url)?.origin
      const root = await this.gatewayUiRoot()
      if (parsed.data.callback_url === undefined || !root || callback === URL.parse(root)?.origin) {
        return parsed.data.authorization_url
      }
      return this.mcpAuthorizeThroughGatewaySignIn(userId, serverId, params)
    }
    await response.body?.cancel()
    if (![400, 404, 405, 503].includes(response.status)) {
      throw Object.assign(new Error("The gateway refused to start the connector sign-in."), { statusCode: 502 })
    }
    return this.mcpAuthorizeThroughGatewaySignIn(userId, serverId, params)
  }

  private async mcpAuthorizeThroughGatewaySignIn(userId: string, serverId: string, params: {
    redirectUri: string
    state: string
    codeChallenge: string
  }): Promise<string> {
    const query = new URLSearchParams({
      redirect_uri: params.redirectUri,
      state: params.state,
      code_challenge: params.codeChallenge,
      code_challenge_method: "S256",
      response_type: "code",
    })
    const root = await this.gatewayUiRoot()
    if (!root || !await this.mcpAuthStatus(userId, serverId)) throw new SignInRequired()
    // LiteLLM accepts only a path here, relative to its origin rather than its root path.
    const returnTo = `${new URL(root).pathname.replace(/\/$/, "")}/v1/mcp/server/oauth/${encodeURIComponent(serverId)}/authorize?${query}`
    return `${root}/sso/key/generate?${new URLSearchParams({ return_to: returnTo })}`
  }

  /** Exchanges the authorization code at the gateway's MCP token endpoint. */
  async mcpExchangeCode(userId: string, serverId: string, params: {
    code: string
    redirectUri: string
    codeVerifier: string
  }): Promise<McpOAuthToken> {
    const path = `/v1/mcp/server/oauth/${encodeURIComponent(serverId)}/token`
    const response = await this.connectorRequest(userId, path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: params.code,
        redirect_uri: params.redirectUri,
        code_verifier: params.codeVerifier,
      }).toString(),
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 401) throw new SignInRequired()
    if (!response.ok) {
      await response.body?.cancel()
      throw Object.assign(new Error("The gateway rejected the connector authorization code."), { statusCode: 502 })
    }
    const parsed = McpOAuthTokenSchema.safeParse(await response.json().catch(() => null))
    if (!parsed.success) {
      throw Object.assign(new Error("The gateway returned an unusable connector token response."), { statusCode: 502 })
    }
    return parsed.data
  }

  /** Stores this account's OAuth credential on the gateway. The token never persists in Moyai. */
  async mcpStoreCredential(userId: string, serverId: string, token: McpOAuthToken): Promise<void> {
    const path = `/v1/mcp/server/${encodeURIComponent(serverId)}/oauth-user-credential`
    const response = await this.connectorRequest(userId, path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        access_token: token.access_token,
        ...(token.refresh_token ? { refresh_token: token.refresh_token } : {}),
        ...(typeof token.expires_in === "number" ? { expires_in: token.expires_in } : {}),
        ...(token.scope ? { scopes: token.scope.split(" ").filter(Boolean) } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    })
    await response.body?.cancel()
    if (response.status === 401) throw new SignInRequired()
    if (!response.ok) {
      throw Object.assign(new Error("The gateway could not store the connector credential."), { statusCode: 502 })
    }
  }

  /**
   * Server ids this user has connected on the gateway (stored OAuth credentials).
   * Null means the answer is unknown — older gateways lack the endpoint — which
   * callers must treat as "make no claim", not "nothing is connected".
   */
  private async connectedServerIds(userId?: string, revision?: string): Promise<ReadonlySet<string> | null> {
    for (const path of ["/v1/mcp/user-credentials", "/mcp/user-credentials"]) {
      try {
        const res = await this.connectorCatalog(userId, path, revision)
        if (!res.ok) continue
        const raw = (await res.json()) as unknown
        if (!Array.isArray(raw)) continue
        const ids = new Set<string>()
        for (const item of raw) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue
          const rec = item as Record<string, unknown>
          // An expired access token still counts: the gateway renews it on use.
          if (typeof rec.server_id === "string" && rec.has_credential !== false) ids.add(rec.server_id)
        }
        return ids
      } catch {
        // Connection status is supplemental; never let it break the listing.
      }
    }
    return null
  }

  private fallbackModels(fallbackDefaultModel?: string): ModelEntry[] {
    const defaults: ModelEntry[] = [
      { id: "anthropic/claude-fable-5", provider: "anthropic" },
      { id: "claude-opus-4-6", provider: "anthropic" },
      { id: "gpt-6.2-sol", provider: "openai" },
      { id: "gpt-6.3-astra", provider: "openai" },
    ]
    const defaultModel = fallbackDefaultModel || this.config.defaultModel
    if (!defaults.some((m) => m.id === defaultModel)) {
      defaults.splice(1, 0, { id: defaultModel, provider: "litellm" })
    }
    return defaults
  }
}
