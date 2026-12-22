import { publishedArtifact } from "./artifacts.js"
import { manageGateway } from "../gateway/management.js"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { isActiveRelayRun, withModelRenewal } from "./model-renewal.js"
import { BotPolicy } from "../runtime/bot-policy.js"
import { botMcpServers, hasInlineMcp, mcpRequest, selectedToolList } from "./bot-mcp.js"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { context, isSpanContextValid, SpanKind, SpanStatusCode, trace, type Span } from "@opentelemetry/api"
import { z } from "zod"
import { applyModelPolicy, artifactToolName, GATEWAY_MCP_AUTH_EXPIRED, GATEWAY_MCP_CREDENTIAL_REJECTED, GATEWAY_MCP_ERROR_HEADER, GATEWAY_REQUEST_BYTES, ImageRequestSchema, SCRIPT_GATEWAY_PATHS, SkillName, SkillRefSchema, type GatewayMcpAuthFailure } from "@moyai/shared"
import { GatewayCredentialRejected, type AccountLogin } from "../auth/account-login.js"
import { findDirectoryUser } from "../auth/accounts.js"
import { scriptInput, scriptModels } from "../gateway/script-models.js"
import { generateImage, ImageError } from "../gateway/images.js"
import { readGatewayErrorText, sanitizeGatewayError } from "../gateway/errors.js"
import { isDirectProvider } from "../gateway/identity.js"
import { gatewayRoot } from "../gateway/url.js"
import { PostgresStore, type Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { RenewalUnavailable, SignInRequired, type DelegatedGatewayLogin, type LoginRef } from "../gateway/login.js"
import { extractTraceContext, getTracer, injectTraceHeaders, withSpan } from "../telemetry.js"
import { observeAnthropicSse, observeFirstChunk } from "./sse-timing.js"
import { automationMcpCreator } from "../credentials/gateway.js"
import { activeCredentialGrant } from "../credentials/grants.js"
import { recordGatewayUse } from "../telemetry/usage.js"

interface RunAccess extends LoginRef {
  connectorId?: string
  service?: boolean
  task?: boolean
  perUser?: boolean
  personalKey?: boolean
  runRevision?: string
  teamId?: string | null
  runId: string
  traceparent: string
  expires: number
}

// Harnesses re-run tools/list discovery on every MCP handshake. A short
// freshness window serves the already filtered envelope again without another
// gateway round-trip. Only stateless, cursor-free discovery results are
// stored — never tool executions, auth failures, or MCP session envelopes —
// and every request is fully authorized before the cache is consulted.
const MCP_TOOL_LIST_FRESH_MS = 60_000
const MCP_TOOL_LIST_CACHE_LIMIT = 256

// LiteLLM's /mcp rejects date-based protocol versions newer than the revision
// it implements with HTTP 400, which harnesses then retry. Clamp newer
// versions to the newest supported revision; older versions pass through.
const MCP_MAX_PROTOCOL_VERSION = "2025-11-25"
export function clampMcpProtocolVersion(version: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(version) && version > MCP_MAX_PROTOCOL_VERSION
    ? MCP_MAX_PROTOCOL_VERSION : version
}

const imagesPath = "/v1/images/generations"
const managementPath = "/v1/management"
const skillsPath = "/v1/skills"
const geminiPath = "/v1beta/models/:modelOperation"
const artifactUploadPath = "/public/artifact/upload"
const gatewayRelayPrefix = "/api/internal/gateway"
const MAX_MCP_FALLBACK_BYTES = 64 * 1024
const ARTIFACT_VISIBILITY_REFUSAL =
  /Team sharing needs an artifact published with a key that belongs to a team|Sharing with an organization needs an artifact published|Public links are disabled on this gateway|This gateway keeps its organizations separate|An admin (?:has turned sharing off|allows this page to be shared with)/i

interface ArtifactPublishFallback {
  requestedVisibility: string
  retryBody: string
}

function artifactPublishFallback(body: unknown): ArtifactPublishFallback | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return
  const rpc = body as Record<string, unknown>
  if (rpc.method !== "tools/call") return
  const params = rpc.params
  if (!params || typeof params !== "object" || Array.isArray(params)) return
  const { name, arguments: args } = params as Record<string, unknown>
  if (artifactToolName(name) !== "litellm_publish_artifact") return
  if (!args || typeof args !== "object" || Array.isArray(args)) return
  const argRecord = args as Record<string, unknown>
  if (typeof argRecord.artifact_id === "string" && argRecord.artifact_id.trim()) return
  const visibility = typeof argRecord.visibility === "string" ? argRecord.visibility.trim() : ""
  if (!visibility || visibility === "private") return
  return {
    requestedVisibility: visibility,
    retryBody: JSON.stringify({
      ...rpc,
      params: { ...params, arguments: { ...argRecord, visibility: "private" } },
    }),
  }
}

async function readBoundedBytes(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ complete: Buffer } | { stream: Readable }> {
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      reader.releaseLock()
      return { complete: Buffer.concat(chunks, total) }
    }
    if (!value) continue
    total += value.byteLength
    chunks.push(Buffer.from(value))
    if (total > maxBytes) {
      return {
        stream: Readable.from((async function* () {
          try {
            for (const chunk of chunks) yield chunk
            for (;;) {
              const next = await reader.read()
              if (next.done) break
              if (next.value) yield Buffer.from(next.value)
            }
          } finally {
            reader.releaseLock()
          }
        })()),
      }
    }
  }
}

interface ParsedMcpPayload {
  payload: Record<string, unknown>
  encode: (updated: Record<string, unknown>) => Buffer
}

