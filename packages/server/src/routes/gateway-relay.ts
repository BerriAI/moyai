import { Readable } from "node:stream"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { context, isSpanContextValid, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api"
import { z } from "zod"
import { applyModelPolicy, GATEWAY_REQUEST_BYTES, ImageRequestSchema, SkillName, SkillRefSchema } from "@moyai/shared"
import { generateImage, ImageError } from "../gateway/images.js"
import { PostgresStore, type Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { DelegatedGatewayLogin, LoginRef } from "../gateway/login.js"
import { mcpTimingContext, startMcpUpstreamTiming } from "../gateway/mcp-timing.js"
import { extractTraceContext, getTracer, injectTraceHeaders } from "../telemetry.js"
import { observeAnthropicSse } from "./sse-timing.js"

interface RunAccess extends LoginRef {
  teamId?: string | null
  runId: string
  traceparent: string
  expires: number
}

const imagesPath = "/v1/images/generations"
const skillsPath = "/v1/skills"
const MAX_UPSTREAM_ERROR_BYTES = 4096
const MAX_ERROR_MESSAGE_CHARS = 300

async function readBoundedText(
  body: ReadableStream<Uint8Array> | null, limit: number, onLimit?: (outcome: "limit_reached" | "truncated") => void,
): Promise<string> {
  if (!body) return ""
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < limit) {
      const { value, done } = await reader.read()
      if (done || !value) break
      if (value.byteLength === 0) continue
      const remaining = limit - total
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(Buffer.from(value.subarray(0, remaining)))
        onLimit?.("truncated")
        break
      }
      chunks.push(value)
      total += value.byteLength
      if (total === limit) onLimit?.("limit_reached")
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

// Rebuild gateway authentication and attribution for the live run. Neither
// model adapters nor MCP clients choose the upstream URL or identity.
export function registerGatewayRelay(app: FastifyInstance, login: DelegatedGatewayLogin, store: Store, gateway: LiteLLMGateway) {
  // Stream replies on the originating POST. A standalone notification stream
  // could outlive the turn and its authorization.
  app.get("/api/internal/gateway/mcp", async (_request, reply) =>
    reply.code(405).header("allow", "POST, DELETE").send())

  for (const path of ["/v1/models", "/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/messages/count_tokens", "/mcp", skillsPath, imagesPath]) {
    const catalog = path === "/v1/models"
    const mcp = path === "/mcp"
    app.route({
      method: mcp ? ["POST", "DELETE"] : catalog ? "GET" : "POST",
      url: `/api/internal/gateway${path}`,
      bodyLimit: GATEWAY_REQUEST_BYTES,
      async handler(request, reply) {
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
        if (!run || !session || (run.status !== "running" && !closing) || session.userId !== access.userId
          || run.writerEpoch !== session.writerEpoch || run.sandboxId !== session.sandboxId) {
          return reply.code(403).send({ error: "This run is no longer active." })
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
        const clientCtx = trace.setSpan(parentCtx, relaySpan)
        const relayCtx = mcp ? mcpTimingContext(clientCtx) : clientCtx
        let upstream: ReturnType<typeof startMcpUpstreamTiming> | undefined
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

        try {
          if (catalog) {
            // codex-acp lists the gateway before setting its active provider.
            const models = await context.with(relayCtx, () => gateway.listModels(access.userId, access.revision))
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
            if (session.botId || access.teamId !== session.teamId) {
              endSpan()
              return reply.code(403).send({ error: "This run cannot generate images." })
            }
            const input = ImageRequestSchema.parse(request.body)
            const abort = new AbortController()
            reply.raw.once("close", () => abort.abort())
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
          // Some adapters disconnect immediately after sending DELETE. Give the
          // gateway a bounded chance to release that session even on disconnect.
          const abort = new AbortController()
          if (!closing) {
            reply.raw.once("close", () => abort.abort())
            if (reply.raw.destroyed) abort.abort()
          }
          let body: string | undefined
          if (!closing) {
            if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
              relaySpan.setAttribute("http.response.status_code", 400)
              endSpan()
              return reply.code(400).send({ error: mcp ? "Expected an MCP request." : "Expected a model request." })
            }
            headers.set("content-type", "application/json")
            // Pin inference to the selected model. MCP messages are JSON-RPC.
            const policy = mcp || path === "/v1/messages/count_tokens" ? undefined
              : await context.with(relayCtx, () => gateway.modelPolicy(run.modelId, access.userId, access.revision))
            body = JSON.stringify(mcp ? request.body
              : applyModelPolicy(path.slice("/v1/".length), { ...request.body, model: run.modelId }, policy))
          }
          if (abort.signal.aborted) {
            endSpan()
            return reply
          }
          const response = await context.with(relayCtx, () =>
            login.request(access.userId, path, {
              method: request.method, headers, body, signal: closing ? AbortSignal.timeout(4000) : abort.signal,
            }, access.revision, mcp ? () => { upstream = startMcpUpstreamTiming(relayCtx) } : undefined),
          )
          const responseBody = response.body && upstream ? upstream.observe(response.body) : response.body
          if (!responseBody) upstream?.end("empty")
          relaySpan.setAttribute("http.response.status_code", response.status)
          if (!response.ok || (!mcp && !responseBody)) {
            const rawError = response.ok ? "" : await readBoundedText(responseBody, MAX_UPSTREAM_ERROR_BYTES,
              upstream && (outcome => upstream?.end(outcome)))
            if (response.ok) await responseBody?.cancel()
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
          reply.header("cache-control", "no-store")
          if (mcp) {
            reply.code(response.status)
            const id = response.headers.get("mcp-session-id")
            if (id) {
              const sameSession = id === headers.get("mcp-session-id")
              reply.header("mcp-session-id", sameSession ? mcpSession : login.seal(purpose, { id }))
            }
          }
          if (!responseBody) {
            relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
            return reply.send()
          }
          const type = response.headers.get("content-type")?.startsWith("text/event-stream") ? "text/event-stream" : "application/json"
          const source = Readable.fromWeb(responseBody)
          const stream = path === "/v1/messages" && type === "text/event-stream"
            ? observeAnthropicSse(source, relaySpan)
            : source
          stream.once("end", () => {
            relaySpan.setStatus({ code: SpanStatusCode.OK })
            endSpan()
          })
          stream.once("error", (err) => endSpan(err))
          stream.once("close", () => endSpan())
          return reply.type(type).header("x-accel-buffering", "no").send(stream)
        } catch (err) {
          upstream?.end("error")
          if (err instanceof ImageError) reply.header("x-moyai-image-error", err.reason)
          endSpan(err)
          throw err
        }
      },
    })
  }
}
