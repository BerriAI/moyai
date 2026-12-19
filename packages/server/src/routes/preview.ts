import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify"
import cookie from "@fastify/cookie"
import fastifyRateLimit from "@fastify/rate-limit"
import websocket from "@fastify/websocket"
import { WebSocket } from "ws"
import { previewCookie, previewFrameHeaders, previewHeaders, previewPortKey, proxyPreviewHttp, runnerPreviewPath } from "@moyai/shared/preview-http"
import { applicationOrigin, getRequestUser, usesDirectory } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { publishedPreview } from "./publications.js"

const exchangePath = "/_moyai_preview/authorize"
const previewAccessPath = "/api/sessions/:id/previews/:previewId/access"
const previewOpenPath = "/api/previews/:previewId/open"
const previewHostId = /^([a-f0-9]{32}-[a-f0-9]{16})(?:-([1-9][0-9]{3,4}))?$/
const ticketAge = 30
const cookieAge = 20 * 60
const cookieAbsoluteAge = 8 * 60 * 60

type Identity = { id: string; sessionId: string; userId: string; epoch?: number; port?: number }
type Grant = Identity & ({ kind: "ticket"; nonce: string; destination: string } | { kind: "cookie"; renewUntil: number })
type Claim = Grant & { expires: number }

function previewDestination(raw = "/") {
  if (typeof raw !== "string" || raw.length > 1_024 || !raw.startsWith("/") || raw.startsWith("//") || /[\\\s\p{Cc}]/u.test(raw)) return
  const parsed = new URL(raw, "https://preview.invalid")
  if (parsed.pathname.startsWith("//") || parsed.pathname.startsWith("/_moyai_preview/")) return
  return parsed.pathname + parsed.search + parsed.hash
}

function signature(config: AppConfig, claim: string) {
  return createHmac("sha256", config.authProxySecret ?? config.sessionSecret)
    .update("moyai-preview-v1\0" + config.previewDomain + "\0" + claim).digest("base64url")
}

function sign(config: AppConfig, claim: Grant, seconds: number) {
  const data = Buffer.from(JSON.stringify({ ...claim, expires: Date.now() + seconds * 1000 })).toString("base64url")
  return `${data}.${signature(config, data)}`
}

