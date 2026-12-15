import { Readable } from "node:stream"
import type { FastifyInstance } from "fastify"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { GatewayLogin, LoginRef } from "../gateway/login.js"

interface RunAccess extends LoginRef {
  runId: string
  traceparent: string
  expires: number
}

// The runner speaks the providers' native API-key protocols. Only forward inference
// requests for this live run, rebuilding gateway authentication and attribution here.
export function registerGatewayRelay(app: FastifyInstance, login: GatewayLogin, store: Store, gateway: LiteLLMGateway) {
  for (const path of ["/v1/models", "/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/messages/count_tokens"]) {
    const catalog = path === "/v1/models"
    app.route({
      method: catalog ? "GET" : "POST",
      url: `/api/internal/gateway${path}`,
      bodyLimit: 16 * 1024 * 1024,
      async handler(request, reply) {
        const authorization = request.headers.authorization
        const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : request.headers["x-api-key"]
        const access = typeof token === "string" && login.open<RunAccess>("run", token)
        if (!access || access.expires <= Date.now()) return reply.code(401).send({ error: "Invalid run credential" })
        const run = await store.getRun(access.runId)
        const session = run && await store.getSession(run.sessionId)
        if (!run || !session || run.status !== "running" || session.userId !== access.userId
          || run.writerEpoch !== session.writerEpoch || run.sandboxId !== session.sandboxId) {
          return reply.code(403).send({ error: "This run is no longer active." })
        }
        if (catalog) {
          // codex-acp lists the gateway before setting its active provider.
          const models = await gateway.listModels(access.userId, access.revision)
          const selected = models.filter((model) => model.id === run.modelId)
          reply.header("cache-control", "no-store")
          return { object: "list", data: selected.map(({ id, ownedBy }) => ({ id, object: "model", owned_by: ownedBy })) }
        }
        if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
          return reply.code(400).send({ error: "Expected a model request." })
        }
        // ACP adapters may substitute their built-in model for a custom LiteLLM alias.
        // Only the model selected in Moyai may be charged to this run.
        const body = { ...request.body, model: run.modelId }
        const headers = new Headers({
          "content-type": "application/json",
          ...gateway.buildAttributionHeaders({
            userId: session.userId, teamId: session.teamId, sessionId: session.id,
            runId: run.id, harnessId: run.harnessId, traceparent: access.traceparent,
          }),
        })
        for (const name of ["anthropic-version", "anthropic-beta", "openai-beta", "accept"]) {
          const value = request.headers[name]
          if (typeof value === "string") headers.set(name, value)
        }
        const abort = new AbortController()
        reply.raw.once("close", () => abort.abort())
        const response = await login.request(access.userId, path, {
          method: "POST", headers, body: JSON.stringify(body), signal: abort.signal,
        }, access.revision)
        if (!response.ok || !response.body) {
          await response.body?.cancel()
          return reply.code(response.ok ? 502 : response.status).send({ error: "LiteLLM could not complete this model request." })
        }
        const type = response.headers.get("content-type")?.startsWith("text/event-stream") ? "text/event-stream" : "application/json"
        return reply.type(type).header("cache-control", "no-store").header("x-accel-buffering", "no")
          .send(Readable.fromWeb(response.body))
      },
    })
  }
}
