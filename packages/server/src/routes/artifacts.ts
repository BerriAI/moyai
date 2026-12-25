import type { FastifyInstance } from "fastify"
import { EventSourceParserStream } from "eventsource-parser/stream"
import { z } from "zod"
import { AccountError } from "../auth/accounts.js"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"

const id = z.string().guid()
const visibility = z.enum(["private", "team", "org", "everyone", "public"])
const sharing = z.object({
  expected_updated_at: z.string().min(1), visibility,
  share_with: z.array(z.string().trim().min(1)).optional(),
}).strict()
const summary = z.object({
  artifact_id: id, title: z.string(), updated_at: z.string().nullable(), visibility, can_edit: z.boolean(),
  owner_user_id: z.string().nullish(), owner_user_email: z.string().nullish(), in_explore: z.boolean().default(false),
  /** How someone else's page reached this person. The gateway leaves it empty on their own pages. */
  shared_via: z.object({ kind: z.enum(["direct", "team"]), team_alias: z.string().nullish() }).nullish(),
  /** Filled only for someone who may change the sharing. */
  shared_with: z.array(z.object({ user_id: z.string(), user_email: z.string().nullish() })).default([]),
})
const opened = summary.extend({
  source: z.object({ format: z.enum(["html", "markdown"]), content: z.string() }),
  team_id: z.string().nullish(), organization_id: z.string().nullish(),
  max_audience: z.string().nullish(), allow_sharing_with_everyone: z.boolean().optional(),
})
const list = z.object({ artifacts: summary.array(), next_offset: z.number().nullable() })

const listing = z.object({
  search: z.string().max(256).default(""), offset: z.coerce.number().int().nonnegative().default(0),
  owner: z.string().max(256).optional(),
})

export function registerArtifacts(app: FastifyInstance, config: AppConfig, gateway: LiteLLMGateway) {
  for (const method of ["GET", "PATCH"] as const) {
    const paths = method === "GET" ? ["/api/artifacts", "/api/artifacts/:id"] : ["/api/artifacts/:id"]
    for (const url of paths) app.route({ method, url, async handler(request, reply) {
      reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff")
      const user = getRequestUser(request, config)
      const login = gateway.login
      if (!user || config.authMode !== "accounts" || !login?.connectorRequest) {
        return reply.code(403).send({ error: "Artifacts require a personal gateway connection." })
      }
      const item = url.endsWith(":id") ? z.object({ id }).parse(request.params).id : undefined
      const params = listing.parse(request.query)
      // "accessible" is every page this person can open: their own, those shared with them, and open ones.
      const path = item ? "/artifact/" + item : "/artifact/list?" + new URLSearchParams({ search: params.search, offset: String(params.offset), scope: "accessible" })
      const body = method === "PATCH" ? JSON.stringify(sharing.parse(request.body)) : undefined
      try {
        const { revision } = await login.account(user.id)
        const response = await login.connectorRequest(user.id, path, {
          method, body, headers: body ? { "content-type": "application/json" } : undefined, signal: AbortSignal.timeout(15000),
        }, revision)
        if (!response.ok) {
          await response.body?.cancel()
          const status = response.status === 401 ? 403 : response.status
          const error = status === 409 ? "Sharing changed. Reload before saving." : method === "PATCH"
            ? "Couldn’t change sharing. Check your permissions and recipients."
            : item ? "This artifact is unavailable or you don’t have access." : "Artifacts are unavailable for this gateway account."
          return reply.code(status >= 400 ? status : 502).send({ error })
        }
        if (item) return (method === "PATCH" ? summary : opened).parse(await response.json())
        // A filtered page can be short or empty while next_offset still points at more.
        const page = list.parse(await response.json())
        // The owner filter takes the creator's id or the email (or its start) shown in the list.
        const owner = params.owner?.toLowerCase()
        const byOwner = (row: z.infer<typeof summary>) =>
          !owner || row.owner_user_id?.toLowerCase() === owner || row.owner_user_email?.toLowerCase().startsWith(owner)
        return { ...page, artifacts: page.artifacts.filter(byOwner) }
      } catch (error) {
        if (error instanceof AccountError) return reply.code(error.statusCode).send({ error: error.message })
        return reply.code(502).send({ error: "Couldn’t reach gateway artifacts. Check your connection and retry." })
      }
    } })
  }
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
