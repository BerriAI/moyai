import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { applyModelPolicy, GATEWAY_MCP_AUTH_EXPIRED, GATEWAY_MCP_CREDENTIAL_REJECTED, GATEWAY_MCP_ERROR_HEADER, GATEWAY_REQUEST_BYTES, isArtifactTool, type GatewayMcpAuthFailure, type ModelPolicy } from "@moyai/shared"
import type { McpServer } from "@agentclientprotocol/sdk/unstable"
import { createParser, type EventSourceParser } from "eventsource-parser"
import { Agent } from "undici"
import { BACKGROUND_WAIT_TRANSPORT_TIMEOUT_MS } from "./background-wait.js"
import { artifactHttpErrorClass, isShareArtifactTool, shareArtifactDenial, shareArtifactOutcome } from "./artifact-tool-errors.js"
import { failedTool } from "./tool-errors.js"

type HttpMcp = Extract<McpServer, { type: "http" }>
const relayPorts = new Set<number>()
export const isAcpRelayPort = (port: number) => relayPorts.has(port)
type Endpoint = { url: string; headers: Record<string, string> }
type Gateway = Endpoint & {
  scriptToken?: string
  codexCatalog?: boolean
  geminiModel?: string
  modelMetadata?: { selected: string; nonChat: string[]; policy?: ModelPolicy }
}
type Route = {
  initialize?: string
  initialized?: string
  localId?: string
}
type GatewayError = { status: number; message: string; type?: string }
type ActiveTurn = {
  gateway?: Gateway
  mcp: Map<string, Endpoint>
  sessions: Map<string, Promise<string | undefined>>
  abort: AbortController
  signal: AbortSignal
  traceHeaders: Record<string, string>
  onActivity?: () => void
  onModelRequest?: () => (() => void) | undefined
  discoveryOnly?: boolean
  blockedMcp?: Map<string, GatewayMcpAuthFailure>
  // Servers whose tools/list was answered or whose credential was refused, and a wake-up for whoever waits on them.
  mcpSettled?: Set<string>
  onMcpSettled?: () => void
  lastGatewayError?: GatewayError
  modelDenied?: GatewayError
  modelGate?: { holds: number; ready: AbortController }
}

// A 401 or 403 on a model invocation means the gateway credential cannot call
// the model at all (for example a Bedrock bedrock:InvokeModel denial). Nothing
// within the turn can change that, but harnesses treat these statuses as
// transient and retry, hammering the provider with requests that can only be
// denied again. After the first denial the relay answers later model calls
// itself with HTTP 400, which every harness treats as permanent. Catalog reads
// are exempt: a credential can be refused GET /models yet invoke its model.
const isPermanentModelDenial = (status: number) => status === 401 || status === 403

async function* tapStream(
  body: ReadableStream<Uint8Array>,
  onActivity: () => void,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of Readable.fromWeb(body)) {
    onActivity()
    yield chunk as Uint8Array
  }
}

function shareArtifactEvents(body: ReadableStream<Uint8Array>, id: string | number) {
  let parser: EventSourceParser
  const events = new TransformStream<string, string>({
    start(controller) {
      parser = createParser({
        maxBufferSize: GATEWAY_REQUEST_BYTES,
        onComment: text => controller.enqueue(`: ${text}\n`),
        onError: error => { if (error.type === "max-buffer-size-exceeded") controller.error(error) },
        onRetry: ms => controller.enqueue(`retry: ${ms}\n`),
        onEvent(event) {
          const fields = [
            ...(event.id === undefined ? [] : [`id: ${event.id}`]),
            ...(event.event === undefined ? [] : [`event: ${event.event}`]),
            ...shareArtifactOutcome(event.data, id).split("\n").map(line => `data: ${line}`),
          ]
          controller.enqueue(fields.join("\n") + "\n\n")
        },
      })
    },
    transform(chunk) { parser.feed(chunk) },
  })
  return body.pipeThrough(new TextDecoderStream()).pipeThrough(events).pipeThrough(new TextEncoderStream())
}

