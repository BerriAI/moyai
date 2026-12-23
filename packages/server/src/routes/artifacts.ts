import type { FastifyInstance, FastifyRequest } from "fastify"
import { EventSourceParserStream } from "eventsource-parser/stream"
import { z } from "zod"
import { AccountError } from "../auth/accounts.js"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"

const id = z.string().uuid()
const visibility = z.enum(["private", "team", "org", "everyone", "public"])
const sharing = z.object({
  expected_updated_at: z.string().min(1), visibility,
  share_with: z.array(z.string().trim().min(1)).optional(),
}).strict()
const summary = z.object({
  artifact_id: id, title: z.string(), updated_at: z.string().nullable(), visibility, can_edit: z.boolean(),
})
const opened = summary.extend({
  source: z.object({ format: z.enum(["html", "markdown"]), content: z.string() }),
  team_id: z.string().nullish(), organization_id: z.string().nullish(),
  max_audience: z.string().nullish(), allow_sharing_with_everyone: z.boolean().optional(),
  shared_with: z.array(z.object({ user_id: z.string() })).default([]),
})
const list = z.object({ artifacts: summary.array(), next_offset: z.number().nullable() })

const anchor = z.object({ quote: z.string() }).passthrough()
const threads = z.object({
  threads: z.array(z.object({
    thread_id: z.string(), anchor: anchor.nullable(), resolved: z.boolean(),
    messages: z.array(z.object({
      message_id: z.string(), author: z.string().nullable(), body: z.string().nullable(),
      created_at: z.string(), can_delete: z.boolean(),
    })),
  })),
})
// Passages are chosen in the gateway reader, whose rendered text defines the offsets.
const comment = z.object({ body: z.string().trim().min(1).max(4000), parent_id: id.optional() }).strict()
const resolution = z.object({ resolved: z.boolean() }).strict()

type Call = { path: string; method: string; body?: unknown; failed: (status: number) => string; parse: (value: unknown) => unknown }

export function registerArtifacts(app: FastifyInstance, config: AppConfig, gateway: LiteLLMGateway) {
  const route = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, call: (request: FastifyRequest) => Call) =>
    app.route({ method, url, async handler(request, reply) {
      reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff")
      const user = getRequestUser(request, config)
      const login = gateway.login
      if (!user || config.authMode !== "accounts" || !login?.connectorRequest) {
        return reply.code(403).send({ error: "Artifacts require a personal gateway connection." })
      }
      const { path, method, body, failed, parse } = call(request)
      try {
        const { revision } = await login.account(user.id)
        const response = await login.connectorRequest(user.id, path, {
          method, body: body === undefined ? undefined : JSON.stringify(body),
          headers: body === undefined ? undefined : { "content-type": "application/json" }, signal: AbortSignal.timeout(15000),
        }, revision)
        if (!response.ok) {
          await response.body?.cancel()
          const status = response.status === 401 ? 403 : response.status
          return reply.code(status >= 400 ? status : 502).send({ error: failed(status) })
        }
        return parse(await response.json())
      } catch (error) {
        if (error instanceof AccountError) return reply.code(error.statusCode).send({ error: error.message })
        return reply.code(502).send({ error: "Couldn’t reach gateway artifacts. Check your connection and retry." })
      }
    } })
  const item = (request: FastifyRequest) => z.object({ id }).passthrough().parse(request.params).id
  const unavailable = () => "This artifact is unavailable or you don’t have access."

  route("GET", "/api/artifacts", request => {
    const params = z.object({ search: z.string().max(256).default(""), offset: z.coerce.number().int().nonnegative().default(0) }).parse(request.query)
    return {
      path: "/artifact/list?" + new URLSearchParams({ search: params.search, offset: String(params.offset) }), method: "GET",
      failed: () => "Artifacts are unavailable for this gateway account.", parse: value => list.parse(value),
    }
  })
  route("GET", "/api/artifacts/:id", request => ({
    path: "/artifact/" + item(request), method: "GET", failed: unavailable, parse: value => opened.parse(value),
  }))
  route("PATCH", "/api/artifacts/:id", request => ({
    path: "/artifact/" + item(request), method: "PATCH", body: sharing.parse(request.body), parse: value => summary.parse(value),
    failed: status => status === 409 ? "Sharing changed. Reload before saving." : "Couldn’t change sharing. Check your permissions and recipients.",
  }))

  // The gateway checks current artifact access on every comment request.
  const comments = (request: FastifyRequest) => "/artifact/" + item(request) + "/comments"
  const one = (request: FastifyRequest) => comments(request) + "/" + z.object({ comment: id }).passthrough().parse(request.params).comment
  const rejected = (status: number) => status === 404 ? "This comment is no longer available. Reload comments."
    : status === 409 || status === 400 ? "This artifact can’t take more comments. Resolve or delete some first."
    : "Couldn’t save your comment. Retry."
  route("GET", "/api/artifacts/:id/comments", request => ({
    path: comments(request), method: "GET", parse: value => threads.parse(value),
    failed: status => status === 404 ? "Comments are unavailable for this artifact." : "Couldn’t load comments. Retry.",
  }))
  route("POST", "/api/artifacts/:id/comments", request => ({
    path: comments(request), method: "POST", body: comment.parse(request.body), failed: rejected,
    parse: value => z.object({ comment_id: z.string() }).parse(value),
  }))
  route("PATCH", "/api/artifacts/:id/comments/:comment", request => ({
    path: one(request), method: "PATCH", body: resolution.parse(request.body), failed: rejected,
    parse: value => resolution.parse(value),
  }))
  route("DELETE", "/api/artifacts/:id/comments/:comment", request => ({
    path: one(request), method: "DELETE", failed: rejected, parse: value => z.object({ comment_id: z.string() }).parse(value),
  }))
}

// Only a completed publish result contains a page. An upload ticket is not a page.
export async function publishedArtifact(response: Response, requestId: unknown, base: string, record: (id: string) => Promise<void>) {
  const result = z.object({
    jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number()]),
    result: z.object({ isError: z.boolean().optional(), content: z.array(z.unknown()) }).passthrough(),
  }).passthrough()
  async function rewrite(value: unknown) {
    const rpc = result.safeParse(value)
    if (!rpc.success || rpc.data.id !== requestId || rpc.data.result.isError) return value
    for (const [index, block] of rpc.data.result.content.entries()) {
      const text = z.object({ type: z.literal("text"), text: z.string() }).safeParse(block)
      if (!text.success) continue
      try {
        const page = z.object({ artifact_id: id, url: z.string().url() }).passthrough().parse(JSON.parse(text.data.text))
        const link = new URL(page.url)
        if (!link.pathname.endsWith("/ui/artifact") || link.searchParams.get("id") !== page.artifact_id) continue
        page.url = new URL("/artifacts/" + page.artifact_id, base).href
        rpc.data.result.content[index] = { ...text.data, text: JSON.stringify(page) }
        await record(page.artifact_id).catch(() => {})
        break
      } catch { /* Some tools return plain text. */ }
    }
    return rpc.data
  }
  if (response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
    const events = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 1024 * 1024 }))
    for await (const event of events) {
      if (!event.data) continue
      const message = JSON.parse(event.data)
      if (message?.id === requestId && ("result" in message || "error" in message)) return rewrite(message)
    }
    throw new Error("Missing publish response.")
  }
  return rewrite(await response.json())
}