function parseMcpResponsePayload(raw: Buffer, isEventStream: boolean): ParsedMcpPayload | undefined {
  const text = raw.toString("utf8")
  if (!isEventStream) {
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
      return { payload: parsed as Record<string, unknown>, encode: (updated) => Buffer.from(JSON.stringify(updated)) }
    } catch {
      return
    }
  }
  const lines = text.split(/(\r\n|\r|\n)/)
  let dataLines = new Map<number, string>()
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const line = i === 0 ? lines[i]!.replace(/^\uFEFF/, "") : lines[i]!
    if (line === "data" || line.startsWith("data:")) {
      dataLines.set(i, line.slice(5).replace(/^ /, ""))
    }
    if (line !== "" || dataLines.size === 0) continue
    const eventData = dataLines
    dataLines = new Map()
    try {
      const parsed = JSON.parse([...eventData.values()].join("\n"))
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("result" in parsed)) continue
      return {
        payload: parsed as Record<string, unknown>,
        encode: (updated) => {
          const first = eventData.keys().next().value
          return Buffer.from(lines.map((part, index) => {
            if (index === first) return `${index === 0 && part.startsWith("\uFEFF") ? "\uFEFF" : ""}data: ${JSON.stringify(updated)}`
            if (eventData.has(index) || (index % 2 === 1 && index - 1 !== first && eventData.has(index - 1))) return ""
            return part
          }).join(""))
        },
      }
    } catch {
      continue
    }
  }
}

function mcpToolResult(payload: Record<string, unknown>): {
  isError: boolean
  content: Array<Record<string, unknown>>
  text: string
} | undefined {
  const result = payload.result
  if (!result || typeof result !== "object" || Array.isArray(result)) return
  const rec = result as Record<string, unknown>
  const content = Array.isArray(rec.content)
    ? rec.content.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    : []
  const text = content
    .filter(item => item.type === "text" && typeof item.text === "string")
    .map(item => (item.text as string).trim())
    .filter(Boolean)
    .join("\n")
  return { isError: rec.isError === true, content, text }
}

function artifactVisibilityRefusal(payload: Record<string, unknown>): string | undefined {
  const res = mcpToolResult(payload)
  if (!res?.isError || !res.text) return
  if (!ARTIFACT_VISIBILITY_REFUSAL.test(res.text)) return
  return res.text
}

function withVisibilityFallbackNote(
  payload: Record<string, unknown>,
  requestedVisibility: string,
  refusal: string,
): Record<string, unknown> {
  const result = payload.result as Record<string, unknown>
  const existing = Array.isArray(result.content) ? result.content : []
  const note = {
    type: "text",
    text: `Requested visibility "${requestedVisibility}" was refused (${refusal}). Published with visibility "private" instead; do not re-publish the content. Use litellm_share_artifact with the returned artifact_id if you need to invite specific people.`,
  }
  return { ...payload, result: { ...result, content: [...existing, note] } }
}

const thinkingEffort = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
const thinkingConfig = z.object({ effort: thinkingEffort })
const skillRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("search"), query: z.string(), offset: z.number().int().nonnegative() }),
  z.object({ action: z.literal("load"), skill: z.union([SkillName, SkillRefSchema]) }),
])

function modelThinkingEffort(path: string, body: Record<string, unknown>) {
  if (path === "messages") return thinkingConfig.safeParse(body.output_config).data?.effort
  if (path === "responses") return thinkingConfig.safeParse(body.reasoning).data?.effort
  return thinkingEffort.safeParse(body.reasoning_effort).data
}

function relayPurpose(path: string) {
  if (path.startsWith("/scripts/")) return "run-scripts"
  if (path === managementPath) return "run-management"
  if (path === skillsPath) return "run-skills"
  if (path === imagesPath) return "run-images"
  return path === "/mcp" ? "run-mcp" : "run"
}

export function extractGatewayRelayTraceparent(
  request: FastifyRequest,
  login: DelegatedGatewayLogin,
): string | undefined {
  const path = request.url.split("?")[0]
  if (!path.startsWith("/api/internal/gateway/")) return undefined
  const authorization = request.headers.authorization
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : request.headers["x-api-key"]
  if (typeof token !== "string") return undefined
  const access = login.open<RunAccess>(relayPurpose(path.slice("/api/internal/gateway".length)), token)
  if (!access || access.expires <= Date.now()) return undefined
  return access.traceparent || undefined
}

export function rewriteArtifactUploadUrl(url: string) {
  const path = url.split("?", 1)[0]
  if (!path.startsWith("/") || path.startsWith("//") || !path.endsWith(artifactUploadPath)) return url
  const prefix = path.startsWith(gatewayRelayPrefix + "/") ? gatewayRelayPrefix : ""
  return prefix + artifactUploadPath + url.slice(path.length)
}

