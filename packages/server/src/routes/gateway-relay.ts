import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { isActiveRelayRun, withModelRenewal } from "./model-renewal.js"
import { botContext } from "../runtime/tasks.js"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { context, isSpanContextValid, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api"
import { z } from "zod"
import { applyModelPolicy, GATEWAY_REQUEST_BYTES, ImageRequestSchema, SkillName, SkillRefSchema } from "@moyai/shared"
import { generateImage, ImageError } from "../gateway/images.js"
import { isDirectProvider } from "../gateway/identity.js"
import { gatewayRoot } from "../gateway/url.js"
import { PostgresStore, type Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { DelegatedGatewayLogin, LoginRef } from "../gateway/login.js"
import { extractTraceContext, getTracer, injectTraceHeaders } from "../telemetry.js"
import { observeAnthropicSse } from "./sse-timing.js"

interface RunAccess extends LoginRef {
  runRevision?: string
  teamId?: string | null
  runId: string
  traceparent: string
  expires: number
}

const imagesPath = "/v1/images/generations"
const skillsPath = "/v1/skills"
const geminiPath = "/v1beta/models/:modelOperation"
const artifactUploadPath = "/public/artifact/upload"
const gatewayRelayPrefix = "/api/internal/gateway"
const MAX_UPSTREAM_ERROR_BYTES = 4096
const MAX_ERROR_MESSAGE_CHARS = 300

async function readBoundedText(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!body) return ""
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < limit) {
      const { value, done } = await reader.read()
      if (done || !value) break
      const remaining = limit - total
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value)
      total += value.byteLength
    }
  } catch {
    // Ignore read errors on upstream error bodies.
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).toString("utf8")
}

function sanitizeGatewayError(raw: string): { type?: string; message?: string } {
  let type: string | undefined
  let message: string | undefined
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const err = parsed.error
    if (err && typeof err === "object" && !Array.isArray(err)) {
      const rec = err as Record<string, unknown>
      if (typeof rec.type === "string" && /^[a-z0-9_.-]{1,64}$/i.test(rec.type)) type = rec.type
      if (typeof rec.message === "string") message = rec.message
    } else if (typeof err === "string") {
      message = err
    } else if (typeof parsed.message === "string") {
      message = parsed.message
    } else if (typeof parsed.detail === "string") {
      message = parsed.detail
    }
  } catch {
    message = trimmed
  }
  if (!message) return { type }
  const firstLine = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? ""
  const cleaned = firstLine
    .replace(/(Bearer\s+\S+|Basic\s+\S+|sk-[A-Za-z0-9_-]{8,}|(?:"?(?:api[_-]?key|token|secret|password)"?)\s*[=:]\s*(?:"[^"]*"|'[^']*'|\S+))/gi, "[REDACTED]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
  if (!cleaned) return { type }
  return {
    type,
    message: cleaned.length > MAX_ERROR_MESSAGE_CHARS ? `${cleaned.slice(0, MAX_ERROR_MESSAGE_CHARS - 1)}…` : cleaned,
  }
}
const skillRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("search"), query: z.string(), offset: z.number().int().nonnegative() }),
  z.object({ action: z.literal("load"), skill: z.union([SkillName, SkillRefSchema]) }),
])