function verify(config: AppConfig, raw: string | undefined, id: string, kind: Claim["kind"]) {
  if (typeof raw !== "string" || !raw || raw.length > 4096) return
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

function setPreviewCookie(reply: FastifyReply, config: AppConfig, grant: Extract<Grant, { kind: "cookie" }>) {
  const maxAge = Math.min(cookieAge, Math.ceil((grant.renewUntil - Date.now()) / 1000))
  return reply.setCookie(previewCookie, sign(config, grant, maxAge), {
    path: "/", secure: true, sameSite: "none", partitioned: true, httpOnly: true, maxAge,
  })
}

export function registerPreviewLink(app: FastifyInstance, config: AppConfig, store: Store) {
  if (!config.previewDomain) return
  const authorize = async (request: FastifyRequest<{
    Params: { id: string; previewId: string }; Querystring: { path?: string; port?: string }
  }>, reply: FastifyReply) => {
      const user = getRequestUser(request, config)
      const { id, previewId } = request.params
      if (!user) return reply.code(404).send()
      const session = await store.getSession(id)
      if (!session || session.userId !== user.id || session.status === "archived") return reply.code(404).send()
      const preview = await publishedPreview(store, id, previewId)
      if (!preview) return reply.code(404).send()
      const destination = previewDestination(request.query.path)
      if (!destination) return reply.code(400).send()
      const port = request.query.port === undefined ? undefined : Number(request.query.port)
      if (port !== undefined && !(preview.ports ?? [preview.port]).includes(port)) return reply.code(404).send()
      if (!session.sandboxId || !session.sandboxEndpoint) return request.method === "GET"
        ? reply.redirect(`/sessions/${encodeURIComponent(id)}#panel=preview%3A${encodeURIComponent(previewId)}`, 303)
        : { stopped: true }
      const account = usesDirectory(config) ? await store.getUser(user.id) : null
      if (usesDirectory(config) && (!account || account.disabled)) return reply.code(404).send()
      const origin = `https://${previewId}${port === undefined ? "" : "-" + port}.${config.previewDomain}`
      const url = new URL(exchangePath, origin)
      url.searchParams.set("ticket", sign(config, {
        kind: "ticket", id: previewId, sessionId: id, userId: user.id, epoch: account?.sessionEpoch,
        nonce: randomUUID(), destination, port,
      }, ticketAge))
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer")
      return request.method === "GET" ? reply.redirect(url.href, 303) : reply.send({ url: url.href, origin, stopped: false })
  }
  app.post(previewAccessPath, { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, authorize)
  app.get(previewAccessPath, { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, authorize)
  app.get<{ Params: { previewId: string }; Querystring: { path?: string; port?: string } }>(
    previewOpenPath, { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (request, reply) => {
      const user = getRequestUser(request, config)
      const preview = request.params.previewId
      if (!user || !previewHostId.test(preview)) return reply.code(404).send()
      const destination = previewDestination(request.query.path)
      if (!destination) return reply.code(400).send()
      const id = await store.previewSessionId(preview, user.id)
      if (!id) return reply.code(404).send()
      const path = previewAccessPath.replace(":id", encodeURIComponent(id)).replace(":previewId", preview)
      const query = new URLSearchParams({ path: destination })
      if (request.query.port !== undefined) query.set("port", request.query.port)
      return reply.header("referrer-policy", "no-referrer").redirect(`${path}?${query}`, 303)
    })
}

export async function createPreviewServer(config: AppConfig, store: Store, orchestrator: SessionOrchestrator) {
  if (!config.previewDomain) return
  const ui = applicationOrigin(config)
  const host = new URL(ui).hostname
  if ((config.authProxySecret ?? config.sessionSecret).length < 32 || host === config.previewDomain ||
      host.endsWith("." + config.previewDomain) || (config.previewDomain.endsWith("." + host) && !ui.startsWith("https://"))) {
    throw new Error("A preview domain must not contain the Moyai UI. Nested previews require an HTTPS UI, and previews require a session secret of at least 32 characters.")
  }
  const app = Fastify({ bodyLimit: 16 * 1024 * 1024 })
  await app.register(cookie)
  await app.register(fastifyRateLimit, { global: false })
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } })
  app.removeAllContentTypeParsers()
  app.addContentTypeParser("*", (_request, payload, done) => done(null, payload))

  const idOf = (request: FastifyRequest) => {
    const hostname = request.hostname.toLowerCase()
    const suffix = "." + config.previewDomain
    const id = hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : ""
    const match = previewHostId.exec(id)
    return match ? { id: match[1], port: match[2] === undefined ? undefined : Number(match[2]) } : undefined
  }

  async function currentAccount(claim: Claim) {
    if (!usesDirectory(config)) return true
    const account = await store.getUser(claim.userId)
    return account && !account.disabled && claim.epoch === account.sessionEpoch
  }

  async function authority(request: FastifyRequest, kind: Claim["kind"], raw?: string) {
    const host = idOf(request)
    const claim = host && verify(config, raw, host.id, kind)
    if (!claim || !host || claim.port !== host.port) return
    const [session, activeAccount] = await Promise.all([store.getSession(claim.sessionId), currentAccount(claim)])
    if (!activeAccount || !session || session.userId !== claim.userId || session.status === "archived") return
    const preview = await publishedPreview(store, session.id, claim.id)
    if (!preview || (host.port !== undefined && !(preview.ports ?? [preview.port]).includes(host.port))) return
    return { session, port: host.port ?? preview.port, claim }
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
    const claim = grant?.claim
    const destination = claim?.kind === "ticket" && previewDestination(claim.destination)
    if (!claim || claim.kind !== "ticket" || !destination || !claim.nonce ||
        !await store.consumePreviewTicket(claim.nonce, claim.expires)) {
      return reply.code(403).send("Preview access expired. Reopen it in Moyai.")
    }
    return setPreviewCookie(reply, config, {
      kind: "cookie", id: claim.id, sessionId: claim.sessionId, userId: claim.userId, epoch: claim.epoch, port: claim.port,
      renewUntil: Date.now() + cookieAbsoluteAge * 1000,
    }).redirect(destination, 303)
  })

  async function resolve(request: FastifyRequest) {
    const grant = await authority(request, "cookie", request.cookies[previewCookie])
    if (!grant) return { error: 403 as const }
    if (!request.url.startsWith("/") || request.url.startsWith("//")) return { error: 400 as const }
    const runner = await orchestrator.previewTarget(grant.session).catch(() => undefined)
    if (!runner) return { error: 410 as const }
    const endpoint = new URL(runner.endpoint)
    const path = endpoint.pathname.replace(/\/$/, "") + runnerPreviewPath + request.url
    const headers = {
      ...previewHeaders(request.headers), ...runner.headers,
      "x-moyai-preview-key": previewPortKey(runner.headers["x-moyai-preview-key"], grant.port),
      "x-moyai-preview-port": String(grant.port),
    }
    return { grant, path, headers, endpoint }
  }

  async function handler(request: FastifyRequest, reply: FastifyReply) {
      const target = await resolve(request)
      const unavailable = (status: number) => {
        const message = "Preview stopped — app not running. Reopen the preview tab in Moyai to resume."
        reply.code(status)
        if (request.headers["sec-fetch-dest"] !== "iframe") return void reply.send(message)
        return void reply.type("text/html; charset=utf-8")
          .header("content-security-policy", `frame-ancestors ${ui}; default-src 'none'; script-src 'unsafe-inline'`)
          .send(`<!doctype html><meta charset="utf-8"><script>parent.postMessage("moyai-preview-stopped", ${JSON.stringify(ui)})</script><p>${message}</p>`)
      }
      if (target.error === 403 && request.method === "GET" && request.headers["sec-fetch-mode"] === "navigate" &&
          request.headers["sec-fetch-dest"] === "document") {
        const destination = previewDestination(request.url)
        const preview = idOf(request)
        if (destination && preview) {
          const path = previewOpenPath.replace(":previewId", preview.id)
          const query = new URLSearchParams({ path: destination })
          if (preview.port !== undefined) query.set("port", String(preview.port))
          return reply.redirect(`${ui}${path}?${query}`, 303)
        }
      }
      if (target.error === 410) return unavailable(410)
      if (target.error) return reply.code(target.error).send("Preview unavailable. Reopen it in Moyai.")
      const claim = target.grant.claim
      if (claim.kind === "cookie" && claim.expires < Date.now() + 5 * 60_000 && claim.renewUntil > claim.expires) {
        setPreviewCookie(reply, config, claim)
      }
      await proxyPreviewHttp(request, reply, target.endpoint, target.path, target.headers, headers => {
        headers["cache-control"] = "private, no-store"
        headers["referrer-policy"] = "no-referrer"
        previewFrameHeaders(headers, ui)
      }, unavailable)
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
          void Promise.all([store.getSession(target.grant.session.id), currentAccount(target.grant.claim)]).then(([current, activeAccount]) => {
            if (!activeAccount || !current || current.sandboxId !== target.grant.session.sandboxId ||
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
