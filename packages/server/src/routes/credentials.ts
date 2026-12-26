import { Readable } from "node:stream"
import { trace } from "@opentelemetry/api"
import { reveal, SecretHost, SecretRequest } from "@moyai/shared"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { getRequestUser, usesDirectory } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { CredentialBroker } from "../credentials/broker.js"
import { GitHubAccessError } from "../github.js"
import { WorkspaceError } from "../workspace/messages.js"

const SecretName = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)
// Git hosts serve a repository with or without the .git suffix, so accept both.
const GitRepository = z.string().max(520).regex(/^(?:[a-z\d-]+\/[\w.-]+|[a-z\d-]+(?:\.[a-z\d-]+)+(?::\d{1,5})?(?:\/[\w.-]+){2,21})$/i)
  .transform(path => path.replace(/\.git$/i, ""))

const OnePasswordName = z.string().min(1).max(512).optional()
// What a runner from before `secretSources` sends. Delete it with `onePasswordGrant`.
const OlderOnePasswordRequest = z.object({
  vault: OnePasswordName, item: OnePasswordName, field: OnePasswordName, query: z.string().optional(), offset: z.number().int().min(0).optional(),
}).strict().transform(({ vault, item, field, ...paging }): SecretRequest => {
  const path = [vault, item, field].filter(name => name !== undefined)
  return field === undefined ? { action: "list", source: "onepassword", path, ...paging } : { action: "read", source: "onepassword", path }
})

function drainOversizedPush(request: FastifyRequest["raw"]) {
  return new Promise<void>(resolve => {
    const { socket } = request
    const abort = () => socket.destroy()
    const idle = setTimeout(abort, 3_000).unref()
    const deadline = setTimeout(abort, 30_000).unref()
    const discard = () => { idle.refresh() }
    const done = () => {
      clearTimeout(idle)
      clearTimeout(deadline)
      request.off("data", discard)
      request.off("end", done)
      request.off("close", done)
      request.off("error", done)
      resolve()
    }
    request.on("data", discard)
    request.once("end", done)
    request.once("close", done)
    request.once("error", done)
    request.resume()
  })
}