const MAX_RELAY_ERROR_BYTES = 16 * 1024
const MAX_RELAY_ERROR_CHARS = 300
export const ALL_DEPLOYMENTS_IN_COOLDOWN = "all_deployments_in_cooldown"
const cooldownMessage = "All deployments for selected model are in cooldown"
const waitDispatcher = new Agent({ headersTimeout: BACKGROUND_WAIT_TRANSPORT_TIMEOUT_MS })

function parseGatewayError(raw: string): { message: string; cooldown: boolean } {
  const trimmed = raw.trim()
  if (!trimmed) return { message: "", cooldown: false }
  let message = ""
  let type: unknown
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const err = parsed.error
    type = parsed.type
    if (err && typeof err === "object" && !Array.isArray(err)) {
      const details = err as Record<string, unknown>
      type = details.type ?? type
      if (typeof details.message === "string") message = details.message
    } else if (typeof err === "string") {
      message = err
    }
    if (!message && typeof parsed.message === "string") message = parsed.message
    else if (!message && typeof parsed.detail === "string") message = parsed.detail
  } catch {
    message = trimmed
  }
  const firstLine = message.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? ""
  const cleaned = firstLine.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()
  return {
    message: cleaned.length > MAX_RELAY_ERROR_CHARS ? `${cleaned.slice(0, MAX_RELAY_ERROR_CHARS - 1)}…` : cleaned,
    cooldown: type === ALL_DEPLOYMENTS_IN_COOLDOWN || message.includes(cooldownMessage),
  }
}

async function readErrorPrefix(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) return ""
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (bytes < MAX_RELAY_ERROR_BYTES) {
      const { value, done } = await reader.read()
      if (done) break
      const chunk = value.subarray(0, MAX_RELAY_ERROR_BYTES - bytes)
      chunks.push(chunk)
      bytes += chunk.byteLength
    }
  } catch {
    // The prefix may already identify a cooldown even if the upstream body was interrupted.
  } finally {
    void reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).toString("utf8")
}

function sendModelDenial(reply: ServerResponse, model: string, denied: GatewayError) {
  const error = {
    type: denied.type ?? "model_permission_denied",
    message: denied.type === ALL_DEPLOYMENTS_IN_COOLDOWN
      ? `${cooldownMessage} (HTTP ${denied.status}): ${denied.message}`
      : `Model request already failed with a permanent permission denial (HTTP ${denied.status}): ${denied.message}`,
  }
  reply.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" })
    .end(JSON.stringify(model === "messages" ? { type: "error", error } : { error }))
}

const modelPaths = new Map([
  ["models", "GET"],
  ["messages", "POST"],
  ["messages/count_tokens", "POST"],
  ["chat/completions", "POST"],
  ["responses", "POST"],
])
const forwardHeaders = [
  "accept", "content-type", "anthropic-version", "anthropic-beta", "openai-beta",
  "mcp-protocol-version", "mcp-method", "mcp-name",
] as const
const responseHeaders = ["content-type", "retry-after", "allow"] as const
const artifactUploadPath = "/public/artifact/upload"
const gatewayMcpPath = "/api/internal/gateway/mcp"
class McpAuthRejected extends Error {
  constructor(readonly failure: GatewayMcpAuthFailure) { super(failure.error) }
}

function mcpAuthFailure(endpoint: Endpoint, response: Response): GatewayMcpAuthFailure | undefined {
  if (response.status !== 401 || !(endpoint.url.endsWith(gatewayMcpPath) || endpoint.url.endsWith("/api/internal/gateway/admin/mcp"))) return
  const code = response.headers.get(GATEWAY_MCP_ERROR_HEADER)
  if (code === GATEWAY_MCP_AUTH_EXPIRED.code) return GATEWAY_MCP_AUTH_EXPIRED
  if (code === GATEWAY_MCP_CREDENTIAL_REJECTED.code) return GATEWAY_MCP_CREDENTIAL_REJECTED
}

