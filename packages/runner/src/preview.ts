import { timingSafeEqual } from "node:crypto"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { PreviewPort } from "@moyai/shared"
import { previewHeaders, previewPortKey, proxyPreviewHttp, runnerPreviewPath } from "@moyai/shared/preview-http"
import { WebSocket } from "ws"
import { isAcpRelayPort } from "./acp-relay.js"

export function registerRunnerPreview(app: FastifyInstance, ownsWorkspace: (id: string, epoch: number) => boolean) {
  let binding: { id: string; epoch: number; key: string } | undefined
  const available = (candidate: typeof binding) => candidate === binding && Boolean(candidate && ownsWorkspace(candidate.id, candidate.epoch))
  const resolve = (request: FastifyRequest) => {
    const port = PreviewPort.safeParse(Number(request.headers["x-moyai-preview-port"]))
    const supplied = request.headers["x-moyai-preview-key"]
    if (!port.success || isAcpRelayPort(port.data) || !binding || !available(binding) || typeof supplied !== "string") return
    const key = Buffer.from(previewPortKey(binding.key, port.data))
    const received = Buffer.from(supplied)
    if (received.length !== key.length || !timingSafeEqual(received, key)) return
    const address = app.server.address()
    if (typeof address === "object" && address?.port === port.data) return
    const path = request.url.slice(runnerPreviewPath.length)
    if (!path.startsWith("/") || path.startsWith("//")) return
    const host = `localhost:${port.data}`
    const headers = { ...previewHeaders(request.headers), host }
    if (headers.origin) headers.origin = `http://${host}`
    return { path, headers, endpoint: new URL(`http://127.0.0.1:${port.data}`), binding }
  }
  void app.register(async routes => {
    routes.removeAllContentTypeParsers()
    routes.addContentTypeParser("*", (_request, payload, done) => done(null, payload))
    async function handler(request: FastifyRequest, reply: FastifyReply) {
        const target = resolve(request)
        if (!target) return reply.code(404).send()
        await proxyPreviewHttp(request, reply, target.endpoint, target.path, target.headers, headers => {
          const location = headers.location
          if (!location) return
          try {
            const url = new URL(location)
            if (["127.0.0.1", "localhost", "0.0.0.0", "[::1]"].includes(url.hostname) &&
                url.port === target.endpoint.port && url.protocol === "http:") {
              headers.location = url.pathname + url.search + url.hash
            }
          } catch { /* Relative redirect. */ }
        })
        return reply
    }
    const url = runnerPreviewPath + "/*"
    routes.route({ method: ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"], url, handler })
    routes.route({
      method: "GET", url, handler,
      wsHandler(socket, request) {
        const target = resolve(request)
        if (!target) return socket.close(1008)
        const { "sec-websocket-key": _key, "sec-websocket-protocol": _protocol, "sec-websocket-version": _version,
          "sec-websocket-extensions": _extensions, ...headers } = target.headers
        const upstream = new WebSocket("ws://" + target.endpoint.host + target.path, socket.protocol || undefined, {
          headers, perMessageDeflate: false, handshakeTimeout: 10_000,
        })
        socket.pause()
        upstream.once("open", () => socket.resume())
        const stop = () => { clearInterval(timer); upstream.terminate(); socket.terminate() }
        const timer = setInterval(() => { if (!available(target.binding)) stop() }, 1000)
        socket.on("error", stop).once("close", stop)
        upstream.on("error", stop).once("close", stop)
        socket.on("message", (data, binary) => {
          if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount > 1024 * 1024) return stop()
          upstream.send(data, { binary }, error => { if (error) stop() })
        })
        upstream.on("message", (data, binary) => {
          if (socket.bufferedAmount > 1024 * 1024) return stop()
          socket.send(data, { binary }, error => { if (error) stop() })
        })
      },
    })
  })
  return {
    bind(id: string, epoch: number, key?: string) {
      if (binding?.id === id && binding.epoch === epoch && binding.key === key) return
      binding = key ? { id, epoch, key } : undefined
    },
  }
}