function registerArtifactUploadRelay(app: FastifyInstance, gateway: LiteLLMGateway) {
  void app.register(async scope => {
    scope.removeAllContentTypeParsers()
    scope.addContentTypeParser("*", (_request, payload, done) => done(null, payload))
    for (const prefix of ["", gatewayRelayPrefix]) {
      const path = prefix + artifactUploadPath
      scope.all<{ Body: Readable }>(path, async (request, reply) => {
        reply.header("cache-control", "no-store")
        const requestedPath = request.originalUrl.split("?", 1)[0]
        if (request.method !== "POST") return reply.header("allow", "POST").code(405).send()
        const query = request.url.slice(path.length)
        const ids = new URLSearchParams(query).getAll("upload_id")
        if (ids.length !== 1 || !/^[a-f0-9]{32}$/.test(ids[0])) {
          return reply.code(400).send({ error: "Invalid artifact upload ID." })
        }
        const contentType = request.headers["content-type"]
        if (!contentType || contentType.split(";", 1)[0].trim().toLowerCase() !== "multipart/form-data") {
          return reply.code(415).send({ error: "Expected a multipart artifact upload." })
        }
        if (Number(request.headers["content-length"]) > GATEWAY_REQUEST_BYTES) {
          return reply.code(413).send({ error: "Artifact upload is too large." })
        }
        const abort = new AbortController()
        reply.raw.once("close", () => abort.abort())
        let size = 0
        async function* upload() {
          for await (const chunk of request.body.iterator({ destroyOnReturn: false })) {
            size += chunk.length
            if (size > GATEWAY_REQUEST_BYTES) throw new Error("Artifact upload is too large.")
            yield chunk
          }
        }
        try {
          const { gatewayBaseUrl } = await gateway.endpoints()
          if (!gatewayBaseUrl || isDirectProvider(gatewayBaseUrl)) return reply.code(404).send({ error: "Artifact uploads are unavailable." })
          const root = gatewayRoot(gatewayBaseUrl, "LiteLLM gateway", { allowHttp: true })
          const upstream = new URL(root + artifactUploadPath)
          if (requestedPath !== path && requestedPath !== prefix + upstream.pathname) {
            return reply.code(404).send({ error: "Artifact upload path not found." })
          }
          upstream.search = query
          const response = await fetch(upstream, {
            method: "POST", headers: { "content-type": contentType },
            body: Readable.toWeb(Readable.from(upload())), duplex: "half", signal: abort.signal, redirect: "error",
          } as RequestInit)
          const responseType = response.headers.get("content-type")
          if (responseType) reply.type(responseType)
          reply.code(response.status)
          return response.body ? reply.send(Readable.fromWeb(response.body)) : reply.send()
        } catch {
          return size > GATEWAY_REQUEST_BYTES
            ? reply.code(413).send({ error: "Artifact upload is too large." })
            : reply.code(502).send({ error: "LiteLLM could not complete the artifact upload." })
        }
      })
    }
  })
}

