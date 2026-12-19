import { createHmac, timingSafeEqual } from "node:crypto"
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify"
import cookie from "@fastify/cookie"
import fastifyRateLimit from "@fastify/rate-limit"
import websocket from "@fastify/websocket"
import { WebSocket } from "ws"
import { previewCookie, previewHeaders, proxyPreviewHttp, runnerPreviewPath } from "@moyai/shared/preview-http"
import { applicationOrigin, getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { publishedPreview } from "./publications.js"

const exchangePath = "/_moyai_preview/authorize"
const ticketAge = 30
const cookieAge = 20 * 60

type Claim = { kind: "ticket" | "cookie"; id: string; sessionId: string; userId: string; expires: number }

function signature(config: AppConfig, claim: string) {
  return createHmac("sha256", config.authProxySecret ?? config.sessionSecret)
    .update("moyai-preview-v1\0" + config.previewDomain + "\0" + claim).digest("base64url")
}

function sign(config: AppConfig, claim: Omit<Claim, "expires">, seconds: number) {
  const data = Buffer.from(JSON.stringify({ ...claim, expires: Date.now() + seconds * 1000 })).toString("base64url")
  return `${data}.${signature(config, data)}`
}

function verify(config: AppConfig, raw: string | undefined, id: string, kind: Claim["kind"]) {
  if (!raw || raw.length > 2048) return
  const [data, mac, extra] = raw.split(".")
  if (!data || !mac || extra !== undefined) return
  const expected = signature(config, data)
  if (mac.length !== expected.length || Buffer.byteLength(mac) !== expected.length ||
      !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return
  try {
    const claim = JSON.parse(Buffer.from(data, "base64url").toString()) as Claim
    if (claim.kind === kind && claim.id === id && claim.expires > Date.now() && claim.sessionId && claim.userId) return claim
  } catch { /* Invalid ticket. */ }
}

export function registerPreviewLink(app: FastifyInstance, config: AppConfig, store: Store) {
  if (!config.previewDomain) return
  app.post<{ Params: { id: string; previewId: string } }>(
    "/api/sessions/:id/previews/:previewId/access", async (request, reply) => {
      const user = getRequestUser(request, config)
      const { id, previewId } = request.params
      const session = await store.getSession(id)
      const preview = await publishedPreview(store, id, previewId)
      if (!user || !session || session.userId !== user.id || !preview) return reply.code(404).send()
      if (!session.sandboxId || !session.sandboxEndpoint || session.status === "archived") return { stopped: true }
      const origin = `https://${previewId}.${config.previewDomain}`
      const url = new URL(exchangePath, origin)
      url.searchParams.set("ticket", sign(config, { kind: "ticket", id: previewId, sessionId: id, userId: user.id }, ticketAge))
      return reply.header("cache-control", "no-store").send({ url: url.href, origin, stopped: false })
    },
  )
}

export async function createPreviewServer(config: AppConfig, store: Store, orchestrator: SessionOrchestrator) {
  if (!config.previewDomain) return
  const ui = applicationOrigin(config)
  const host = new URL(ui).hostname
  if ((config.authProxySecret ?? config.sessionSecret).length < 32 || host.endsWith("." + config.previewDomain)) {
    throw new Error("Preview hosts must exclude the Moyai UI and require a session secret of at least 32 characters.")
  }
  const app = Fastify({ bodyLimit: 16 * 1024 * 1024 })
  await app.register(cookie)
  await app.register(fastifyRateLimit, { global: false })
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } })
  app.removeAllContentTypeParsers()
  app.addContentTypeParser("*", (_request, payload, done) => done(null, payload))

  const idOf = (request: FastifyRequest) => {
    const hostname = request.host.toLowerCase()
    const suffix = "." + config.previewDomain
    const id = hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : ""
    return /^[a-f0-9]{32}-[a-f0-9]{16}$/.test(id) ? id : undefined
  }

  async function authority(request: FastifyRequest, kind: Claim["kind"], raw?: string) {
    const id = idOf(request)
    const claim = id && verify(config, raw, id, kind)
    if (!claim) return
    const session = await store.getSession(claim.sessionId)
    if (!session || session.userId !== claim.userId || session.status === "archived") return
    const preview = await publishedPreview(store, session.id, claim.id)
    if (!preview) return
    return { session, preview, claim }
  }

  app.addHook("onRequest", async (request, reply) => {
    if (!idOf(request)) return reply.code(404).send()
    reply.header("cache-control", "private, no-store").header("referrer-policy", "no-referrer")
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", `frame-ancestors ${ui}; worker-src 'none'`)
    if ((request.ws || !["GET", "HEAD"].includes(request.method))
        && request.headers.origin !== `https://${request.host}`) return reply.code(403).send()
  })
  app.get<{ Querystring: { ticket?: string } }>(exchangePath, {
    config: { rateLimit: { max: 600, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const grant = await authority(request, "ticket", request.query.ticket)
    if (!grant) return reply.code(403).send("Preview access expired. Reopen it in Moyai.")
    const { claim } = grant
    const token = sign(config, { ...claim, kind: "cookie" }, cookieAge)
    return reply.setCookie(previewCookie, token, {
      path: "/", secure: true, sameSite: "lax", httpOnly: true, maxAge: cookieAge,
    }).redirect("/", 303)
  })

  async function resolve(request: FastifyRequest) {
    const grant = await authority(request, "cookie", request.cookies[previewCookie])
    if (!grant) return { error: 403 as const }
    if (!request.url.startsWith("/") || request.url.startsWith("//")) return { error: 400 as const }
    const runner = await orchestrator.previewTarget(grant.session).catch(() => undefined)
    if (!runner) return { error: 410 as const }
    const endpoint = new URL(runner.endpoint)
    const path = endpoint.pathname.replace(/\/$/, "") + runnerPreviewPath + request.url
    const headers = { ...previewHeaders(request.headers), ...runner.headers, "x-moyai-preview-port": String(grant.preview.port) }
    return { grant, path, headers, endpoint }
  }

  async function handler(request: FastifyRequest, reply: FastifyReply) {
      const target = await resolve(request)
      if (target.error) return reply.code(target.error).send(target.error === 410
        ? "Preview stopped — app not running. Reopen the preview tab in Moyai to resume."
        : "Preview unavailable. Reopen it in Moyai.")
      await proxyPreviewHttp(request, reply, target.endpoint, target.path, target.headers, headers => {
        headers["cache-control"] = "private, no-store"
        headers["referrer-policy"] = "no-referrer"
        const csp = headers["content-security-policy"]
        headers["content-security-policy"] = [`frame-ancestors ${ui}; worker-src 'none'`, ...(csp ? [String(csp)] : [])].join(", ")
      })
      return reply
  }
  app.route({ method: ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"], url: "/*", handler })
  app.route({
    method: "GET", url: "/*", handler,
    wsHandler(socket, request) {
      socket.on("error", () => socket.terminate())
      socket.pause()
      void resolve(request).then(target => {
        if (target.error || socket.readyState !== WebSocket.OPEN) return socket.close(1008)
        const { "sec-websocket-key": _key, "sec-websocket-protocol": _protocol, "sec-websocket-version": _version,
          "sec-websocket-extensions": _extensions, ...headers } = target.headers
        const protocol = target.endpoint.protocol === "https:" ? "wss" : "ws"
        const upstream = new WebSocket(protocol + "://" + target.endpoint.host + target.path, socket.protocol || undefined,
          { headers, perMessageDeflate: false, handshakeTimeout: 10_000 })
        upstream.once("open", () => socket.resume())
        const stop = () => { clearInterval(timer); upstream.terminate(); socket.terminate() }
        const timer = setInterval(() => {
          void store.getSession(target.grant.session.id).then(current => {
            if (!current || current.sandboxId !== target.grant.session.sandboxId ||
                current.writerEpoch !== target.grant.session.writerEpoch || current.status === "archived" ||
                current.userId !== target.grant.session.userId || target.grant.claim.expires <= Date.now()) stop()
          }).catch(stop)
        }, 5000)
        socket.once("close", stop)
        upstream.on("error", stop).once("close", stop)
        socket.on("message", (data, binary) => {
          if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount > 1024 * 1024) return stop()
          upstream.send(data, { binary }, error => { if (error) stop() })
        })
        upstream.on("message", (data, binary) => {
          if (socket.bufferedAmount > 1024 * 1024) return stop()
          socket.send(data, { binary }, error => { if (error) stop() })
        })
      }).catch(() => socket.close(1011))
    },
  })
  return app
}
