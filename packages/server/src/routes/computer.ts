import { Readable } from "node:stream"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { createWebSocketStream, WebSocket } from "ws"
import { ComputerActionSchema, ComputerStreamSchema } from "@moyai/shared"
import { applicationOrigin, getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { SessionLogin } from "../gateway/login.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"

const path = "/api/sessions/:id/computer"

export function registerComputerRoutes(
  app: FastifyInstance, config: AppConfig, store: Store, orchestrator: SessionOrchestrator, login?: SessionLogin,
) {
  // Recheck the session binding before forwarding and while streaming.
  async function target(request: FastifyRequest) {
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session || session.userId !== getRequestUser(request, config)?.id) return
    return orchestrator.computerTarget(session)
  }

  app.addHook("preHandler", async (request, reply) => {
    if (!request.routeOptions.url?.startsWith(path)) return
    const origin = request.headers.origin
    const expected = config.authMode === "dev" ? `${request.protocol}://${request.host}` : applicationOrigin(config)
    if (request.headers["sec-fetch-site"] === "cross-site" || ((origin || request.ws) && origin !== expected)) {
      return reply.code(403).send()
    }
    reply.header("cache-control", "private, no-store")
  })

  const forward = async (request: FastifyRequest, media?: string, signal = AbortSignal.timeout(30000)) => {
    const runner = await target(request)
    if (!runner) return
    const command = request.method === "POST" ? ComputerActionSchema.parse(request.body) : undefined
    return fetch(`${runner.endpoint}/computer${media ? "/media/" + media : ""}`, {
      method: request.method, redirect: "error", headers: {
        ...runner.headers, ...(command ? { "content-type": "application/json" } : {}),
        ...(media && request.headers.range && !request.headers["if-range"] ? { range: request.headers.range } : {}),
      },
      body: command && JSON.stringify(command), signal,
    }).catch(() => undefined)
  }

  app.route({
    method: ["GET", "POST"], url: path,
    async handler(request, reply) {
      const response = await forward(request)
      if (!response?.ok) {
        await response?.body?.cancel()
        if (response?.status === 409) return reply.code(409).send({ error: "Control changed. Refresh the desktop and try again." })
        return reply.code(503).send({ error: "Computer is unavailable. Check the active sandbox and try again." })
      }
      return response.json()
    },
  })

  app.route<{ Params: { media: string } }>({
    method: ["GET", "HEAD"], url: path + "/media/:media",
    async handler(request, reply) {
      const { media } = request.params
      if (!/^[a-f0-9-]{36}$/.test(media)) return reply.code(404).send()
      // Bound the wait for headers, then let the client finish or cancel the download.
      const download = new AbortController()
      reply.raw.once("close", () => download.abort())
      const timeout = setTimeout(() => download.abort(), 30000)
      const response = await forward(request, media, download.signal).finally(() => clearTimeout(timeout))
      const type = response?.headers.get("content-type")
      if (response?.status === 416) {
        await response.body?.cancel()
        const range = response.headers.get("content-range")
        if (range) reply.header("content-range", range)
        return reply.code(416).send()
      }
      if (!response?.ok || (type !== "image/png" && type !== "video/mp4")) {
        await response?.body?.cancel()
        return reply.code(404).send()
      }
      for (const name of ["accept-ranges", "content-range", "content-length"]) {
        const value = response.headers.get(name)
        if (value) reply.header(name, value)
      }
      return reply.code(response.status).type(type).header("x-content-type-options", "nosniff")
        .send(response.body ? Readable.fromWeb(response.body) : undefined)
    },
  })

  app.get(path + "/stream", { websocket: true }, async (socket, request) => {
    const query = ComputerStreamSchema.safeParse(request.query)
    const { id } = request.params as { id: string }
    const user = getRequestUser(request, config)
    const session = await store.getSession(id)
    if (!query.success || !user || !session || session.userId !== user.id || session.writerEpoch !== query.data.epoch) {
      return socket.close(1008)
    }
    const runner = await orchestrator.computerTarget(session)
    if (!runner || socket.readyState !== WebSocket.OPEN) return socket.close(1008)
    const url = new URL(`${runner.endpoint}/computer/stream`)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    for (const [k, v] of Object.entries(query.data)) url.searchParams.set(k, String(v))
    const remote = new WebSocket(url, { headers: runner.headers, handshakeTimeout: 10000, perMessageDeflate: false })
    const close = () => {
      clearInterval(heartbeat)
      remote.terminate()
      socket.terminate()
    }
    let alive = true
    socket.on("pong", () => { alive = true })
    const heartbeat = setInterval(async () => {
      if (!alive) return close()
      alive = false
      socket.ping()
      try {
        const current = await store.getSession(id)
        const viewer = login ? await login.identify(request.cookies[login.sessionCookie]) : getRequestUser(request, config)
        if (!current || current.userId !== viewer?.id || current.sandboxId !== session.sandboxId ||
            current.writerEpoch !== session.writerEpoch) close()
      } catch { close() }
    }, 5000)
    for (const ws of [remote, socket]) {
      ws.on("error", close)
      ws.once("close", close)
    }
    remote.once("open", () => {
      const view = createWebSocketStream(socket)
      const display = createWebSocketStream(remote)
      view.on("error", close)
      display.on("error", close)
      view.pipe(display).pipe(view)
    })
  })
}