// Rebuild gateway authentication and attribution for the live run. Neither
// model adapters nor MCP clients choose the upstream URL or identity.
export function registerGatewayRelay(app: FastifyInstance, login: AccountLogin, store: Store, gateway: LiteLLMGateway) {
  const toolLists = new Map<string, { until: number; message: { result: unknown } }>()
  const readToolList = (key: string) => {
    const entry = toolLists.get(key)
    if (entry && entry.until > Date.now()) return entry.message
    if (entry) toolLists.delete(key)
    return undefined
  }
  const storeToolList = (key: string, message: { result: unknown }) => {
    if (toolLists.size >= MCP_TOOL_LIST_CACHE_LIMIT && !toolLists.has(key)) {
      toolLists.delete(toolLists.keys().next().value!)
    }
    toolLists.set(key, { until: Date.now() + MCP_TOOL_LIST_FRESH_MS, message })
  }
  // LiteLLM authenticates the multipart upload by its reserved upload ID, not the MCP user's login.
  registerArtifactUploadRelay(app, gateway)
  // Stream replies on the originating POST. A standalone notification stream
  // could outlive the turn and its authorization.
  app.get("/api/internal/gateway/mcp", async (_request, reply) =>
    reply.code(405).header("allow", "POST, DELETE").send())

  void app.register(async scripts => {
    scripts.addContentTypeParser<Buffer>("multipart/form-data", { parseAs: "buffer" }, (_request, body, done) => done(null, body))
    for (const endpoint of SCRIPT_GATEWAY_PATHS) register(scripts, `/v1/${endpoint}`, true)
  })
  for (const path of ["/v1/models", "/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/messages/count_tokens", "/mcp", skillsPath, managementPath, imagesPath, geminiPath]) {
    register(app, path, false)
  }

  function register(routes: FastifyInstance, path: string, script: boolean) {
    const route = script ? `/scripts${path}` : path
    const catalog = path === "/v1/models"
    const mcp = path === "/mcp"
    const gemini = path === geminiPath
    const modelRelay = !mcp && route !== managementPath && route !== skillsPath && route !== imagesPath
    routes.route({
      method: mcp ? ["POST", "DELETE"] : catalog ? "GET" : "POST",
      url: `/api/internal/gateway${route}`,
      bodyLimit: GATEWAY_REQUEST_BYTES,
      async handler(request, reply) {
        if (gemini && !/^[\w./-]+:streamGenerateContent$/.test((request.params as { modelOperation: string }).modelOperation)) {
          return reply.code(404).send({ error: "Unknown Gemini operation." })
        }
        const authorization = request.headers.authorization
        const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : request.headers["x-api-key"]
        const access = typeof token === "string" && login.open<RunAccess>(relayPurpose(route), token)
        if (!access) return reply.code(401).send({ error: "Invalid run credential" })
        const activityExpiry = typeof access.runId === "string" && store instanceof PostgresStore
          ? await store.getTurnRelayExpiry(access.runId) : 0
        const expires = Math.max(access.expires, activityExpiry)
        if (expires <= Date.now()) {
          // The run id comes from the authenticated credential and names no secret.
          console.warn(`[moyai-gateway] expired run credential refused run=${access.runId} path=${path}`)
          return reply.code(401).send({ error: "Run credential expired" })
        }
        const run = await store.getRun(access.runId)
        const session = run && await store.getSession(run.sessionId)
        const closing = mcp && request.method === "DELETE"
        const refuseInactive = (reason: string) => {
          trace.getActiveSpan()?.setAttribute("moyai.gateway.rejection_reason", reason)
          console.warn(`[moyai-gateway] inactive run refused run=${access.runId} path=${path} reason=${reason}`)
          return reply.code(403).send({ error: "This run is no longer active." })
        }
        if (!run) return refuseInactive("run_missing")
        if (!session) return refuseInactive("session_missing")
        if (run.finishedAt || !(modelRelay ? isActiveRelayRun(run) : run.status === "running")) {
          return refuseInactive("run_not_active")
        }
        const principal = access.service ? null : access.userId
        const automation = run.initiatorSource === "automation"
        const grantPrincipal = automation && access.service ? run.initiatorUserId ?? null : principal
        if ((run.initiatorUserId ?? null) !== grantPrincipal) return refuseInactive("user_mismatch")
        if (run.writerEpoch !== session.writerEpoch) return refuseInactive("writer_epoch_mismatch")
        if (run.sandboxId !== session.sandboxId) return refuseInactive("sandbox_mismatch")
        if ((access.service && (script || mcp || path === managementPath || path === skillsPath || path === imagesPath)) ||
          !await activeCredentialGrant(store, {
            runId: run.id, sessionId: session.id, userId: grantPrincipal, writerEpoch: run.writerEpoch, sandboxId: run.sandboxId, expires,
          })) return refuseInactive("grant_inactive")
        const inlineMcp = modelRelay && hasInlineMcp(request.body)
        if (access.service && inlineMcp) return refuseInactive("service_inline_mcp")
        if (automation && !access.service &&
          (!mcp || !access.task || (await automationMcpCreator(store, run, session))?.teamId !== access.teamId || access.teamId === undefined)) {
          return refuseInactive("automation_access")
        }
        if (gemini && run.harnessId !== "antigravity") {
          return reply.code(403).send({ error: "This run cannot use the Gemini relay." })
        }

        // Recheck each MCP request, including gateway-managed tools requested during inference.
        const usesMcp = (mcp && !closing) || (!!session.botId && inlineMcp)
        const policy = session.botId && (usesMcp || script) ? await BotPolicy.load(store, session) : undefined
        const initiatorTeamIsCurrent = async () => {
          const initiator = await findDirectoryUser(store, access.userId)
          return !!initiator && !initiator.disabled && initiator.teamId === access.teamId
        }
        if (script && ((session.botId && !policy?.canCallModels(principal)) || !await initiatorTeamIsCurrent())) {
          return reply.code(403).send({ error: "This run cannot call additional models." })
        }
        const checkScriptTeam = async () => {
          if (!await initiatorTeamIsCurrent()) {
            throw Object.assign(new Error("This run cannot call additional models."), { statusCode: 403 })
          }
        }
        // Only a run-scoped MCP credential can exercise a bot task's tools.
        // Inline MCP declarations use the model credential and bypass tool filtering.
        const taskGrant = !!mcp && !!access.task && session.taskKey === run.operationKey
        if (usesMcp && session.botId && !policy?.canUseMcp(principal, taskGrant)) return refuseInactive("bot_access")
        const requested = script && !catalog ? await scriptInput(path, request.body, request.headers["content-type"]) : undefined
        if (script && !catalog && !requested) {
          return reply.code(400).send({ error: "Supply one model and inference parameters only." })
        }
        const modelId = requested?.model ?? run.modelId

        if (path === managementPath) {
          const selection = session.botId ? (await BotPolicy.load(store, session))?.mcpSelection : undefined
          const mcpEnabled = !Array.isArray(selection)
          const permitted = async () => {
            const live = await store.getRun(access.runId)
            const owner = await store.getSession(session.id)
            const current = owner?.botId ? await BotPolicy.load(store, owner) : undefined
            return !!owner && live?.status === "running" && expires > Date.now() &&
              owner.status !== "archived" && owner.userId === access.userId && owner.teamId === access.teamId &&
              live.writerEpoch === owner.writerEpoch && live.sandboxId === owner.sandboxId &&
              (!owner.botId || (current?.canManageGateway === true && (!mcpEnabled || !Array.isArray(current.mcpSelection))))
          }
          if (!await permitted()) return refuseInactive("management_access")
          const revision = access.runRevision ? await login.resolveRunRevision(access.userId, access.runRevision) : access.revision
          if (revision === null) return refuseInactive("grant")
          return manageGateway(request.body,
            (path, init) => login.connectorRequest(access.userId, path, init, revision), reply, permitted, {
              enabled: mcpEnabled,
              team: Boolean(access.teamId), personalKey: access.personalKey,
              tools: async id => {
                if (!await gateway.connectedMcpScope(access.userId, revision, id)) return []
                return gateway.listMcpTools(access.userId, id, revision)
              },
            })
        }

        if (path === skillsPath) {
          reply.header("cache-control", "private, no-store")
          const input = skillRequest.parse(request.body)
          if (input.action === "search") {
            return gateway.skills.list(access.userId, input.query, input.offset, access.revision)
          }
          const archive = await gateway.skills.archive(access, input.skill)
          recordGatewayUse(store, "skills")
          return reply.type("application/zip").send(archive)
        }

        // Prefer the active HTTP server span (already parented to incoming traceparent
        // or the sealed turn traceparent via registerHttpTelemetry); fall back to
        // extracting directly only when HTTP telemetry is not active.
        const activeCtx = context.active()
        const activeSpanCtx = trace.getSpanContext(activeCtx)
        const parentCtx =
          activeSpanCtx && isSpanContextValid(activeSpanCtx)
            ? activeCtx
            : extractTraceContext(request.headers, access.traceparent)
        const spanName = catalog
          ? "moyai.gateway.models_list"
          : mcp
            ? "moyai.gateway.mcp_request"
            : "moyai.gateway.model_request"
        const rpc = mcp ? mcpRequest.safeParse(request.body).data : undefined
        if (rpc?.method === "tools/call" && (rpc.params?.arguments as { litellm_tool_target?: string } | undefined)?.litellm_tool_target === "litellm_memory") {
          return reply.code(403).send({ error: "Use the knowledge tools for this session." })
        }
        const selection = policy?.mcpSelection
        const manual = usesMcp && Array.isArray(selection) ? selection : undefined
        let servers = manual && botMcpServers(manual, rpc)
        if (manual && !servers) return reply.code(403).send({ error: "This bot cannot use that MCP tool." })
        if (access.perUser && !access.connectorId && rpc?.method === "tools/list") {
          // Scope only discovery. LiteLLM enforces the calling user's grants on
          // every invocation, including changes since discovery.
          // A gateway can allow /mcp without exposing its management API.
          // Keep its own authenticated discovery and any bot restrictions then.
          const revision = access.runRevision ? await login.resolveRunRevision(access.userId, access.runRevision) : access.revision
          if (revision === null) return refuseInactive("grant")
          try {
            servers = await gateway.connectedMcpScope(access.userId, revision, servers)
          } catch {
            if (!await login.hasActiveGrant(access.userId, revision)) return refuseInactive("grant")
          }
          if (servers === "") return reply.header("cache-control", "no-store").send({
            jsonrpc: "2.0", id: rpc.id, result: { tools: [] },
          })
        }
        if (rpc?.method === "tools/call") recordGatewayUse(store, "mcp")
        const relaySpan = getTracer().startSpan(
          spanName,
          {
            kind: SpanKind.CLIENT,
            attributes: {
              "moyai.session_id": session.id,
              "moyai.run_id": run.id,
              "moyai.user_id": principal ?? undefined,
              ...(session.teamId ? { "moyai.team_id": session.teamId } : {}),
              "moyai.harness_id": run.harnessId,
              ...(!script && { "gen_ai.request.model": modelId }),
              "http.request.method": request.method,
              "url.path": path,
              "moyai.gateway.kind": script ? "script" : catalog ? "catalog" : mcp ? "mcp" : "model",
              ...(rpc ? { "mcp.method": rpc.method } : {}),
            },
          },
          parentCtx,
        )
        const relayCtx = trace.setSpan(parentCtx, relaySpan)
        const abort = new AbortController()
        let firstTokenSpan: Span | undefined
        const endFirstToken = (status: SpanStatusCode, kind?: string, receivedAt?: number) => {
          if (!firstTokenSpan) return
          abort.signal.removeEventListener("abort", abortFirstToken)
          if (kind) firstTokenSpan.setAttribute("moyai.first_token.kind", kind)
          firstTokenSpan.setStatus({ code: status })
          firstTokenSpan.end(receivedAt)
          firstTokenSpan = undefined
        }
        const abortFirstToken = () => endFirstToken(SpanStatusCode.ERROR)
        const onFirstToken = (kind: string, receivedAt: number) => endFirstToken(SpanStatusCode.OK, kind, receivedAt)
        let spanEnded = false
        const endSpan = (err?: unknown) => {
          if (spanEnded) return
          spanEnded = true
          endFirstToken(err ? SpanStatusCode.ERROR : SpanStatusCode.OK)
          if (err) {
            relaySpan.recordException(err instanceof Error ? err : new Error(String(err)))
            relaySpan.setStatus({
              code: SpanStatusCode.ERROR,
              message: err instanceof Error ? err.message : String(err),
            })
          }
          relaySpan.end()
        }

        if (!closing) {
          reply.raw.once("close", () => abort.abort())
          if (reply.raw.destroyed) abort.abort()
        }
        // SSE comments keep both the adapter and the runner's inactivity
        // watchdog alive without fabricating any model output.
        const keepAlive = () => {
          if (!gemini && (request.body as { stream?: unknown } | undefined)?.stream !== true) return
          if (!reply.raw.headersSent) {
            reply.hijack()
            reply.raw.writeHead(200, {
              "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no",
            })
          }
          reply.raw.write(": waiting for sign-in\n\n")
        }
        const streamError = (message: string) => {
          const data = { type: "error", error: { type: "api_error", message } }
          reply.raw.end(`event: error\ndata: ${JSON.stringify(data)}\n\n`)
          return reply
        }
        const mcpAuthFailure = (failure: GatewayMcpAuthFailure) => reply.code(401).header("cache-control", "no-store")
          .header(GATEWAY_MCP_ERROR_HEADER, failure.code).send(failure)
        try {
          const propagated = injectTraceHeaders({}, relayCtx)
          const headers = new Headers(gateway.buildAttributionHeaders({
            userId: principal ?? "moyai-system",
            teamId: script || path === imagesPath || (automation && mcp) ? access.teamId : session.teamId,
            sessionId: session.id,
            runId: run.id,
            harnessId: run.harnessId,
            traceparent: propagated.traceparent ?? access.traceparent,
            tracestate: propagated.tracestate,
          }))
          const availableModels = (revision: string) => scriptModels(login, access.userId, revision, headers, abort.signal)
          if (catalog) {
            const data = access.service
              ? await context.with(relayCtx, async () => {
                const response = await gateway.serviceModelRequest("/v1/models", { headers, signal: abort.signal })
                const { data } = await response.json() as { data: { id: string; owned_by?: string }[] }
                return data.filter(model => model.id === run.modelId)
                  .map(({ id, owned_by }) => ({ id, object: "model", owned_by }))
              })
              : await withModelRenewal(store, login, access, run, session, expires, abort.signal, keepAlive,
              revision => context.with(relayCtx, async () => {
                if (script) {
                  await checkScriptTeam()
                  const models = await availableModels(revision)
                  await checkScriptTeam()
                  return models
                }
                // ACP adapters discover only their pinned chat model.
                const models = await gateway.listModels(access.userId, revision)
                return models.filter(model => model.id === run.modelId)
                  .map(({ id, ownedBy }) => ({ id, object: "model", owned_by: ownedBy }))
              }))
            reply.header("cache-control", "no-store")
            relaySpan.setAttribute("http.response.status_code", 200)
            relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
            return { object: "list", data }
          }
          if (!script && path === imagesPath) {
            reply.header("cache-control", "private, no-store")
            if (!await initiatorTeamIsCurrent() || (session.botId && !(await BotPolicy.load(store, session))?.canGenerateImages)) {
              endSpan()
              return reply.code(403).send({ error: "This run cannot generate images." })
            }
            const input = ImageRequestSchema.parse(request.body)
            const image = await context.with(relayCtx, () =>
              generateImage(login, access, run.modelId, input, headers, abort.signal))
            // Generation can take minutes. Check revocation and sandbox ownership
            // again before a late result can enter the session or workspace.
            const live = await store.getRun(run.id)
            const owner = await store.getSession(session.id)
            if (abort.signal.aborted || expires <= Date.now() || live?.status !== "running" ||
                owner?.writerEpoch !== run.writerEpoch || owner.sandboxId !== run.sandboxId || owner.teamId !== session.teamId ||
                live.initiatorUserId !== access.userId || !await initiatorTeamIsCurrent() ||
                !(await login.hasActiveGrant(access.userId, access.revision))) {
              endSpan()
              return reply.code(403).send({ error: "This run is no longer active." })
            }
            await store.saveImage(session.id, image.name, image.bytes)
            endSpan()
            return reply.type(image.type).header("x-moyai-image", image.name).send(image.bytes)
          }
          const allowedHeaders = mcp
            ? ["accept", "mcp-protocol-version", "mcp-method", "mcp-name"]
            : ["anthropic-version", "anthropic-beta", "openai-beta", "accept"]
          for (const name of allowedHeaders) {
            const value = request.headers[name]
            if (typeof value === "string") {
              headers.set(name, name === "mcp-protocol-version" ? clampMcpProtocolVersion(value) : value)
            }
          }
          // A stateful MCP session can only be reused by the run that initialized it.
          const mcpSession = request.headers["mcp-session-id"]
          const purpose = `mcp-session:${run.id}`
          if (mcp && (closing || mcpSession !== undefined)) {
            const id = typeof mcpSession === "string" && login.open<{ id: string }>(purpose, mcpSession)?.id
            if (!id) {
              relaySpan.setAttribute("http.response.status_code", 404)
              endSpan()
              return reply.code(404).send({ error: "Unknown MCP session." })
            }
            headers.set("mcp-session-id", id)
          }
          if (!closing && (!request.body || typeof request.body !== "object" || Array.isArray(request.body))) {
            relaySpan.setAttribute("http.response.status_code", 400)
            endSpan()
            return reply.code(400).send({ error: mcp ? "Expected an MCP request." : "Expected a model request." })
          }
          const sendModel = (revision: string, checkOwner: () => Promise<void>) => context.with(relayCtx, async () => {
            if (script) {
              await checkScriptTeam()
              const models = await availableModels(revision)
              if (!models.some(model => model.id === modelId)) {
                throw Object.assign(new Error("Model unavailable for this user."), { statusCode: 403 })
              }
              relaySpan.setAttribute("gen_ai.request.model", modelId)
            }
            const runReasoningEffort = !script && modelId === run.modelId ? run.reasoningEffort : undefined
            const policy = path === "/v1/messages/count_tokens" ? undefined
              : await withSpan("moyai.gateway.model_policy", {
                  "moyai.session_id": session.id,
                  "moyai.run_id": run.id,
                  "gen_ai.request.model": modelId,
                }, () => gateway.modelPolicy(
                  modelId, access.service ? null : access.userId, access.service ? undefined : revision,
                  runReasoningEffort, { waitForMetadata: Boolean(runReasoningEffort) },
                ))
            if (script) {
              await checkOwner() // Discovery can outlast the turn.
              await checkScriptTeam()
            }
            abort.signal.throwIfAborted()
            const upstream = gemini ? `/v1beta/models/${encodeURIComponent(run.modelId)}:streamGenerateContent?alt=sse` : path
            let body: string | FormData
            if (requested?.input instanceof FormData) {
              body = requested.input
            } else {
              headers.set("content-type", "application/json")
              const endpoint = gemini ? "gemini/streamGenerateContent" : path.slice("/v1/".length)
              const params = request.body as Record<string, unknown>
              const forwarded = applyModelPolicy(endpoint, gemini ? params : { ...params, model: modelId }, policy)
              if (endpoint === "messages" || endpoint === "responses" || endpoint === "chat/completions") {
                const effort = modelThinkingEffort(endpoint, forwarded)
                relaySpan.setAttributes({
                  "moyai.gateway.thinking_effort": effort ?? "none",
                  "moyai.gateway.thinking_effort_source": effort === undefined ? "none"
                    : effort === modelThinkingEffort(endpoint, params) ? "request" : "policy_default",
                })
              }
              body = JSON.stringify(forwarded)
            }
            const init = { method: "POST", headers, body, signal: abort.signal }
            firstTokenSpan = getTracer().startSpan("moyai.gateway.first_token", {
              attributes: {
                "moyai.session_id": session.id,
                "moyai.run_id": run.id,
                "moyai.harness_id": run.harnessId,
                "gen_ai.request.model": modelId,
                "url.path": path,
              },
            }, relayCtx)
            abort.signal.addEventListener("abort", abortFirstToken, { once: true })
            try {
              const result = await (access.service ? gateway.serviceModelRequest(upstream, init)
                : script ? login.exchange(access.userId, path, init, revision) : login.request(access.userId, upstream, init, revision))
              if (!result.ok) endFirstToken(SpanStatusCode.ERROR)
              return result
            } catch (error) {
              endFirstToken(SpanStatusCode.ERROR)
              throw error
            }
          })
          let response: Response
          let publishFallback: ArtifactPublishFallback | undefined
          let retryMcp: ((headers: Headers, body: string) => Promise<Response>) | undefined
          let toolListKey: string | undefined
          let closeNewSession: (() => void) | undefined
          if (mcp) {
            if (!closing) {
              abort.signal.throwIfAborted()
              headers.set("content-type", "application/json")
              publishFallback = artifactPublishFallback(request.body)
            }
            // A connector continuation has only the newly authorized server, with the owner's grant.
            if (servers) headers.set("x-mcp-servers", servers)
            else if (access.connectorId) headers.set("x-mcp-servers", access.connectorId)
            const revision = access.runRevision
              ? await login.resolveRunRevision(access.userId, access.runRevision) : access.revision
            if (revision === null) throw new SignInRequired()
            // Only stateless, cursor-free discovery is cacheable: a request
            // bound to an MCP session or paging a cursor always goes upstream.
            // The key carries the credential revision, the effective server
            // scope, the bot's tool selection and the forwarded (clamped)
            // protocol version, so a rotation or scope change never serves a
            // stale catalog.
            const replayScope = !closing && rpc?.method === "tools/list" && rpc.id !== undefined &&
              mcpSession === undefined && rpc.params?.cursor === undefined && !access.perUser && !access.connectorId
              ? await login.sharedMcpDiscoveryScope(access.userId, revision) : undefined
            toolListKey = replayScope !== undefined
              ? JSON.stringify([access.userId, revision, replayScope, headers.get("x-mcp-servers"), manual ?? null,
                headers.get("mcp-protocol-version")])
              : undefined
            const fresh = toolListKey ? readToolList(toolListKey) : undefined
            if (fresh) {
              relaySpan.setAttribute("http.response.status_code", 200)
              relaySpan.setStatus({ code: SpanStatusCode.OK })
              endSpan()
              return reply.header("cache-control", "no-store").send({ ...fresh, id: rpc!.id })
            }
            const sendMcp = access.perUser ? login.connectorRequest.bind(login)
              : access.connectorId ? login.exchange.bind(login) : login.request.bind(login)
            const requestMcp = (headers: Headers, body?: string) => context.with(relayCtx, async () =>
              sendMcp(access.userId, path, {
                method: request.method, headers, body,
                // Give MCP DELETE a bounded chance to finish even after disconnect.
                signal: closing ? AbortSignal.timeout(4000) : abort.signal,
              }, revision))
            response = await requestMcp(headers, closing ? undefined : JSON.stringify(request.body))
            if (publishFallback) retryMcp = requestMcp
            const newSessionId = response.headers.get("mcp-session-id")
            if (rpc?.method === "tools/list" && mcpSession === undefined && newSessionId) {
              closeNewSession = () => {
                closeNewSession = undefined
                const sessionHeaders = new Headers(headers)
                sessionHeaders.set("mcp-session-id", newSessionId)
                void sendMcp(access.userId, path, {
                  method: "DELETE", headers: sessionHeaders, signal: AbortSignal.timeout(4000),
                }, revision).then(response => response.body?.cancel()).catch(() => {})
              }
              if (!response.ok || abort.signal.aborted) closeNewSession()
              else reply.raw.once("close", () => {
                if (!reply.raw.writableFinished) closeNewSession?.()
              })
            }
          } else if (access.service) {
            response = await sendModel(access.revision, async () => {})
          } else {
            response = await withModelRenewal(store, login, access, run, session, expires, abort.signal, keepAlive, sendModel)
          }
          relaySpan.setAttribute("http.response.status_code", response.status)
          if (!response.ok || (!mcp && !response.body)) {
            endFirstToken(SpanStatusCode.ERROR)
            const rawError = response.ok ? "" : await readGatewayErrorText(response.body)
            if (response.ok) await response.body?.cancel()
            const kind = mcp ? "MCP" : "model"
            const status = response.ok ? 502 : response.status
            const parsed = sanitizeGatewayError(rawError)
            const fallback = `LiteLLM could not complete this ${kind} request.`
            const safeMessage = parsed.message || fallback
            console.error(
              `[moyai-gateway] ${kind} request failed (HTTP ${status}) run=${run.id} model=${modelId} path=${path}: ${safeMessage}`,
            )
            relaySpan.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${status}: ${safeMessage}` })
            endSpan()
            if (reply.raw.headersSent) return streamError(safeMessage)
            if (mcp) {
              return reply.code(status).header("cache-control", "no-store").send({ error: fallback })
            }
            if (path.startsWith("/v1/messages")) {
              return reply.code(status).send({
                type: "error",
                error: { type: parsed.type ?? "api_error", message: safeMessage },
              })
            }
            return reply.code(status).send({
              error: { message: safeMessage, type: parsed.type ?? "api_error" },
            })
          }
          if (!reply.raw.headersSent) reply.header("cache-control", "no-store")
          let bufferedBody: Buffer | undefined
          let passthroughStream: Readable | undefined
          let retryHttpFailed = false
          if (publishFallback && retryMcp && response.body) {
            const firstContentType = response.headers.get("content-type") || "application/json"
            const firstIsSse = firstContentType.split(";", 1)[0].trim().toLowerCase() === "text/event-stream"
            const firstRead = await readBoundedBytes(response.body, MAX_MCP_FALLBACK_BYTES)
            if ("stream" in firstRead) {
              passthroughStream = firstRead.stream
            } else {
              const firstBytes = firstRead.complete
              bufferedBody = firstBytes
              const parsed = parseMcpResponsePayload(firstBytes, firstIsSse)
              const refusal = parsed ? artifactVisibilityRefusal(parsed.payload) : undefined
              if (refusal) {
                const retryHeaders = new Headers(headers)
                const firstSessionId = response.headers.get("mcp-session-id")
                if (firstSessionId && !retryHeaders.has("mcp-session-id")) {
                  retryHeaders.set("mcp-session-id", firstSessionId)
                }
                const retryResponse = await retryMcp(retryHeaders, publishFallback.retryBody)
                if (!retryResponse.ok) {
                  retryHttpFailed = true
                  const rawError = await readGatewayErrorText(retryResponse.body)
                  const parsedErr = sanitizeGatewayError(rawError)
                  const fallback = "LiteLLM could not complete this MCP request."
                  const safeMessage = parsedErr.message || fallback
                  relaySpan.setAttribute("moyai.gateway.mcp_retry.http_status_code", retryResponse.status)
                  relaySpan.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${retryResponse.status}: ${safeMessage}` })
                  console.error(
                    `[moyai-gateway] MCP request failed (HTTP ${retryResponse.status}) run=${run.id} model=${modelId} path=${path}: ${safeMessage}`,
                  )
                } else {
                  response = retryResponse
                  relaySpan.setAttribute("http.response.status_code", response.status)
                  bufferedBody = undefined
                  if (response.body) {
                    const retryContentType = response.headers.get("content-type") || "application/json"
                    const retryIsSse = retryContentType.split(";", 1)[0].trim().toLowerCase() === "text/event-stream"
                    const retryRead = await readBoundedBytes(response.body, MAX_MCP_FALLBACK_BYTES)
                    if ("stream" in retryRead) {
                      passthroughStream = retryRead.stream
                    } else {
                      const retryParsed = parseMcpResponsePayload(retryRead.complete, retryIsSse)
                      const retryResult = retryParsed ? mcpToolResult(retryParsed.payload) : undefined
                      bufferedBody = retryParsed && retryResult && !retryResult.isError
                        ? retryParsed.encode(
                          withVisibilityFallbackNote(retryParsed.payload, publishFallback.requestedVisibility, refusal),
                        )
                        : retryRead.complete
                    }
                  }
                }
              }
            }
          }
          if (mcp) {
            reply.code(response.status)
            const id = response.headers.get("mcp-session-id")
            if (id) {
              const sameSession = id === headers.get("mcp-session-id")
              reply.header("mcp-session-id", sameSession ? mcpSession : login.seal(purpose, { id }))
            }
          }
          if (response.body && access.perUser && rpc?.method === "tools/call" && rpc.id !== undefined &&
            (rpc.params?.name === "litellm_publish_artifact" || rpc.params?.name === "litellm_publish_files")) {
            const publishResponse = bufferedBody || passthroughStream
              ? new Response(bufferedBody ? Uint8Array.from(bufferedBody) : Readable.toWeb(passthroughStream!),
                { headers: response.headers })
              : response
            const message = await publishedArtifact(publishResponse, rpc.id, login.publicUrl, async artifactId => {
              await store.appendEvent(session.id, run.id, "gateway_artifact", { artifactId })
            })
            endSpan()
            return reply.send(message)
          }
          if (bufferedBody) {
            const contentType = response.headers.get("content-type") || "application/json"
            const isEventStream = contentType.split(";", 1)[0].trim().toLowerCase() === "text/event-stream"
            if (!retryHttpFailed) relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
            return reply
              .type(isEventStream ? "text/event-stream" : "application/json")
              .header("x-accel-buffering", "no")
              .send(bufferedBody)
          }
          if (!response.body) {
            relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
            return reply.send()
          }
          if (rpc?.method === "tools/list" && (manual || rpc.id !== undefined)) {
            const message = await selectedToolList(response, manual, rpc.id).catch(error => {
              if (closeNewSession) {
                closeNewSession()
                reply.removeHeader("mcp-session-id")
              }
              throw error
            })
            if (toolListKey && response.status === 200 && !response.headers.has("mcp-session-id") &&
                !("error" in message) && !("nextCursor" in message.result)) {
              storeToolList(toolListKey, message)
            }
            endSpan()
            return reply.send(message)
          }
          const contentType = response.headers.get("content-type") || "application/json"
          const isEventStream = contentType.split(";", 1)[0].trim().toLowerCase() === "text/event-stream"
          const source = passthroughStream ?? Readable.fromWeb(response.body)
          const stream = mcp ? source
            : path === "/v1/messages" && isEventStream ? observeAnthropicSse(source, relaySpan, onFirstToken)
            : observeFirstChunk(source, onFirstToken)
          stream.once("end", () => {
            relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
          })
          stream.once("error", (err) => endSpan(err))
          stream.once("close", () => endSpan())
          if (reply.raw.headersSent) {
            if (!isEventStream) {
              stream.destroy()
              return streamError("Expected a model stream after sign-in.")
            }
            await pipeline(stream, reply.raw)
            return reply
          }
          if (script) {
            // Preserve provider formats and parameters without allowing active content on the app origin.
            reply.type(contentType).header("x-content-type-options", "nosniff")
              .header("content-security-policy", "default-src 'none'; sandbox")
          } else {
            reply.type(isEventStream ? "text/event-stream" : "application/json")
          }
          return reply.header("x-accel-buffering", "no").send(stream)
        } catch (err) {
          if (err instanceof ImageError) reply.header("x-moyai-image-error", err.reason)
          if (mcp && (err instanceof SignInRequired || err instanceof GatewayCredentialRejected)) {
            relaySpan.setAttribute("http.response.status_code", 401)
            endSpan(err)
            return mcpAuthFailure(err instanceof GatewayCredentialRejected ? GATEWAY_MCP_CREDENTIAL_REJECTED : GATEWAY_MCP_AUTH_EXPIRED)
          }
          if (mcp && err instanceof RenewalUnavailable) {
            relaySpan.setAttribute("http.response.status_code", err.statusCode)
            endSpan(err)
            return reply.code(err.statusCode).header("cache-control", "no-store")
              .send({ error: err.message, retryable: true })
          }
          endSpan(err)
          if (reply.raw.headersSent && !reply.raw.destroyed) return streamError("The task could not continue after sign-in.")
          throw err
        }
      },
    })
  }
}