export function registerCredentialRoutes(app: FastifyInstance, config: AppConfig, broker: CredentialBroker) {
  if (usesDirectory(config)) {
    void app.register(async routes => {
      routes.addHook("onRequest", async (request, reply) => {
        reply.header("cache-control", "no-store")
        if (getRequestUser(request, config)?.role !== "admin") return reply.code(403).send()
      })
      for (const connection of broker.secretSources.all) {
        const { id, credential, messages } = connection.source
        const path = `/api/admin/${id}`
        const Change = z.object({ token: credential.nullable() }).strict()
        routes.get(path, () => connection.status())
        routes.put(path, { bodyLimit: 16_384 }, async (request, reply) => {
          const body = Change.safeParse(request.body)
          if (!body.success) return reply.code(400).send({ error: messages.credential })
          try {
            const status = await connection.change(body.data.token)
            if (!status) return reply.code(400).send({ error: messages.empty })
            return status
          } catch (error) {
            if (error instanceof WorkspaceError) return reply.code(error.statusCode).send({ error: error.message })
            return reply.code(502).send({ error: messages.failed })
          }
        })
      }
    })
    for (const [path, Lookup] of [["/api/internal/secrets", SecretRequest], ["/api/internal/onepassword", OlderOnePasswordRequest]] as const) {
      app.post(path, { bodyLimit: 16_384 }, async (request, reply) => {
        reply.header("cache-control", "no-store")
        const auth = request.headers.authorization
        if (!auth?.startsWith("Bearer ")) return reply.code(401).send()
        const parsed = Lookup.safeParse(request.body)
        if (!parsed.success) return reply.code(400).send()
        try {
          const result = await broker.secretSources.request(auth.slice(7), parsed.data)
          if (!result) return reply.code(403).send()
          if ("missing" in result) return reply.code(404).send()
          if ("invalidHost" in result) return reply.code(422).send()
          if ("relayed" in result) return { relayed: { ...result.relayed, value: reveal(result.relayed.value) } }
          return "value" in result ? { value: reveal(result.value) } : result
        } catch {
          return reply.code(502).send()
        }
      })
    }
  }

  const path = "/api/settings/secrets"
  app.get(path, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send()
    reply.header("cache-control", "no-store")
    return broker.personalSecrets.list(user.id)
  })
  app.put(path, { bodyLimit: 32_768 }, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send()
    const parsed = z.object({
      name: SecretName, value: z.string().min(1).max(8192).refine(value => !value.includes("\0")).nullable(), host: SecretHost.optional(),
    }).strict().safeParse(request.body)
    if (!parsed.success) {
      const error = parsed.error.issues.some(issue => issue.path[0] === "host")
        ? "Enter a host such as api.example.com, without https:// or a path." : "Invalid secret name or value."
      return reply.code(400).send({ error })
    }
    const { name, value, host } = parsed.data
    if (host && value && !/^[\x20-\x7e]+$/.test(value)) return reply.code(400).send({ error: "A secret with a host is sent in a header, so it has to be one line of plain text." })
    await broker.personalSecrets.change(user.id, name, value, host)
    return { ok: true }
  })

  void app.register(async routes => {
    for (const service of ["git-upload-pack", "git-receive-pack"]) {
      routes.addContentTypeParser(`application/x-${service}-request`, { parseAs: "buffer" }, (_request, payload, done) => done(null, payload))
    }
    type Service = "info/refs" | "git-upload-pack" | "git-receive-pack"
    const uploadLimit = 4_194_304
    const receiveLimit = 64 * 1024 * 1024
    const recordOversizedPush = async (receive: boolean, error: { code?: string }) => {
      if (receive && error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        trace.getActiveSpan()?.setAttribute("moyai.git.relay.error_class", "request_body_limit")
      }
    }
    const handleRelayError = async (receive: boolean, request: FastifyRequest, reply: FastifyReply, error: Error & { code?: string }) => {
      if (!receive || error.code !== "FST_ERR_CTP_BODY_TOO_LARGE" || request.raw.complete || request.raw.destroyed ||
        request.headers["transfer-encoding"] !== "chunked") throw error
      // Flush the status now, but keep the socket open while Git finishes uploading.
      reply.hijack()
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) reply.raw.setHeader(name, value)
      }
      reply.raw.writeHead(413, { connection: "close", "content-length": 0 })
      reply.raw.flushHeaders()
      await drainOversizedPush(request.raw)
      if (!reply.raw.destroyed) reply.raw.end()
    }
    const handle = async (request: FastifyRequest<{ Querystring: { service?: string }; Body: Buffer }>, reply: FastifyReply,
      service: Service, path: string) => {
      const method = service === "info/refs" ? "GET" : "POST"
      const token = request.headers.authorization
      if (!token?.startsWith("Bearer ")) return reply.code(401).send()
      const repository = GitRepository.safeParse(path)
      const receive = method === "GET" ? request.query.service === "git-receive-pack" : service === "git-receive-pack"
      const operation = receive ? "git-receive-pack" : "git-upload-pack"
      if (!repository.success || (method === "GET" ? request.query.service !== operation
        : request.headers["content-type"] !== `application/x-${operation}-request` || !Buffer.isBuffer(request.body)
          || (!receive && request.body.length > uploadLimit))) {
        return reply.code(400).send()
      }
      const headers = new Headers()
      if (method === "POST") headers.set("content-type", "application/x-git-upload-pack-request")
      // Git gzips larger fetch requests; the upstream rejects the bytes without this header.
      if (request.headers["content-encoding"] === "gzip") headers.set("content-encoding", "gzip")
      if (request.headers["git-protocol"] === "version=2") headers.set("git-protocol", "version=2")
      const span = receive ? trace.getActiveSpan() : undefined
      if (receive && method === "POST") span?.setAttribute("moyai.git.relay.request_bytes", request.body.length)
      let failureClass = "relay_internal"
      try {
        const signal = AbortSignal.timeout(120_000)
        const repo = repository.data
        const response = receive ? await broker.github.gitWrite(token.slice(7), repo, method === "POST" ? request.body : undefined, signal,
          kind => { failureClass = kind })
          : await broker.github.gitRead(token.slice(7), repo, method === "GET" ? "info/refs" : "git-upload-pack", {
          method, headers, body: method === "POST" ? new Uint8Array(request.body) : undefined,
          signal,
        })
        if (!response) return reply.code(403).send()
        span?.setAttribute("moyai.git.relay.upstream_status", response.status)
        if (!response.ok || !response.body) {
          await response.body?.cancel()
          span?.setAttribute("moyai.git.relay.error_class", response.ok ? "upstream_missing_body" : "upstream_http")
          return reply.code(response.status >= 400 && response.status < 500 ? response.status : 502).send()
        }
        reply.header("cache-control", "no-store").type(`application/x-${operation}-${method === "GET" ? "advertisement" : "result"}`)
        const source = Readable.fromWeb(response.body)
        if (!receive) return reply.send(source)
        return reply.send(Readable.from((async function* () {
          try {
            yield* source
          } catch {
            span?.setAttribute("moyai.git.relay.error_class", signal.aborted ? "upstream_timeout" : "upstream_stream")
            throw new Error("Git upstream response interrupted.")
          }
        })()))
      } catch (error) {
        span?.setAttribute("moyai.git.relay.error_class", failureClass)
        return reply.code(error instanceof GitHubAccessError ? error.statusCode : 502).send()
      }
    }
    for (const [method, service] of [["GET", "info/refs"], ["POST", "git-upload-pack"], ["POST", "git-receive-pack"]] as const) {
      routes.route<{ Params: { owner: string; repo: string }; Querystring: { service?: string }; Body: Buffer }>({
        method, url: `/api/internal/git/:owner/:repo/${service}`, bodyLimit: service === "git-receive-pack" ? receiveLimit : uploadLimit,
        onError: (_request, _reply, error) => recordOversizedPush(service === "git-receive-pack", error),
        errorHandler: (error, request, reply) => handleRelayError(service === "git-receive-pack", request, reply, error),
        handler: (request, reply) => handle(request, reply, service, `${request.params.owner}/${request.params.repo}`),
      })
    }
    // Host-qualified repositories (GitLab "host/group/sub/project.git") have more path segments.
    for (const method of ["GET", "POST"] as const) {
      routes.route<{ Params: { "*": string }; Querystring: { service?: string }; Body: Buffer }>({
        method, url: "/api/internal/git/*", bodyLimit: method === "GET" ? uploadLimit : receiveLimit,
        onError: (request, _reply, error) => recordOversizedPush(method === "POST" && request.params["*"].endsWith("/git-receive-pack"), error),
        errorHandler: (error, request, reply) => handleRelayError(method === "POST" && request.params["*"].endsWith("/git-receive-pack"), request, reply, error),
        handler: (request, reply) => {
          const path = request.params["*"]
          const service = (method === "GET" ? ["info/refs"] : ["git-upload-pack", "git-receive-pack"] as const)
            .find(name => path.endsWith(`/${name}`)) as Service | undefined
          if (!service) return reply.code(404).send()
          return handle(request, reply, service, path.slice(0, -service.length - 1))
        },
      })
    }
  })

  void app.register(async routes => {
    routes.removeAllContentTypeParsers()
    routes.addContentTypeParser("*", { parseAs: "buffer" }, (_request, payload, done) => done(null, payload))
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
      routes.route<{ Params: { "*": string }; Body: Buffer }>({
        method,
        url: "/api/internal/github/api/*",
        bodyLimit: 10 * 1024 * 1024,
        async handler(request, reply) {
          const auth = request.headers.authorization
          const token = auth?.startsWith("Bearer ") ? auth.slice(7) : auth?.startsWith("token ") ? auth.slice(6) : undefined
          if (!token) return reply.code(401).send()
          const rawUrl = request.raw.url ?? ""
          const prefix = "/api/internal/github/api"
          const headerPath = typeof request.headers["x-moyai-github-path"] === "string"
            ? request.headers["x-moyai-github-path"].trim()
            : ""
          const apiPath = headerPath.startsWith("/")
            ? headerPath
            : rawUrl.startsWith(prefix) ? rawUrl.slice(prefix.length) || "/" : `/${request.params["*"]}`
          const headers: Record<string, string> = {}
          for (const key of ["accept", "content-type", "if-none-match", "if-modified-since", "x-github-api-version"]) {
            const value = request.headers[key]
            if (typeof value === "string") headers[key] = value
          }
          try {
            const response = await broker.github.githubApi(token, apiPath, {
              method: request.method,
              headers,
              body: request.method !== "GET" && request.method !== "HEAD" && Buffer.isBuffer(request.body) && request.body.length > 0
                ? new Uint8Array(request.body) : undefined,
              signal: AbortSignal.timeout(60_000),
            })
            if (!response) return reply.code(403).send({ message: "Forbidden" })
            reply.code(response.status).header("cache-control", "no-store")
            for (const key of ["content-type", "link", "etag", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "x-ratelimit-used", "x-oauth-scopes"]) {
              const value = response.headers.get(key)
              if (value) reply.header(key, value)
            }
            if (!response.body || request.method === "HEAD") {
              await response.body?.cancel()
              return reply.send()
            }
            return reply.send(Readable.fromWeb(response.body))
          } catch (error) {
            return reply.code(error instanceof GitHubAccessError ? error.statusCode : 502)
              .send({ message: error instanceof GitHubAccessError ? error.message : "GitHub API relay request failed." })
          }
        },
      })
    }
  })
}