function relayPurpose(path: string) {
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
export function registerGatewayRelay(app: FastifyInstance, login: DelegatedGatewayLogin, store: Store, gateway: LiteLLMGateway) {
  // LiteLLM authenticates the multipart upload by its reserved upload ID, not the MCP user's login.
  registerArtifactUploadRelay(app, gateway)
  // Stream replies on the originating POST. A standalone notification stream
  // could outlive the turn and its authorization.
  app.get("/api/internal/gateway/mcp", async (_request, reply) =>
    reply.code(405).header("allow", "POST, DELETE").send())

  for (const path of ["/v1/models", "/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/messages/count_tokens", "/mcp", skillsPath, imagesPath, geminiPath]) {
    const catalog = path === "/v1/models"
    const mcp = path === "/mcp"
    const gemini = path === geminiPath
    const modelRelay = !mcp && path !== skillsPath && path !== imagesPath
    app.route({
      method: mcp ? ["POST", "DELETE"] : catalog ? "GET" : "POST",
      url: `/api/internal/gateway${path}`,
      bodyLimit: GATEWAY_REQUEST_BYTES,
      async handler(request, reply) {
        if (gemini && !/^[\w./-]+:streamGenerateContent$/.test((request.params as { modelOperation: string }).modelOperation)) {
          return reply.code(404).send({ error: "Unknown Gemini operation." })
        }
        const authorization = request.headers.authorization
        const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : request.headers["x-api-key"]
        const access = typeof token === "string" && login.open<RunAccess>(relayPurpose(path), token)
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
        // An adapter may close its own MCP session just after the turn completes.
        const closing = mcp && request.method === "DELETE"
        const refuseInactive = (reason: string) => {
          trace.getActiveSpan()?.setAttribute("moyai.gateway.rejection_reason", reason)
          console.warn(`[moyai-gateway] inactive run refused run=${access.runId} path=${path} reason=${reason}`)
          return reply.code(403).send({ error: "This run is no longer active." })
        }
        if (!run) return refuseInactive("run_missing")
        if (!session) return refuseInactive("session_missing")
        if (!closing && !(modelRelay ? isActiveRelayRun(run) : run.status === "running")) {
          return refuseInactive("run_not_active")
        }
        if (session.userId !== access.userId) return refuseInactive("user_mismatch")
        if (run.writerEpoch !== session.writerEpoch) return refuseInactive("writer_epoch_mismatch")
        if (run.sandboxId !== session.sandboxId) return refuseInactive("sandbox_mismatch")
        if (gemini && run.harnessId !== "antigravity") {
          return reply.code(403).send({ error: "This run cannot use the Gemini relay." })
        }

        if (path === skillsPath) {
          reply.header("cache-control", "private, no-store")
          const input = skillRequest.parse(request.body)
          if (input.action === "search") {
            return gateway.skills.list(access.userId, input.query, input.offset, access.revision)
          }
          const archive = await gateway.skills.archive(access, input.skill)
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
        const mcpMethod =
          mcp && request.body && typeof request.body === "object" && !Array.isArray(request.body)
            && typeof (request.body as { method?: unknown }).method === "string"
            ? (request.body as { method: string }).method
            : undefined
        const relaySpan = getTracer().startSpan(
          spanName,
          {
            kind: SpanKind.CLIENT,
            attributes: {
              "moyai.session_id": session.id,
              "moyai.run_id": run.id,
              "moyai.user_id": session.userId,
              ...(session.teamId ? { "moyai.team_id": session.teamId } : {}),
              "moyai.harness_id": run.harnessId,
              "gen_ai.request.model": run.modelId,
              "http.request.method": request.method,
              "url.path": path,
              "moyai.gateway.kind": catalog ? "catalog" : mcp ? "mcp" : "model",
              ...(mcpMethod ? { "mcp.method": mcpMethod } : {}),
            },
          },
          parentCtx,
        )
        const relayCtx = trace.setSpan(parentCtx, relaySpan)
        let spanEnded = false
        const endSpan = (err?: unknown) => {
          if (spanEnded) return
          spanEnded = true
          if (err) {
            relaySpan.recordException(err instanceof Error ? err : new Error(String(err)))
            relaySpan.setStatus({
              code: SpanStatusCode.ERROR,
              message: err instanceof Error ? err.message : String(err),
            })
          }
          relaySpan.end()
        }

        const abort = new AbortController()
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
        try {
          if (catalog) {
            // codex-acp lists the gateway before setting its active provider.
            const models = await withModelRenewal(store, login, access, run, session, expires, abort.signal, keepAlive,
              revision => context.with(relayCtx, () => gateway.listModels(access.userId, revision)))
            const selected = models.filter((model) => model.id === run.modelId)
            reply.header("cache-control", "no-store")
            relaySpan.setAttribute("http.response.status_code", 200)
            relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
            return { object: "list", data: selected.map(({ id, ownedBy }) => ({ id, object: "model", owned_by: ownedBy })) }
          }

          const propagated = injectTraceHeaders({}, relayCtx)
          const headers = new Headers(gateway.buildAttributionHeaders({
            userId: session.userId,
            teamId: session.teamId,
            sessionId: session.id,
            runId: run.id,
            harnessId: run.harnessId,
            traceparent: propagated.traceparent ?? access.traceparent,
            tracestate: propagated.tracestate,
          }))
          if (path === imagesPath) {
            reply.header("cache-control", "private, no-store")
            if (access.teamId !== session.teamId || (session.botId && !(await botContext(store, session))?.personal)) {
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
                owner?.writerEpoch !== run.writerEpoch || owner.sandboxId !== run.sandboxId ||
                owner.userId !== access.userId || owner.teamId !== access.teamId ||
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
            if (typeof value === "string") headers.set(name, value)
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
          if (!closing) headers.set("content-type", "application/json")
          const send = (revision: string) => context.with(relayCtx, async () => {
            // Recompute policy with the restored login. MCP messages are JSON-RPC.
            const policy = mcp || path === "/v1/messages/count_tokens" ? undefined
              : await gateway.modelPolicy(run.modelId, access.userId, revision)
            abort.signal.throwIfAborted()
            const upstream = gemini ? `/v1beta/models/${encodeURIComponent(run.modelId)}:streamGenerateContent?alt=sse` : path
            const body = closing ? undefined : JSON.stringify(mcp ? request.body
              : gemini ? applyModelPolicy("gemini/streamGenerateContent", request.body as Record<string, unknown>, policy)
                : applyModelPolicy(path.slice("/v1/".length), { ...request.body as object, model: run.modelId }, policy))
            return login.request(access.userId, upstream, {
              // Give MCP DELETE a bounded chance to finish even after disconnect.
              method: request.method, headers, body, signal: closing ? AbortSignal.timeout(4000) : abort.signal,
            }, revision)
          })
          const response = mcp ? await send(access.revision)
            : await withModelRenewal(store, login, access, run, session, expires, abort.signal, keepAlive, send)
          relaySpan.setAttribute("http.response.status_code", response.status)
          if (!response.ok || (!mcp && !response.body)) {
            const rawError = response.ok ? "" : await readBoundedText(response.body, MAX_UPSTREAM_ERROR_BYTES)
            if (response.ok) await response.body?.cancel()
            const kind = mcp ? "MCP" : "model"
            const status = response.ok ? 502 : response.status
            const parsed = sanitizeGatewayError(rawError)
            const fallback = `LiteLLM could not complete this ${kind} request.`
            const safeMessage = parsed.message || fallback
            console.error(
              `[moyai-gateway] ${kind} request failed (HTTP ${status}) run=${run.id} model=${run.modelId} path=${path}: ${safeMessage}`,
            )
            relaySpan.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${status}: ${safeMessage}` })
            endSpan()
            if (reply.raw.headersSent) return streamError(safeMessage)
            if (mcp) {
              return reply.code(status).send({ error: fallback })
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
          if (mcp) {
            reply.code(response.status)
            const id = response.headers.get("mcp-session-id")
            if (id) {
              const sameSession = id === headers.get("mcp-session-id")
              reply.header("mcp-session-id", sameSession ? mcpSession : login.seal(purpose, { id }))
            }
          }
          if (!response.body) {
            relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
            return reply.send()
          }
          const type = response.headers.get("content-type")?.startsWith("text/event-stream") ? "text/event-stream" : "application/json"
          const source = Readable.fromWeb(response.body)
          const stream = path === "/v1/messages" && type === "text/event-stream"
            ? observeAnthropicSse(source, relaySpan)
            : source
          stream.once("end", () => {
            relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
          })
          stream.once("error", (err) => endSpan(err))
          stream.once("close", () => endSpan())
          if (reply.raw.headersSent) {
            if (type !== "text/event-stream") {
              stream.destroy()
              return streamError("Expected a model stream after sign-in.")
            }
            await pipeline(stream, reply.raw)
            return reply
          }
          return reply.type(type).header("x-accel-buffering", "no").send(stream)
        } catch (err) {
          if (err instanceof ImageError) reply.header("x-moyai-image-error", err.reason)
          endSpan(err)
          if (reply.raw.headersSent && !reply.raw.destroyed) return streamError("The task could not continue after sign-in.")
          throw err
        }
      },
    })
  }
}