function sendMcpAuthFailure(reply: ServerResponse, failure: GatewayMcpAuthFailure, method?: string, id?: unknown, artifact?: boolean, shareArtifact?: boolean) {
  const headers = { "content-type": "application/json", "cache-control": "no-store" }
  if (method === "tools/call" && (typeof id === "number" || typeof id === "string")) {
    // A tool failure is a result for the agent, not a broken MCP transport.
    // A sharing denial only a person can clear is a plain outcome, not an error.
    const denial = shareArtifact ? shareArtifactDenial(`artifact.${failure.code}`, failure.error) : undefined
    reply.writeHead(200, headers).end(JSON.stringify({
      jsonrpc: "2.0", id, result: denial ?? (artifact ? failedTool(`artifact.${failure.code}`, failure.error)
        : { isError: true, content: [{ type: "text", text: failure.error }] }),
    }))
  } else {
    reply.writeHead(401, { ...headers, [GATEWAY_MCP_ERROR_HEADER]: failure.code })
      .end(JSON.stringify(failure))
  }
}

function forwardedHeaders(request: IncomingMessage) {
  const headers = new Headers()
  for (const key of forwardHeaders) {
    const value = request.headers[key]
    if (typeof value === "string") headers.set(key, value)
  }
  return headers
}

async function requestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > GATEWAY_REQUEST_BYTES) throw new Error("Relay request too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export class AcpRelaySession {
  // This opaque loopback key lives as long as the ACP process. The actual
  // script grant is installed only for the active turn and never enters its env.
  readonly scriptKey = randomBytes(32).toString("base64url")
  private active?: ActiveTurn
  private cleanup?: Promise<void>
  private readonly routes = new Map<string, Route>()

  constructor(readonly url: string, private readonly remove: () => void) {}

  get gatewayUrl(): string { return this.url + "/gateway/v1" }

  artifactUploadTarget(): string | undefined {
    const turn = this.active
    const url = turn && !turn.discoveryOnly && !turn.signal.aborted ? turn.mcp.get("litellm")?.url : undefined
    if (url?.endsWith(gatewayMcpPath)) return url.slice(0, -"/mcp".length) + artifactUploadPath
  }

  localMcp(servers: HttpMcp[]): McpServer[] {
    return servers.map(server => ({ ...server, url: this.url + "/mcp/" + server.name, headers: [] }))
  }

  begin(
    gateway: Gateway | undefined,
    servers: HttpMcp[],
    traceHeaders: Record<string, string>,
    signal: AbortSignal,
    onActivity?: () => void,
    discoveryOnly?: boolean,
    onModelRequest?: () => (() => void) | undefined,
  ): void {
    const abort = new AbortController()
    this.active = {
      gateway, mcp: new Map(servers.map(server => [server.name, {
        url: server.url, headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      }])), sessions: new Map(), traceHeaders, onActivity, onModelRequest, discoveryOnly, abort, signal: AbortSignal.any([abort.signal, signal]),
    }
  }

  // Waits until the harness has listed the tools of every named server this turn, or the
  // server's credential was refused, for at most ms. A harness that connects its servers after
  // the session starts would otherwise take the first prompt before their tools exist.
  async mcpListed(names: string[], ms: number, signal: AbortSignal): Promise<void> {
    const turn = this.active
    if (!turn) return
    const stop = AbortSignal.any([AbortSignal.timeout(Math.ceil(ms)), signal, turn.signal])
    while (!stop.aborted && names.some(name => !turn.mcpSettled?.has(name))) {
      await new Promise<void>(resolve => {
        turn.onMcpSettled = resolve
        stop.addEventListener("abort", () => resolve(), { once: true })
      })
    }
  }

  setTraceHeaders(headers: Record<string, string>): void {
    if (this.active) this.active.traceHeaders = headers
  }

  holdModelRequests(): (() => void) | undefined {
    const turn = this.active
    if (!turn?.gateway) return
    const gate = turn.modelGate ??= { holds: 0, ready: new AbortController() }
    gate.holds++
    let released = false
    return () => {
      if (released) return
      released = true
      if (--gate.holds !== 0) return
      turn.modelGate = undefined
      gate.ready.abort()
    }
  }

  extendDiscovery(servers: HttpMcp[]): boolean {
    const turn = this.active
    if (!turn?.discoveryOnly || turn.signal.aborted || servers.some(server => turn.mcp.has(server.name))) return false
    for (const server of servers) {
      turn.mcp.set(server.name, { url: server.url, headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) })
    }
    return true
  }

  lastGatewayError(): GatewayError | undefined {
    // A permanent denial stays the turn's failure cause even when a later
    // catalog read succeeds and clears the ordinary last-error slot.
    return this.active?.modelDenied ?? this.active?.lastGatewayError
  }

  end(): Promise<void> | undefined {
    const turn = this.active
    if (!turn) return this.cleanup
    this.active = undefined
    turn.abort.abort()
    if (!turn.sessions.size) return
    const signal = AbortSignal.timeout(750)
    this.cleanup = Promise.allSettled([...turn.sessions].map(async ([name, session]) => {
      const id = await session
      const endpoint = turn.mcp.get(name)
      if (!id || !endpoint) return
      const headers = new Headers({ ...endpoint.headers, ...turn.traceHeaders })
      headers.set("mcp-session-id", id)
      const response = await fetch(endpoint.url, { method: "DELETE", headers, signal, redirect: "error" })
      await response.body?.cancel()
    })).then(() => { this.cleanup = undefined })
    return this.cleanup
  }

  close(): Promise<void> | undefined {
    const cleanup = this.end()
    this.remove()
    return cleanup
  }

  private async connectMcp(
    route: Route, endpoint: Endpoint, headers: Headers, signal: AbortSignal,
  ): Promise<string | undefined> {
    const handshakeHeaders = new Headers(headers)
    handshakeHeaders.set("accept", "application/json, text/event-stream")
    handshakeHeaders.set("content-type", "application/json")
    const response = await fetch(endpoint.url, {
      method: "POST", headers: handshakeHeaders, body: route.initialize, signal, redirect: "error",
    })
    await response.body?.cancel()
    const failure = mcpAuthFailure(endpoint, response)
    if (failure) throw new McpAuthRejected(failure)
    if (!response.ok) throw new Error("MCP upstream refused session initialization")
    const id = response.headers.get("mcp-session-id") ?? undefined
    if (id && route.initialized) {
      handshakeHeaders.set("mcp-session-id", id)
      const notify = await fetch(endpoint.url, {
        method: "POST", headers: handshakeHeaders,
        body: route.initialized, signal, redirect: "error",
      })
      await notify.body?.cancel()
      const failure = mcpAuthFailure(endpoint, notify)
      if (failure) throw new McpAuthRejected(failure)
      if (!notify.ok) throw new Error("MCP upstream refused session notification")
    }
    return id
  }

  async handleScript(request: IncomingMessage, reply: ServerResponse): Promise<void> {
    const turn = this.active
    const gateway = turn?.gateway
    if (!turn || turn.discoveryOnly || turn.signal.aborted || !gateway?.scriptToken) {
      reply.writeHead(403).end()
      return
    }
    // The server decides which gateway routes a script may call.
    const scripts = new URL("scripts/", gateway.url)
    const target = new URL(scripts.href.slice(0, -1) + request.url)
    if (!target.href.startsWith(scripts.href)) {
      reply.writeHead(404).end()
      return
    }
    const disconnected = new AbortController()
    reply.once("close", () => disconnected.abort())
    const headers = forwardedHeaders(request)
    for (const [name, value] of Object.entries(turn.traceHeaders)) headers.set(name, value)
    headers.set("authorization", `Bearer ${gateway.scriptToken}`)
    turn.onActivity?.()
    const response = await fetch(target, {
      method: request.method, headers, redirect: "error", signal: AbortSignal.any([turn.signal, disconnected.signal]),
      ...(!["GET", "HEAD"].includes(request.method ?? "") && { body: Readable.toWeb(request), duplex: "half" }),
    } as RequestInit)
    for (const name of responseHeaders) {
      const value = response.headers.get(name)
      if (value) reply.setHeader(name, value)
    }
    reply.writeHead(response.status, { "cache-control": "no-store" })
    reply.flushHeaders()
    turn.onActivity?.()
    if (response.body) {
      const body = turn.onActivity ? Readable.from(tapStream(response.body, turn.onActivity)) : Readable.fromWeb(response.body)
      await pipeline(body, reply)
    } else reply.end()
  }

  async handle(path: string, request: IncomingMessage, reply: ServerResponse): Promise<void> {
    const turn = this.active
    if (!turn || turn.signal.aborted) {
      reply.writeHead(403).end()
      return
    }
    const method = request.method ?? ""
    const geminiModel = method === "POST" && /^gateway\/v1beta\/models\/[\w.-]+:streamGenerateContent$/.test(path)
      ? turn.gateway?.geminiModel : undefined
    const model = geminiModel ? "gemini/streamGenerateContent" : path.startsWith("gateway/v1/") ? path.slice("gateway/v1/".length) : ""
    const name = path.startsWith("mcp/") ? path.slice("mcp/".length) : ""
    const endpoint = geminiModel || (model && modelPaths.get(model) === method) ? turn.gateway : name ? turn.mcp.get(name) : undefined
    if (!endpoint || (name && !["GET", "POST", "DELETE"].includes(method))) {
      reply.writeHead(404).end()
      return
    }
    turn.onActivity?.()
    const disconnected = new AbortController()
    reply.once("close", () => disconnected.abort())
    const signal = AbortSignal.any([disconnected.signal, turn.signal])
    const headers = forwardedHeaders(request)
    for (const [key, value] of Object.entries({ ...endpoint.headers, ...turn.traceHeaders })) headers.set(key, value)

    let data: string | undefined
    let route: Route | undefined
    let rpc: string | undefined
    let rpcId: unknown
    let artifact = false
    let shareArtifact = false
    const settleMcp = () => {
      (turn.mcpSettled ??= new Set()).add(name)
      turn.onMcpSettled?.()
    }
    const blockMcp = (failure: GatewayMcpAuthFailure) => {
      (turn.blockedMcp ??= new Map()).set(name, failure)
      settleMcp()
      sendMcpAuthFailure(reply, failure, rpc, rpcId, artifact, shareArtifact)
    }
    if (name) {
      route = this.routes.get(name) ?? {}
      this.routes.set(name, route)
      const supplied = request.headers["mcp-session-id"]
      if (method === "POST") {
        data = await requestBody(request)
        try {
          const message = JSON.parse(data) as { method?: string; id?: unknown; params?: { name?: unknown } } | null
          rpc = message?.method
          rpcId = message?.id
          artifact = rpc === "tools/call" && endpoint.url.endsWith(gatewayMcpPath) && isArtifactTool(message?.params?.name)
          shareArtifact = artifact && isShareArtifactTool(message?.params?.name)
        } catch {
          reply.writeHead(400).end()
          return
        }
      }
      if (turn.discoveryOnly && method === "POST" &&
          !["initialize", "notifications/initialized", "tools/list", "ping"].includes(rpc ?? "")) {
        reply.writeHead(403).end()
        return
      }
      const blocked = turn.blockedMcp?.get(name)
      if (blocked) {
        sendMcpAuthFailure(reply, blocked, rpc, rpcId, artifact, shareArtifact)
        return
      }
      if (supplied !== undefined && (!route.localId || supplied !== route.localId)) {
        reply.writeHead(404).end()
        return
      }
      if (supplied) {
        let session = turn.sessions.get(name)
        if (!session && (method === "POST" || method === "GET") && route.initialize) {
          session = this.connectMcp(route, endpoint, headers, turn.signal)
          turn.sessions.set(name, session)
          void session.catch(() => { if (turn.sessions.get(name) === session) turn.sessions.delete(name) })
        }
        let id: string | undefined
        try { id = await session } catch (err) {
          if (!(err instanceof McpAuthRejected)) throw err
          blockMcp(err.failure)
          return
        }
        if (!id && method !== "POST") {
          reply.writeHead(method === "GET" ? 405 : 404).end()
          return
        }
        if (id) headers.set("mcp-session-id", id)
      }
    }
    const metadata = model ? turn.gateway?.modelMetadata : undefined
    if (geminiModel || (metadata?.policy && method === "POST" && model !== "messages/count_tokens")) {
      data = await requestBody(request)
      try {
        const body = JSON.parse(data) as Record<string, unknown> | null
        if (body && typeof body === "object" && !Array.isArray(body) && (geminiModel || body.model === metadata?.selected)) {
          data = JSON.stringify(applyModelPolicy(model, body, metadata?.policy))
        }
      } catch {
        // Let the gateway handle an invalid request as it does without metadata.
      }
    }
    while (model && method === "POST" && turn.modelGate) {
      await once(turn.modelGate.ready.signal, "abort", { signal })
    }
    signal.throwIfAborted()
    const denied = model && method === "POST" ? turn.modelDenied : undefined
    if (denied) {
      sendModelDenial(reply, model, denied)
      return
    }
    const upstream = geminiModel
      ? endpoint.url.replace(/\/v1\/?$/, "") + `/v1beta/models/${encodeURIComponent(geminiModel)}:streamGenerateContent?alt=sse`
      : model ? endpoint.url + "/" + model : endpoint.url
    const finishModelRequest = model && method === "POST" && model !== "messages/count_tokens"
      ? turn.onModelRequest?.() : undefined
    if (finishModelRequest) {
      reply.once("finish", finishModelRequest)
      reply.once("close", finishModelRequest)
    }
    const response = await fetch(upstream, {
      method, headers, signal, redirect: "error",
      ...(name === "wait" && rpc === "tools/call" ? { dispatcher: waitDispatcher } : {}),
      ...(method === "POST" ? { body: data ?? Readable.toWeb(request), duplex: "half" } : {}),
    } as RequestInit)
    const fallbackError = { status: response.status, message: `HTTP ${response.status}` }
    const authDenial = model && method === "POST" && isPermanentModelDenial(response.status)
      ? fallbackError : undefined
    if (authDenial) turn.modelDenied ??= authDenial
    if (model && method === "POST" && response.status === 429) {
      const parsed = parseGatewayError(await readErrorPrefix(response.clone().body))
      if (parsed.cooldown) {
        turn.modelDenied ??= {
          status: response.status, type: ALL_DEPLOYMENTS_IN_COOLDOWN, message: parsed.message || cooldownMessage,
        }
        void response.body?.cancel().catch(() => {})
        sendModelDenial(reply, model, turn.modelDenied)
        return
      }
    }
    // Other requests can fail while a server is still connecting: a GET for its event stream
    // is often refused, and a harness retries a failed initialize.
    if (name && rpc === "tools/list") reply.once("close", settleMcp)
    const failure = name ? mcpAuthFailure(endpoint, response) : undefined
    if (failure) {
      await response.body?.cancel()
      blockMcp(failure)
      return
    }
    const mcpSessionLost = response.status === 404 && headers.has("mcp-session-id")
    if (artifact && !mcpSessionLost && response.status >= 400 && (typeof rpcId === "string" || typeof rpcId === "number")) {
      await response.body?.cancel()
      // Nothing retries a tool call, and a publish that timed out upstream may still have stored the artifact.
      const unknownPublish = response.status >= 500 && !shareArtifact
        ? " The publish may or may not have completed, and it was not retried. Check your artifacts with litellm_find_artifacts before publishing again, so you do not create a duplicate."
        : ""
      reply.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({
        jsonrpc: "2.0", id: rpcId, result: failedTool(artifactHttpErrorClass(response.status),
          `LiteLLM could not complete this MCP request (HTTP ${response.status}).${unknownPublish}`),
      }))
      return
    }
    if (route && response.ok) {
      if (rpc === "initialize") {
        route.initialize = data
        route.initialized = undefined
      }
      if (rpc === "notifications/initialized") route.initialized = data
      const id = response.headers.get("mcp-session-id")
      if (id) {
        route.localId ??= randomBytes(24).toString("base64url")
        turn.sessions.set(name, Promise.resolve(id))
        reply.setHeader("mcp-session-id", route.localId)
      }
      if (method === "DELETE") {
        turn.sessions.delete(name)
        this.routes.delete(name)
      }
    }
    const codexCatalog = turn.gateway?.codexCatalog
    if (model === "models" && (codexCatalog || metadata?.nonChat.length) && response.ok) {
      const catalog = await response.text()
      let filtered = catalog
      try {
        const parsed = JSON.parse(catalog)
        if (Array.isArray(parsed?.data)) {
          const excluded = new Set(metadata?.nonChat)
          const data = parsed.data.filter((entry: { id?: string } | null) => !excluded.has(entry?.id ?? ""))
          // The Codex ACP model-list format preserves gateway IDs outside the native catalog.
          filtered = JSON.stringify(codexCatalog ? {
            ...parsed,
            data: data.filter((entry: { id?: string } | null) => typeof entry?.id === "string")
              .map((entry: { id: string }, rank: number) => ({ ...entry, x_air: { v: 1, key: entry.id, rank } })),
            x_air: { v: 1, onlyCompatible: false, keepOrder: true },
          } : { ...parsed, data })
        }
      } catch {
        // A nonstandard catalog is passed through unchanged.
      }
      turn.lastGatewayError = undefined
      reply.writeHead(response.status, { "cache-control": "no-store", "content-type": response.headers.get("content-type") ?? "application/json" }).end(filtered)
      return
    }
    for (const header of responseHeaders) {
      const value = response.headers.get(header)
      if (value) reply.setHeader(header, value)
    }
    reply.writeHead(response.status, { "cache-control": "no-store", "x-accel-buffering": "no" })
    reply.flushHeaders()
    turn.onActivity?.()
    if (model && response.ok) turn.lastGatewayError = undefined
    let body = response.body
    if (shareArtifact && response.ok && body && (typeof rpcId === "string" || typeof rpcId === "number")) {
      const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
      if (contentType === "application/json") {
        reply.end(shareArtifactOutcome(await response.text(), rpcId))
        return
      }
      if (contentType === "text/event-stream") body = shareArtifactEvents(body, rpcId)
    }
    if (model && !response.ok && response.body) {
      const reader = response.body.getReader()
      const captured: Uint8Array[] = []
      let capturedBytes = 0
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (!value) continue
          turn.onActivity?.()
          if (capturedBytes < MAX_RELAY_ERROR_BYTES) {
            const take = Math.min(value.byteLength, MAX_RELAY_ERROR_BYTES - capturedBytes)
            captured.push(take === value.byteLength ? value : value.subarray(0, take))
            capturedBytes += take
          }
          if (!reply.destroyed) reply.write(value)
        }
      } finally {
        reader.releaseLock()
        if (!reply.destroyed) reply.end()
      }
      const { message } = parseGatewayError(Buffer.concat(captured).toString("utf8"))
      if (message) fallbackError.message = message
      turn.lastGatewayError = fallbackError
    } else if (body) {
      await pipeline(
        turn.onActivity ? Readable.from(tapStream(body, turn.onActivity)) : Readable.fromWeb(body),
        reply,
      )
    } else {
      if (model && !response.ok) turn.lastGatewayError = fallbackError
      reply.end()
    }
  }
}

