import { publishedArtifact } from "./artifacts.js"
import { adminMcpSession } from "../credentials/gateway.js"
import { manageGateway } from "../gateway/management.js"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { isActiveRelayRun, withModelRenewal } from "./model-renewal.js"
import { BotPolicy } from "../runtime/bot-policy.js"
import { botMcpServers, hasInlineMcp, jsonRpcReply, mcpRequest, selectedToolList } from "./bot-mcp.js"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { context, isSpanContextValid, SpanKind, SpanStatusCode, trace, type Span } from "@opentelemetry/api"
import { createParser } from "eventsource-parser"
import { z } from "zod"
import { applyModelPolicy, GATEWAY_MCP_AUTH_EXPIRED, GATEWAY_MCP_CREDENTIAL_REJECTED, GATEWAY_MCP_ERROR_HEADER, GATEWAY_REQUEST_BYTES, ImageRequestSchema, isArtifactTool, isMcpArgumentParseFailure, mcpCredentialMarker, safeMcpErrorDetail, SkillName, SkillRefSchema, type GatewayMcpAuthFailure } from "@moyai/shared"
import { GatewayCredentialRejected, type AccountLogin } from "../auth/account-login.js"
import { findDirectoryUser } from "../auth/accounts.js"
import { reservedParameter, scriptInput, scriptModels } from "../gateway/script-models.js"
import { scriptTarget } from "../gateway/script-routes.js"
import { generateImage, ImageError } from "../gateway/images.js"
import { readGatewayErrorText, sanitizeGatewayError } from "../gateway/errors.js"
import { isDirectProvider } from "../gateway/identity.js"
import { gatewayRoot } from "../gateway/url.js"
import { PostgresStore, type Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { RenewalUnavailable, SignInRequired, type DelegatedGatewayLogin, type LoginRef } from "../gateway/login.js"
import { earlyParentContext, extractTraceContext, getActiveRecordingSpan, getTracer, injectTraceHeaders, recordRunTiming, startEarlyParent, withSpan } from "../telemetry.js"
import { observeAnthropicSse, observeFirstChunk } from "./sse-timing.js"
import { withUpstreamRequest } from "../gateway/upstream.js"
import { activeCredentialGrant, automationCreator, revokedDelegatedAutomation } from "../credentials/grants.js"
import { recordGatewayUse } from "../telemetry/usage.js"

const adminMcpPath = "/admin/mcp"

interface RunAccess extends LoginRef {
  adminMcp?: boolean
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

function mcpHttpErrorCode(status: number) {
  if (status === 504 || status === 408) return "upstream_timeout"
  if (status === 401 || status === 403) return "upstream_auth"
  if (status >= 500) return "upstream_error"
}

function mcpToolHttpErrorCode(status: number) {
  return mcpHttpErrorCode(status) ?? (status === 429 ? "rate_limited"
    : status === 404 ? "not_found" : status === 400 || status === 422 ? "invalid_arguments"
    : status === 413 ? "response_too_large" : "http_error")
}

const mcpToolCauses = {
  invalid_arguments: "Invalid connector arguments",
  not_found: "Connector resource not found",
  permission_denied: "Connector access denied",
  upstream_auth: "This connector requires authorization. Ask the user to reconnect it on the MCPs page (/connectors).",
  response_too_large: "Connector response exceeded the size limit",
  upstream_timeout: "Connector request timed out",
  upstream_connection_error: "Connector connection failed",
  upstream_error: "Upstream connector request failed",
  rate_limited: "Connector rate limit exceeded",
  tool_unavailable: "Connector tool is unavailable in this turn",
  cancelled: "Connector request was cancelled",
  credential_handoff_required: "The original requester must start a fresh turn",
  http_error: "Connector HTTP request failed",
  tool_failed: "Connector did not provide a safe error detail",
}
type McpToolCode = keyof typeof mcpToolCauses

// A rate-limited read is repeated here, where the connector's retry time is
// known, instead of costing the model a failed call and another turn. A tool
// counts as a read only when every tools/list this process relayed for the
// same user, endpoint and connector scope marked it readOnlyHint, so one
// caller's listing never vouches for another caller's tool of the same name.
// A write is never repeated: the limit may have been hit after part of it ran.
const MCP_RATE_LIMIT_RETRIES = 2
const MCP_RATE_LIMIT_MAX_WAIT_MS = 10_000
const MCP_READ_ONLY_SCOPE_LIMIT = 1000
const readOnlyTools = new Map<string, Map<string, boolean>>()

function recordReadOnlyTools(scope: string, tools: unknown) {
  if (!Array.isArray(tools)) return
  let known = readOnlyTools.get(scope)
  if (!known) {
    // Forgetting the oldest scope only costs it the retry.
    if (readOnlyTools.size >= MCP_READ_ONLY_SCOPE_LIMIT) readOnlyTools.delete(readOnlyTools.keys().next().value!)
    readOnlyTools.set(scope, known = new Map())
  }
  for (const tool of tools as { name?: unknown; annotations?: { readOnlyHint?: unknown } }[]) {
    if (typeof tool?.name !== "string") continue
    known.set(tool.name, known.get(tool.name) !== false && tool.annotations?.readOnlyHint === true)
  }
}

// How long the connector asked the caller to wait, in whole seconds, from a
// Retry-After value or wording such as "Please retry after 1 seconds". A
// number followed by a unit this does not know is not read as seconds.
const mcpRetryUnit = "ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?"
const mcpRetryAfterSignal = new RegExp(
  `\\bretry[-_ ]after\\b["']?\\s*[:=]?\\s*["']?(\\d{1,5}(?:\\.\\d{1,3})?)(?:\\s*(${mcpRetryUnit})\\b|(?!\\s*[a-z]|\\d|\\.\\d))` +
  `|\\b(?:retry|try again|wait)\\s+(?:in|for)\\s+(\\d{1,5}(?:\\.\\d{1,3})?)\\s*(${mcpRetryUnit})\\b`, "i")

function mcpRetryAfterSeconds(signal: string | null | undefined) {
  const match = signal ? mcpRetryAfterSignal.exec(signal) : undefined
  if (!match) return
  const unit = (match[2] ?? match[4] ?? "s").toLowerCase()
  const seconds = Number(match[1] ?? match[3]) * (unit.startsWith("ms") || unit.startsWith("milli") ? 0.001
    : unit.startsWith("m") ? 60 : unit.startsWith("h") ? 3600 : unit.startsWith("d") ? 86_400 : 1)
  return Math.min(Math.max(Math.ceil(seconds), 1), 3600)
}

// The result is all the model sees of a limit, so it says how long to wait.
function mcpRateLimitMessage(detail: string | undefined, retryAfter: number | undefined) {
  const advice = retryAfter === undefined
    ? "The connector gave no retry time, so wait at least 10 seconds before retrying, and send its calls one at a time."
    : `Wait ${retryAfter} second${retryAfter === 1 ? "" : "s"} before retrying, and send calls to this connector one at a time.`
  const cause = detail?.replace(/[.\s]+$/, "")
  return `${cause && cause.length + advice.length < 198 ? cause : mcpToolCauses.rate_limited}. ${advice}`
}

function mcpToolRetryable(code: McpToolCode, status: number | undefined) {
  return code === "upstream_timeout" || code === "upstream_connection_error" || code === "rate_limited" ||
    (code === "upstream_error" && (status === 502 || status === 503 || status === 504))
}

function parseMcpJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

function mcpErrorFields(value: unknown) {
  if (!value || typeof value !== "object") return
  return value as { code?: unknown; status?: unknown; detail?: unknown; message?: unknown }
}

function mcpSignalStatus(signal: string) {
  // No multiline flag: a bare `NNN:` prefix is a status only at the start of the text, never on a later line.
  return Number(/^(?:Error:\s*)?([45]\d{2}):(?=\s|$)|\bHTTP(?:\/\d(?:\.\d)?)?\s+(?:status\s+)?([45]\d{2})\b|\bstatus(?:\s+code)?(?:\s*[:=]\s*|\s+)([45]\d{2})\b|\b(400)(?= Bad Request\b)|\b(401)(?= Unauthorized\b)|\b(403)(?= Forbidden\b)|\b(404)(?= Not Found\b)|\b(408)(?= Request Timeout\b)|\b(429)(?= Too Many Requests\b)|\b(500)(?= Internal Server Error\b)|\b(502)(?= Bad Gateway\b)|\b(503)(?= Service Unavailable\b)|\b(504)(?= Gateway Timeout\b)/i
    .exec(signal)?.slice(1).find(Boolean)) || undefined
}

// A bare "timeout" is a transient failure unless the text is about a timeout argument ("timeout must be positive",
// "invalid timeout"). "limit exceeded" is a rate or quota limit unless it names a size ("page size limit exceeded").
const mcpTimeoutSignal = /\b(?:timed out|deadline exceeded|ETIMEDOUT|TimeoutError)\b|(?<!\b(?:invalid|unsupported|unknown|bad|negative|missing)\s)\btimeout\b(?!\s(?:must|should|cannot|can't|is (?:invalid|required|too|out of)|parameter|argument|option|field|setting)\b)/i
const mcpRateLimitSignal = /\b(?:rate[ -]limit(?:ed|ing)?|quota exceeded|too many requests)\b|(?<!\b(?:size|length|depth|page|rows?|results?|characters?|tokens?|lines?|bytes?|files?|memory|recursion)\s)\blimit (?:is )?exceeded\b/i

function classifyMcpToolError(error: unknown, blocks: string[] = []) {
  const fields = mcpErrorFields(error)
  const candidates = [fields?.detail, fields?.message, typeof error === "string" ? error : undefined, ...blocks]
  const signals = candidates.filter((candidate): candidate is string => typeof candidate === "string")
    .map(candidate => candidate.trimStart())
  const statuses = signals.map(mcpSignalStatus)
  const status = typeof fields?.status === "number" && Number.isInteger(fields.status) && fields.status >= 400 && fields.status <= 599
    ? fields.status : statuses.find(Boolean)
  const matches = (pattern: RegExp) => signals.some(signal => pattern.test(signal))
  const parseError = signals.map(signal => signal.split(/[\r\n\u2028\u2029]/, 1)[0]).find(isMcpArgumentParseFailure)
  const code = typeof fields?.code === "string" && Object.hasOwn(mcpToolCauses, fields.code) ? fields.code as McpToolCode
    : fields?.code === -32601 ? "tool_unavailable"
    : status !== undefined ? mcpToolHttpErrorCode(status)
    : fields?.code === -32602 && matches(/\bTool [\w.-]{1,128} not found\b/i) ? "tool_unavailable"
    : fields?.code === -32602 || parseError ||
      matches(/^(?:Error:\s*)?query parse error\b|\b(?:invalid (?:arguments?|parameters?|input)|validation (?:error|failed|failure|issues)|failed validation|unexpected additional propert(?:y|ies))\b/im) ? "invalid_arguments"
    : matches(/\bresponse(?: body)? exceeds (?:the )?maximum size\b/i) ? "response_too_large"
    : matches(/\b(?:requires authori[sz]ation|protected by organization SAML enforcement)\b/i) ? "upstream_auth"
    : matches(/\b(?:permission (?:denied|refused)|access denied|not authori[sz]ed|forbidden)\b/i) ? "permission_denied"
    : fields?.code === -32001 || matches(mcpTimeoutSignal) ? "upstream_timeout"
    : matches(/\b(?:aborted|cancelled|canceled|AbortError)\b/i) ? "cancelled"
    : matches(/\b(?:original requester must start a fresh turn|credential_handoff_required)\b/i) ? "credential_handoff_required"
    : matches(/\b(?:not found|missing upload|upload (?:is )?missing)\b/i) ? "not_found"
    : matches(mcpRateLimitSignal) ? "rate_limited"
    : matches(/\b(?:network error|fetch failed|failed to connect|connection (?:error|refused|reset|closed|failed)|ECONN[A-Z]+|ENOTFOUND|EAI_AGAIN)\b/i) ? "upstream_connection_error"
    : "tool_failed"
  const detail = code === "invalid_arguments" && parseError && /\bfailed to parse filter_json:/i.test(parseError)
    ? "Invalid filter JSON in filter_json."
    : code === "upstream_auth" ? undefined : safeMcpErrorDetail(fields?.detail) ??
      safeMcpErrorDetail(status === undefined ? undefined : signals[statuses.indexOf(status)]) ??
      signals.map(safeMcpErrorDetail).find(Boolean) ??
      (code === "invalid_arguments" ? signals.map(invalidArgumentsDetail).find(Boolean) : undefined)
  const retryAfter = code === "rate_limited" ? signals.map(mcpRetryAfterSeconds).find(Boolean) : undefined
  return { code, status, detail, retryAfter }
}

// A rejection worded as a chain, such as "filter_json failed validation:
// Invalid attribute for issue property number", names what to change. It is
// kept only when every link is safe on its own, so a quoted body never leaks,
// and never when the line labels a credential such as "password: ...".
function invalidArgumentsDetail(signal: string) {
  const line = signal.split(/[\r\n\u2028\u2029]/, 1)[0].replace(/^failed to [a-z ]{1,60}:\s*/i, "")
  if (mcpCredentialMarker.test(line)) return
  const names = line
    .replace(/\[((?:"[A-Za-z_]\w{0,63}"(?:,\s*)?){1,5})\]/g, (_list, names: string) => names.replace(/"/g, ""))
  const links = names.split(/:\s+/, 5).map(link => safeMcpErrorDetail(link))
  if (links.length < 2 || links.some(link => !link)) return
  return safeMcpErrorDetail(links.join(". "))
}

type McpToolFailure = { code: McpToolCode; status?: number; detail?: string; retryAfter?: number }

function mcpToolHttpFailure(response: Response): McpToolFailure {
  const header = response.status === 429 ? response.headers.get("retry-after") : null
  // Retry-After is whole seconds or an HTTP date.
  const seconds = header === null ? NaN : /^\s*\d{1,5}\s*$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000
  return {
    code: mcpToolHttpErrorCode(response.status), status: response.status,
    ...(seconds >= 0 && { retryAfter: Math.min(Math.max(Math.ceil(seconds), 1), 3600) }),
  }
}

function mcpToolError(message: unknown, id: string | number): McpToolFailure | undefined {
  if (!message || typeof message !== "object") return
  const envelope = message as { jsonrpc?: unknown; id?: unknown; error?: unknown; result?: {
    isError?: unknown; content?: unknown; structuredContent?: { error?: unknown }
  } }
  if (envelope.jsonrpc !== "2.0" || envelope.id !== id) return
  if (envelope.error !== undefined) return classifyMcpToolError(envelope.error)
  if (envelope.result?.isError !== true) return
  const content = envelope.result.content
  const blocks: string[] = Array.isArray(content) ? content.slice(0, 64)
    .flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : []) : []
  const error = envelope.result.structuredContent?.error ?? blocks
    .map(text => (parseMcpJson(text) as { error?: unknown } | undefined)?.error).find(value => value != null)
  return classifyMcpToolError(error, blocks)
}

async function inspectMcpToolReply(source: Readable, id: string | number) {
  const chunks: Buffer[] = []
  let bytes = 0
  const iterator = source[Symbol.asyncIterator]()
  try {
    for (;;) {
      const { done, value } = await iterator.next()
      if (done) {
        const failure = mcpToolError(parseMcpJson(Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "")), id)
        if (failure) {
          source.destroy()
          return { failure }
        }
        break
      }
      const chunk = value as Buffer
      chunks.push(chunk)
      bytes += chunk.length
      if (bytes > GATEWAY_REQUEST_BYTES) break
    }
  } catch (error) {
    source.destroy()
    throw error
  }
  // Replay the untouched prefix, then resume the original stream.
  return { source: Readable.from((async function* () {
    try {
      yield* chunks
      for (;;) {
        const { done, value } = await iterator.next()
        if (done) break
        yield value
      }
    } finally {
      source.destroy()
    }
  })(), { objectMode: false }) }
}

function rewriteMcpToolEvents(source: Readable, id: string | number, rewrite: (failure: McpToolFailure) => Promise<object>) {
  async function* events() {
    let pending = ""
    let record: string[] = []
    let recordSize = 0
    let failure: ReturnType<typeof mcpToolError>
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
    const parser = createParser({ onEvent: event => { failure = mcpToolError(parseMcpJson(event.data), id) } })
    const linePattern = /([^\r\n]*)(\r\n|\n|\r(?!$))/y
    const finalLinePattern = /([^\r\n]*)(\r\n|\n|\r)/y
    const dataField = /^(?:\uFEFF)?data(?=[:\r\n])/
    const iterator = source[Symbol.asyncIterator]()
    try {
      for (;;) {
        const chunk = await iterator.next()
        pending += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true })
        const lines = chunk.done ? finalLinePattern : linePattern
        lines.lastIndex = 0
        let offset = 0
        for (let match = lines.exec(pending); match; match = lines.exec(pending)) {
          const [raw, line, ending] = match
          offset = lines.lastIndex
          if (!record.length && !dataField.test(raw)) {
            yield raw
            continue
          }
          record.push(raw)
          recordSize += raw.length
          if (recordSize > GATEWAY_REQUEST_BYTES) break
          if (line) continue
          failure = undefined
          parser.feed(record.join("").replace(/\r\n?/g, "\n"))
          if (failure) {
            const payload = "data: " + JSON.stringify(await rewrite(failure)) + ending
            const data = record.findIndex(field => dataField.test(field))
            for (const [index, field] of record.entries()) {
              if (index === data) yield payload
              else if (!dataField.test(field)) yield field
            }
          } else yield record.join("")
          record = []
          recordSize = 0
        }
        pending = pending.slice(offset)
        if (recordSize + pending.length > GATEWAY_REQUEST_BYTES || chunk.done) {
          yield* record
          if (pending) yield pending
          if (chunk.done) break
          for (;;) {
            const next = await iterator.next()
            if (next.done) {
              const tail = decoder.decode()
              if (tail) yield tail
              break
            }
            yield decoder.decode(next.value, { stream: true })
          }
          break
        }
      }
    } finally {
      source.destroy()
    }
  }
  const stream = Readable.from(events(), { objectMode: false })
  stream.once("close", () => source.destroy())
  return stream
}

function mcpConnectionErrorCode(error: unknown) {
  const timeout = /^(?:ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/
  const connection = /^(?:ECONN(?:RESET|REFUSED|ABORTED)|EHOSTUNREACH|ENET(?:UNREACH|DOWN|RESET)|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_SOCKET)$/
  for (let depth = 0; depth < 5 && error instanceof Error; depth++, error = error.cause) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return "upstream_timeout"
    }
    if ("code" in error && typeof error.code === "string") {
      if (timeout.test(error.code)) return "upstream_timeout"
      if (connection.test(error.code)) return "upstream_connection_error"
    }
  }
}

// A stalled or dropped `initialize` fails every tool call the harness queued
// behind it, and harnesses do not retry the handshake. A healthy handshake
// answers in a second or two, so each attempt gets 10 seconds for headers and
// body: two attempts still finish inside the 30 seconds MCP clients commonly
// allow for startup. A session-less `initialize` has no side effect to repeat.
const MCP_INITIALIZE_TIMEOUT_MS = 10_000
const MCP_INITIALIZE_ATTEMPTS = 2
const mcpRetryableStatus = (status: number) => status === 502 || status === 503 || status === 504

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
class GatewayIdleTimeout extends Error {
  constructor() { super("The upstream model request timed out waiting for data.") }
}

function sseError(message: string, type: string) {
  return `event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message } })}\n\n`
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
  return path === "/mcp" || path === adminMcpPath ? "run-mcp" : "run"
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
  // Reasoning models can think for minutes before the first streamed token,
  // so the idle bound tolerates long silence while keepalive comments hold
  // the client connection open.
  const configuredTimeout = Number(process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS)
  const idleTimeoutMs = Number.isInteger(configuredTimeout) && configuredTimeout > 0 && configuredTimeout <= 2 ** 31 - 1
    ? configuredTimeout : 600_000
  // Intermediaries such as load balancers often drop connections idle for 60
  // seconds, so comment every streaming wait well inside that. Zero disables.
  const configuredKeepAlive = Number(process.env.MOYAI_GATEWAY_KEEPALIVE_MS)
  const keepAliveMs = Number.isInteger(configuredKeepAlive) && configuredKeepAlive >= 0 && configuredKeepAlive <= 2 ** 31 - 1
    ? configuredKeepAlive : 15_000
  const configuredInitialize = Number(process.env.MOYAI_GATEWAY_MCP_INITIALIZE_TIMEOUT_MS)
  const initializeTimeoutMs = Number.isInteger(configuredInitialize) && configuredInitialize > 0 && configuredInitialize <= 2 ** 31 - 1
    ? configuredInitialize : MCP_INITIALIZE_TIMEOUT_MS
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
    scripts.removeContentTypeParser("text/plain")
    scripts.addContentTypeParser<Buffer>("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body))
    register(scripts, "/v1/models", true)
    register(scripts, "/*", true)
  })
  for (const path of ["/v1/models", "/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/messages/count_tokens", "/mcp", adminMcpPath, skillsPath, managementPath, imagesPath, geminiPath]) {
    register(app, path, false)
  }

  function register(routes: FastifyInstance, registered: string, script: boolean) {
    const route = script ? `/scripts${registered}` : registered
    const catalog = registered === "/v1/models"
    const adminMcp = registered === adminMcpPath
    const mcp = registered === "/mcp" || adminMcp
    const gemini = registered === geminiPath
    const modelRelay = !mcp && route !== managementPath && route !== skillsPath && route !== imagesPath
    const earlyTraceParent = modelRelay && !catalog
    routes.route({
      method: mcp ? ["POST", "DELETE"] : catalog ? "GET" : script ? ["GET", "POST", "PUT", "PATCH", "DELETE"] : "POST",
      url: `/api/internal/gateway${route}`,
      bodyLimit: GATEWAY_REQUEST_BYTES,
      config: { earlyTraceParent },
      // Fastify's body-limit rejection otherwise leaves no trace of which
      // component refused the request or at what limit.
      errorHandler(error, _request, reply) {
        if ((error as { code?: string }).code === "FST_ERR_CTP_BODY_TOO_LARGE") {
          getActiveRecordingSpan()?.setAttributes({
            "moyai.gateway.rejection_reason": "request_too_large",
            "moyai.gateway.request_byte_limit": GATEWAY_REQUEST_BYTES,
          })
          const message = `The request body exceeds the Moyai relay limit of ${GATEWAY_REQUEST_BYTES} bytes. Reduce the request size; repeating the same call cannot succeed.`
          const payload = { type: "request_too_large", message }
          return reply.code(413).send(registered.startsWith("/v1/messages") ? { type: "error", error: payload } : { error: payload })
        }
        return reply.send(error)
      },
      async handler(request, reply) {
        let path = registered
        let search = ""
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
          getActiveRecordingSpan()?.setAttribute("moyai.gateway.rejection_reason", reason)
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
        // Automation and delegated bot task runs record their creator as the
        // initiator but relay models with the service credential.
        const taskPrincipal = automation || run.initiatorSource === "delegation"
        const grantPrincipal = taskPrincipal && access.service ? run.initiatorUserId ?? null : principal
        if ((run.initiatorUserId ?? null) !== grantPrincipal) return refuseInactive("user_mismatch")
        if (run.writerEpoch !== session.writerEpoch) return refuseInactive("writer_epoch_mismatch")
        if (run.sandboxId !== session.sandboxId) return refuseInactive("sandbox_mismatch")
        if ((access.service && (script || mcp || path === managementPath || path === skillsPath || path === imagesPath)) ||
          !await activeCredentialGrant(store, {
            runId: run.id, sessionId: session.id, userId: grantPrincipal, writerEpoch: run.writerEpoch, sandboxId: run.sandboxId, expires,
          }, { creatorOptional: true })) return refuseInactive("grant_inactive")
        if (adminMcp && (!access.adminMcp || !adminMcpSession(run, session) || !await gateway.adminMcpEnabled())) {
          return refuseInactive("admin_mcp_disabled")
        }
        const inlineMcp = modelRelay && hasInlineMcp(request.body)
        if ((access.service || run.initiatorSource === "connector") && inlineMcp) return refuseInactive("service_inline_mcp")
        if (session.unpersonalized && inlineMcp) return reply.code(403).send({ error: "Connectors are off in this unpersonalized chat." })
        // Every creator credential an automation holds is rechecked against the
        // stored automation, creator and team on each request.
        if (automation && !access.service) {
          const creator = await automationCreator(store, run, session)
          if (!creator || (mcp ? !access.task || access.teamId === undefined || creator.teamId !== access.teamId
            : access.teamId !== undefined && creator.teamId !== access.teamId)) return refuseInactive("automation_access")
        }
        // A marked delegated child holds creator-backed credentials the same
        // way, and its grant passed with creatorOptional above, so the stored
        // automation and creator are rechecked here on each request: deleting
        // the automation ends the child's gateway access mid-run.
        if (!automation && !access.service && await revokedDelegatedAutomation(store, run, session)) {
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
        if (script && !catalog) {
          const target = scriptTarget(request.url)
          if (!target) return reply.code(403).send({ error: "Moyai scripts can only call inference routes on the gateway." })
          path = target.path
          search = target.search
        }
        const requested = script && !catalog ? await scriptInput(request.body, request.headers["content-type"]) : undefined
        if (script && !catalog && (!requested || [...new URLSearchParams(search).keys()].some(reservedParameter))) {
          return reply.code(400).send({ error: "Supply at most one model and inference parameters only." })
        }
        // Provider passthroughs name models their own way, and some routes, such as
        // a video's status, name none. LiteLLM authorizes those itself.
        const direct = script && !catalog && (!requested?.model || !path.startsWith("/v1/"))
        const modelId = requested?.model ?? run.modelId

        // A script's path is whatever it asked for, so only the registered route selects an internal handler.
        if (route === managementPath) {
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

        if (route === skillsPath) {
          reply.header("cache-control", "private, no-store")
          const input = skillRequest.parse(request.body)
          if (input.action === "search") {
            return gateway.skills.list(access.userId, input.query, input.offset, access.revision)
          }
          const archive = await gateway.skills.archive(access, input.skill)
          recordGatewayUse(store, "skills")
          return reply.type("application/zip").send(archive)
        }

        // Prefer the active HTTP server context (already parented to incoming traceparent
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
        if (!adminMcp && access.perUser && !access.connectorId && rpc?.method === "tools/list") {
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
        const attributes = {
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
        }
        const relayStartedAt = performance.timeOrigin + performance.now()
        const relayParent = earlyTraceParent ? startEarlyParent(spanName, attributes, parentCtx) : parentCtx
        const relaySpan = getTracer().startSpan(spanName, { kind: SpanKind.CLIENT, attributes }, relayParent)
        const relayCtx = earlyTraceParent ? earlyParentContext(relayParent, relaySpan) : trace.setSpan(relayParent, relaySpan)
        const abort = new AbortController()
        let firstTokenSpan: Span | undefined
        let firstTextSpan: Span | undefined
        const endFirstText = (outcome: "text" | "stream_end" | "error", receivedAt?: number) => {
          if (!firstTextSpan) return
          firstTextSpan.setAttribute("moyai.gateway.first_text.outcome", outcome)
          if (outcome === "error") firstTextSpan.setStatus({ code: SpanStatusCode.ERROR })
          firstTextSpan.end(receivedAt)
          firstTextSpan = undefined
        }
        const endFirstToken = (status: SpanStatusCode, kind?: string, receivedAt?: number) => {
          if (!firstTokenSpan) return
          abort.signal.removeEventListener("abort", abortFirstToken)
          if (kind) firstTokenSpan.setAttribute("moyai.first_token.kind", kind)
          firstTokenSpan.setStatus({ code: status })
          firstTokenSpan.end(receivedAt)
          firstTokenSpan = undefined
        }
        const abortFirstToken = () => endFirstToken(SpanStatusCode.ERROR)
        const onFirstToken = (kind: string, receivedAt: number) => {
          if (firstTokenSpan && !script) recordRunTiming(store, run, "model", kind, receivedAt, relayCtx)
          endFirstToken(SpanStatusCode.OK, kind, receivedAt)
        }
        let spanEnded = false
        const endSpan = (err?: unknown) => {
          if (spanEnded) return
          spanEnded = true
          endFirstToken(err ? SpanStatusCode.ERROR : SpanStatusCode.OK)
          endFirstText(err || abort.signal.aborted ? "error" : "stream_end")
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
        const armIdleTimeout = () => setTimeout(() => abort.abort(new GatewayIdleTimeout()), idleTimeoutMs)
        const idleError = () => abort.signal.reason instanceof GatewayIdleTimeout ? abort.signal.reason : undefined
        const streamRequested = requested?.input instanceof FormData
          ? requested.input.get("stream") === "true"
          : (request.body as { stream?: unknown } | undefined)?.stream === true
        const streamingModel = modelRelay && (gemini || streamRequested)
        const onUpstreamRequest = streamingModel ? () => {
          abort.signal.throwIfAborted()
          const timer = armIdleTimeout()
          return { signal: abort.signal, finish: () => clearTimeout(timer) }
        } : undefined
        // SSE comments keep the adapter, the runner's inactivity watchdog and
        // every intermediary's idle timeout alive without fabricating any
        // model output.
        const writeComment = (comment: string) => {
          if (!streamingModel || reply.raw.destroyed) return
          if (!reply.raw.headersSent) {
            reply.hijack()
            reply.raw.writeHead(200, {
              "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no",
            })
          }
          reply.raw.write(`: ${comment}\n\n`)
        }
        const keepAlive = () => writeComment("waiting for sign-in")
        // Comments are only safe between upstream chunks, so the keepalive
        // runs while waiting for the first byte and stops once data flows.
        // Script passthroughs can answer a stream=true request with plain
        // JSON, so only the registered model routes, which always stream
        // SSE on success, are kept alive this way.
        let keepAliveTimer: NodeJS.Timeout | undefined
        const stopKeepAlive = () => {
          clearInterval(keepAliveTimer)
          keepAliveTimer = undefined
        }
        const startKeepAlive = () => {
          if (!streamingModel || script || !keepAliveMs || keepAliveTimer) return
          keepAliveTimer = setInterval(() => {
            if (abort.signal.aborted || reply.raw.destroyed) return stopKeepAlive()
            writeComment("keepalive")
          }, keepAliveMs)
        }
        const streamError = (message: string, type = "api_error") => {
          reply.raw.end(sseError(message, type))
          return reply
        }
        const mcpAuthFailure = (failure: GatewayMcpAuthFailure) => reply.code(401).header("cache-control", "no-store")
          .header(GATEWAY_MCP_ERROR_HEADER, failure.code).send(failure)
        const mcpToolCallId = rpc?.method === "tools/call" && !isArtifactTool(rpc.params?.name) ? rpc.id : undefined
        const mcpToolFailurePayload = ({ code, status, detail, retryAfter }: McpToolFailure) => {
          const message = code === "rate_limited" ? mcpRateLimitMessage(detail, retryAfter) : detail ?? mcpToolCauses[code]
          relaySpan.setAttributes({
            "moyai.tool.error.type": "mcp." + code,
            "moyai.tool.error.detail": message,
          })
          relaySpan.setStatus({ code: SpanStatusCode.ERROR, message: "mcp." + code })
          endSpan()
          return {
            jsonrpc: "2.0", id: mcpToolCallId, result: { isError: true, content: [{
              type: "text", text: JSON.stringify({ error: {
                code, status, message, retryable: mcpToolRetryable(code, status),
                ...(retryAfter !== undefined && { retry_after_seconds: retryAfter }),
              } }),
            }] },
          }
        }
        const mcpToolFailure = (failure: McpToolFailure) =>
          reply.code(200).header("cache-control", "no-store").send(mcpToolFailurePayload(failure))
        let redispatch: ((signal: AbortSignal) => Promise<Response>) | undefined
        let readOnlyScope: string | undefined
        let rateLimitRetries = 0
        // Returns the retried call's JSON-RPC reply, or the failure to report.
        const retryRateLimited = async (failure: McpToolFailure): Promise<{ failure: McpToolFailure } | { message: object }> => {
          const tool = rpc?.params?.name
          while (failure.code === "rate_limited" && redispatch && mcpToolCallId !== undefined &&
              rateLimitRetries < MCP_RATE_LIMIT_RETRIES && typeof tool === "string" && readOnlyScope !== undefined &&
              readOnlyTools.get(readOnlyScope)?.get(tool)) {
            const wait = failure.retryAfter === undefined ? 1000 * 2 ** rateLimitRetries : failure.retryAfter * 1000
            if (wait > MCP_RATE_LIMIT_MAX_WAIT_MS) break
            // Jitter keeps calls that were limited together from retrying together.
            try { await sleep(wait + Math.random() * 250, undefined, { signal: abort.signal }) } catch { break }
            relaySpan.setAttribute("moyai.gateway.mcp_rate_limit_retries", ++rateLimitRetries)
            let retried: Response
            try {
              retried = await redispatch(abort.signal)
            } catch (error) {
              const code = abort.signal.aborted ? undefined : mcpConnectionErrorCode(error)
              if (!code) throw error
              return { failure: { code } }
            }
            relaySpan.setAttribute("http.response.status_code", retried.status)
            if (!retried.ok) {
              void retried.body?.cancel().catch(() => {})
              // A 404 can also mean the upstream MCP session expired. The limit
              // is reported, and the caller's next call gets that 404 itself.
              if (retried.status === 404 && request.headers["mcp-session-id"] !== undefined) break
              failure = mcpToolHttpFailure(retried)
              continue
            }
            let message: object
            try {
              message = await jsonRpcReply(retried, mcpToolCallId)
            } catch {
              return { failure: { code: "upstream_error" } }
            }
            const next = mcpToolError(message, mcpToolCallId)
            if (!next) return { message }
            failure = next
          }
          return { failure }
        }
        const mcpToolOutcome = async (failure: McpToolFailure) => {
          const outcome = await retryRateLimited(failure)
          return "message" in outcome ? outcome.message : mcpToolFailurePayload(outcome.failure)
        }
        const sendMcpToolOutcome = async (failure: McpToolFailure) => {
          const payload = await mcpToolOutcome(failure)
          if (!spanEnded) relaySpan.setStatus({ code: SpanStatusCode.OK })
          endSpan()
          return reply.code(200).header("cache-control", "no-store").send(payload)
        }
        const mcpFailure = (status: number, code: string | undefined, cause: string, retryable: boolean) => {
          relaySpan.setAttribute("http.response.status_code", status)
          relaySpan.setStatus({ code: SpanStatusCode.ERROR, message: cause })
          endSpan()
          return reply.code(status).header("cache-control", "no-store").send({
            error: `LiteLLM could not complete this MCP request. (${cause})`,
            code,
            status,
            ...(retryable && { retryable }),
          })
        }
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
          const purpose = adminMcp ? `admin-mcp-session:${run.id}` : `mcp-session:${run.id}`
          if (mcp && (closing || mcpSession !== undefined)) {
            const id = typeof mcpSession === "string" && login.open<{ id: string }>(purpose, mcpSession)?.id
            if (!id) {
              relaySpan.setAttribute("http.response.status_code", 404)
              endSpan()
              return reply.code(404).send({ error: "Unknown MCP session." })
            }
            headers.set("mcp-session-id", id)
          }
          if (!closing && !direct && (!request.body || typeof request.body !== "object" || Array.isArray(request.body))) {
            relaySpan.setAttribute("http.response.status_code", 400)
            endSpan()
            return reply.code(400).send({ error: mcp ? "Expected an MCP request." : "Expected a model request." })
          }
          const sendModel = (revision: string, checkOwner: () => Promise<void>) => context.with(relayCtx, async () => {
            if (direct) {
              await checkOwner()
              await checkScriptTeam()
              abort.signal.throwIfAborted()
              const input = requested?.input
              const binary = Buffer.isBuffer(input)
              const type = binary ? request.headers["content-type"] : input && !(input instanceof FormData) ? "application/json" : undefined
              if (type) headers.set("content-type", type)
              return login.scriptRequest(access.userId, path + search, {
                method: request.method, headers, signal: abort.signal,
                body: binary ? new Uint8Array(input) : input instanceof FormData ? input : input && JSON.stringify(input),
              }, revision, onUpstreamRequest)
            }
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
            const init = { method: script ? request.method : "POST", headers, body, signal: abort.signal }
            if (path !== "/v1/messages/count_tokens") {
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
            }
            try {
              const result = await (access.service
                ? withUpstreamRequest(signal => gateway.serviceModelRequest(upstream, { ...init, signal }), init.signal, onUpstreamRequest)
                : script ? login.scriptRequest(access.userId, path + search, init, revision, onUpstreamRequest)
                : login.request(access.userId, upstream, init, revision, onUpstreamRequest))
              if (!result.ok) endFirstToken(SpanStatusCode.ERROR)
              return result
            } catch (error) {
              endFirstToken(SpanStatusCode.ERROR)
              throw error
            }
          })
          startKeepAlive()
          let response: Response
          let toolListKey: string | undefined
          let closeNewSession: (() => void) | undefined
          let initialized: Awaited<ReturnType<typeof jsonRpcReply>> | undefined
          let retriedInitialize = false
          if (mcp) {
            if (!closing) {
              abort.signal.throwIfAborted()
              headers.set("content-type", "application/json")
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
            const replayScope = !adminMcp && !closing && rpc?.method === "tools/list" && rpc.id !== undefined &&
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
            const sendMcp = adminMcp || access.perUser ? login.connectorRequest.bind(login)
              : access.connectorId ? login.exchange.bind(login) : login.request.bind(login)
            const dispatch = (signal: AbortSignal) => context.with(relayCtx, async () =>
              sendMcp(access.userId, path, {
                method: request.method, headers, body: closing ? undefined : JSON.stringify(request.body), signal,
              }, revision))
            redispatch = dispatch
            readOnlyScope = JSON.stringify([access.userId, path, headers.get("x-mcp-servers")])
            const closeUpstreamSession = (id: string) => {
              const sessionHeaders = new Headers(headers)
              sessionHeaders.set("mcp-session-id", id)
              void sendMcp(access.userId, path, {
                method: "DELETE", headers: sessionHeaders, signal: AbortSignal.timeout(4000),
              }, revision).then(response => response.body?.cancel()).catch(() => {})
            }
            // Only a handshake that is not yet bound to a session is repeated:
            // tools/call is not idempotent and session requests carry state.
            const handshakeId = !closing && rpc?.method === "initialize" && mcpSession === undefined ? rpc.id : undefined
            if (handshakeId !== undefined) {
              for (let attempt = 1; ; attempt++) {
                const last = attempt === MCP_INITIALIZE_ATTEMPTS
                const expiry = new AbortController()
                const timer = setTimeout(() => expiry.abort(new DOMException("The MCP handshake timed out.", "TimeoutError")),
                  initializeTimeoutMs)
                const deadline = AbortSignal.any([abort.signal, expiry.signal])
                // The caller may already be gone, in which case no abort event follows.
                const expired = new Promise<never>((_resolve, reject) => deadline.aborted ? reject(deadline.reason)
                  : deadline.addEventListener("abort", () => reject(deadline.reason), { once: true }))
                expired.catch(() => {})
                // An abandoned attempt may already have opened a session.
                const discard = (stale?: Response) => {
                  const id = stale?.headers.get("mcp-session-id")
                  if (id) closeUpstreamSession(id)
                  void stale?.body?.cancel().catch(() => {})
                }
                let candidate: Response | undefined
                let failure: { error: unknown; code?: string } | undefined
                try {
                  // Work ahead of the request, such as a credential refresh,
                  // does not take the signal, so the wait itself is bounded.
                  const pending = dispatch(deadline)
                  pending.then(late => { if (failure) discard(late) }, () => {})
                  candidate = await Promise.race([pending, expired])
                  if (candidate.ok) {
                    // The reply is buffered up to its JSON-RPC response so the
                    // deadline also covers a body that stalls after headers.
                    const reading = candidate.body ? jsonRpcReply(candidate, handshakeId)
                      : Promise.reject(new Error("Missing gateway MCP response."))
                    reading.catch(() => {})
                    initialized = await Promise.race([reading, expired])
                  }
                } catch (error) {
                  // Past the headers, any failure is a dropped or unusable reply.
                  // A caller that disconnected is never retried.
                  failure = { error, code: abort.signal.aborted ? undefined
                    : mcpConnectionErrorCode(error) ?? (candidate ? "upstream_connection_error" : undefined) }
                } finally {
                  clearTimeout(timer)
                }
                if (candidate && !failure && (last || !mcpRetryableStatus(candidate.status))) {
                  // A failed reply is never forwarded with its session, so the
                  // caller could not close one it opened.
                  const unusable = candidate.ok ? null : candidate.headers.get("mcp-session-id")
                  if (unusable) closeUpstreamSession(unusable)
                  response = candidate
                  break
                }
                discard(candidate)
                const code = failure ? failure.code : mcpHttpErrorCode(candidate!.status)
                if (failure && !code) throw failure.error
                if (failure && last) return mcpFailure(code === "upstream_timeout" ? 504 : 502, code, code!, true)
                retriedInitialize = true
                relaySpan.setAttribute("moyai.gateway.mcp_initialize_retry",
                  failure ? code! : `HTTP ${candidate!.status}: ${code}`)
              }
            } else {
              try {
                // Give MCP DELETE a bounded chance to finish even after disconnect.
                response = await dispatch(closing ? AbortSignal.timeout(4000) : abort.signal)
              } catch (err) {
                const code = mcpToolCallId !== undefined && !abort.signal.aborted ? mcpConnectionErrorCode(err) : undefined
                if (code) return mcpToolFailure({ code })
                throw err
              }
            }
            const newSessionId = response.headers.get("mcp-session-id")
            if (rpc?.method === "tools/list" && mcpSession === undefined && newSessionId) {
              closeNewSession = () => {
                closeNewSession = undefined
                closeUpstreamSession(newSessionId)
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
          // Which upstream credential path served the call, and the gateway's
          // own request id, so a relay error links to the serving gateway pod.
          relaySpan.setAttribute("moyai.gateway.upstream_selection",
            access.service ? "service" : script ? "script"
            : mcp && access.perUser ? "connector" : mcp && access.connectorId ? "exchange" : "login")
          const upstreamRequestId = response.headers.get("x-litellm-call-id") ?? response.headers.get("x-request-id")
          if (upstreamRequestId && /^[\w.-]{1,128}$/.test(upstreamRequestId)) {
            relaySpan.setAttribute("moyai.gateway.upstream_request_id", upstreamRequestId)
          }
          const mcpErrorCode = mcp ? mcpHttpErrorCode(response.status) : undefined
          // A 404 can also mean the upstream MCP session expired.
          if (mcpToolCallId !== undefined && response.status >= 400 && response.status <= 599 &&
            !(response.status === 404 && mcpSession !== undefined)) {
            void response.body?.cancel().catch(() => {})
            return sendMcpToolOutcome(mcpToolHttpFailure(response))
          }
          if (!response.ok || (!mcp && !script && !response.body)) {
            stopKeepAlive()
            endFirstToken(SpanStatusCode.ERROR)
            if (mcp) {
              void response.body?.cancel().catch(() => {})
              const status = response.status
              const cause = mcpErrorCode ? `HTTP ${status}: ${mcpErrorCode}` : `HTTP ${status}`
              return mcpFailure(status, mcpErrorCode, cause, retriedInitialize && mcpRetryableStatus(status))
            }
            const timer = streamingModel ? armIdleTimeout() : undefined
            let rawError: string
            try {
              rawError = response.ok ? "" : await readGatewayErrorText(response.body)
              if (idleError()) abort.signal.throwIfAborted()
            } finally {
              clearTimeout(timer)
            }
            if (response.ok) await response.body?.cancel()
            const status = response.ok ? 502 : response.status
            const parsed = sanitizeGatewayError(rawError)
            const fallback = "LiteLLM could not complete this model request."
            const safeMessage = parsed.message || fallback
            console.error(
              `[moyai-gateway] model request failed (HTTP ${status}) run=${run.id} model=${direct ? "none" : modelId} path=${path}: ${safeMessage}`,
            )
            relaySpan.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${status}: ${safeMessage}` })
            endSpan()
            if (reply.raw.headersSent) return streamError(safeMessage)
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
          if (script) reply.code(response.status)
          if (mcp) {
            reply.code(response.status)
            const id = response.headers.get("mcp-session-id")
            if (id) {
              const sameSession = id === headers.get("mcp-session-id")
              reply.header("mcp-session-id", sameSession ? mcpSession : login.seal(purpose, { id }))
            }
          }
          if (!response.body) {
            stopKeepAlive()
            relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
            // A hijacked reply no longer ends through Fastify.
            if (reply.raw.headersSent) {
              reply.raw.end()
              return reply
            }
            return reply.send()
          }
          if (initialized) {
            relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
            return reply.send(initialized)
          }
          if (access.perUser && rpc?.method === "tools/call" && rpc.id !== undefined &&
            (rpc.params?.name === "litellm_publish_artifact" || rpc.params?.name === "litellm_publish_files")) {
            const message = await publishedArtifact(response, rpc.id, login.publicUrl, async artifactId => {
              await store.appendEvent(session.id, run.id, "gateway_artifact", { artifactId })
            })
            endSpan()
            return reply.send(message)
          }
          if (rpc?.method === "tools/list" && (manual || rpc.id !== undefined)) {
            const message = await selectedToolList(response, manual, rpc.id).catch(error => {
              if (closeNewSession) {
                closeNewSession()
                reply.removeHeader("mcp-session-id")
              }
              throw error
            })
            if (!("error" in message)) recordReadOnlyTools(readOnlyScope!, message.result.tools)
            if (toolListKey && response.status === 200 && !response.headers.has("mcp-session-id") &&
                !("error" in message) && !("nextCursor" in message.result)) {
              storeToolList(toolListKey, message)
            }
            endSpan()
            return reply.send(message)
          }
          const contentType = response.headers.get("content-type") || "application/json"
          const isEventStream = contentType.split(";", 1)[0].trim().toLowerCase() === "text/event-stream"
          let source = Readable.fromWeb(response.body)
          if (mcpToolCallId !== undefined && response.status === 200) {
            if (isEventStream) {
              source = rewriteMcpToolEvents(source, mcpToolCallId, mcpToolOutcome)
            } else {
              const inspected = await inspectMcpToolReply(source, mcpToolCallId)
              if (inspected.failure) return sendMcpToolOutcome(inspected.failure)
              source = inspected.source
            }
          }
          if (streamingModel) {
            const upstream = source
            const chunks = upstream.iterator()
            const read = async () => {
              const timer = armIdleTimeout()
              try {
                const chunk = await chunks.next()
                abort.signal.throwIfAborted()
                return chunk
              } finally {
                clearTimeout(timer)
              }
            }
            const first = await read()
            stopKeepAlive()
            async function* relayChunks() {
              try {
                for (let chunk = first; !chunk.done; chunk = await read()) yield chunk.value
              } catch (err) {
                const timeout = idleError()
                if (!timeout || !isEventStream || !reply.raw.headersSent || reply.raw.destroyed) throw timeout ?? err
                endSpan(timeout)
                yield Buffer.from("\n\n" + sseError(timeout.message, "api_error"))
              } finally {
                upstream.destroy()
              }
            }
            source = Readable.from(relayChunks(), { objectMode: false })
            source.once("close", () => upstream.destroy())
          }
          let stream = source
          if (firstTokenSpan && path === "/v1/messages" && isEventStream) {
            firstTextSpan = getTracer().startSpan("moyai.gateway.first_text", {
              startTime: relayStartedAt,
              attributes: { "moyai.run_id": run.id },
            }, relayCtx)
            stream = observeAnthropicSse(source, relaySpan, onFirstToken, at => endFirstText("text", at))
          } else if (firstTokenSpan) {
            stream = observeFirstChunk(source, onFirstToken)
          }
          stream.once("end", () => {
            if (!spanEnded) relaySpan.setStatus({ code: SpanStatusCode.OK })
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
          stopKeepAlive()
          if (err instanceof ImageError) reply.header("x-moyai-image-error", err.reason)
          const failure = idleError() ?? (modelRelay && (err instanceof SignInRequired || err instanceof RenewalUnavailable) ? err : undefined)
          if (failure) {
            const status = failure instanceof GatewayIdleTimeout ? 504 : failure instanceof SignInRequired ? 401 : 503
            const type = status === 401 ? "authentication_error" : "api_error"
            if (!reply.raw.headersSent) relaySpan.setAttribute("http.response.status_code", status)
            endSpan(failure)
            if (reply.raw.destroyed) return reply
            if (reply.raw.headersSent) return streamError(failure.message, type)
            const error = { type, message: failure.message }
            return reply.code(status).send(path.startsWith("/v1/messages") ? { type: "error", error } : { error })
          }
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