async function relayArtifactUpload(target: string, path: string, query: string, request: IncomingMessage, reply: ServerResponse) {
  const upstream = new URL(target)
  const pathname = upstream.pathname.slice(0, -artifactUploadPath.length) + path
  upstream.pathname = pathname
  if (upstream.pathname !== pathname) {
    reply.writeHead(404).end()
    return
  }
  upstream.search = query
  const abort = new AbortController()
  reply.once("close", () => abort.abort())
  const contentType = request.headers["content-type"]
  const response = await fetch(upstream, {
    method: "POST",
    headers: contentType ? { "content-type": contentType } : {},
    body: Readable.toWeb(request), duplex: "half", signal: abort.signal, redirect: "error",
  } as RequestInit)
  const responseType = response.headers.get("content-type")
  reply.writeHead(response.status, { "cache-control": "no-store", ...(responseType && { "content-type": responseType }) })
  if (response.body) await pipeline(Readable.fromWeb(response.body), reply)
  else reply.end()
}

export class AcpRelay {
  private readonly sessions = new Map<string, AcpRelaySession>()
  private readonly scripts = new Map<string, AcpRelaySession>()
  private readonly server = createServer((req, res) => {
    const url = req.url ?? ""
    const path = url.split("?", 1)[0]
    const fail = () => {
      if (res.headersSent) res.destroy()
      else if (!res.destroyed) res.writeHead(502).end()
    }
    if (path.startsWith("/") && !path.startsWith("//") && path.endsWith(artifactUploadPath)) {
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" }).end()
        return
      }
      // The upload ID is the capability; resolving the path against the origin drops the relay session prefix.
      const targets = new Set([...this.sessions.values()].flatMap(session => session.artifactUploadTarget() ?? []))
      const [target] = targets
      if (targets.size !== 1 || !target) {
        res.writeHead(404).end()
        return
      }
      void relayArtifactUpload(target, path, url.slice(path.length), req, res).catch(fail)
      return
    }
    const [, secret, ...parts] = path.split("/")
    const auth = req.headers.authorization
    const session = this.sessions.get(secret)
    const script = session ? undefined : this.scripts.get(auth?.startsWith("Bearer ") ? auth.slice(7) : "")
    if (!session && !script) {
      res.writeHead(secret === "v1" ? 401 : 404).end()
      return
    }
    const endpoint = parts.join("/")
    const result = session ? session.handle(endpoint, req, res) : script!.handleScript(req, res)
    void result.catch(fail)
  })
  private listening?: Promise<string>

  listen(): Promise<string> {
    this.listening ??= new Promise((resolve, reject) => {
      this.server.once("error", reject)
      this.server.listen(0, "127.0.0.1", () => {
        const address = this.server.address()
        if (!address || typeof address === "string") return reject(new Error("ACP relay did not bind"))
        relayPorts.add(address.port)
        this.server.once("close", () => relayPorts.delete(address.port))
        this.server.unref()
        resolve(`http://127.0.0.1:${address.port}`)
      })
    })
    return this.listening
  }

  open(base: string): AcpRelaySession {
    const secret = randomBytes(32).toString("base64url")
    const session = new AcpRelaySession(base + "/" + secret, () => {
      this.sessions.delete(secret)
      this.scripts.delete(session.scriptKey)
    })
    this.scripts.set(session.scriptKey, session)
    this.sessions.set(secret, session)
    return session
  }

  async close(): Promise<void> {
    if (!this.listening) return
    await this.listening.catch(() => {})
    const cleanup = [...this.sessions.values()].map(session => session.close())
    await Promise.all(cleanup)
    if (!this.server.listening) return
    await new Promise<void>(resolve => {
      this.server.close(() => resolve())
      this.server.closeAllConnections()
    })
  }
}
