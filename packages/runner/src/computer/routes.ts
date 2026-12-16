import { randomBytes } from "node:crypto"
import type { FastifyInstance } from "fastify"
import websocket from "@fastify/websocket"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { ComputerActionSchema, ComputerStreamSchema, type RunnerTurnRequest } from "@moyai/shared"
import { StaleWriterError } from "../activity.js"
import { Computer } from "./computer.js"
import { computerMcp } from "./mcp.js"

// The human connection uses a separate capability bound to this session and
// writer epoch. The adapter receives only the short-lived MCP capability.
export function registerComputer(app: FastifyInstance, workspaceDir = "/workspace") {
  let computer = new Computer(workspaceDir)
  let ownerKey: string | undefined
  let epoch: number | undefined
  let current: { token: string; signal: AbortSignal; end: () => void } | undefined

  void app.register(websocket, { options: { maxPayload: 1024 * 1024 } })
  void app.register(async routes => {
    routes.post("/computer/mcp", async (request, reply) => {
      if (!current || current.signal.aborted || request.headers.authorization !== `Bearer ${current.token}`) {
        return reply.code(403).send()
      }
      const connection = new AbortController()
      reply.raw.once("close", () => connection.abort())
      const server = computerMcp(computer, AbortSignal.any([current.signal, connection.signal]))
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      await server.connect(transport)
      reply.hijack()
      try {
        await transport.handleRequest(request.raw, reply.raw, request.body)
      } finally {
        await server.close()
      }
    })
  })

  void app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      reply.header("cache-control", "no-store")
      if (!ownerKey || request.headers["x-moyai-computer"] !== ownerKey) return reply.code(403).send()
    })
    routes.get("/computer", async () => computer.state())
    routes.post("/computer", async (request, reply) => {
      const command = ComputerActionSchema.safeParse(request.body)
      if (!command.success) return reply.code(400).send()
      return computer.action(command.data)
    })
    routes.route<{ Params: { id: string } }>({
      method: ["GET", "HEAD"], url: "/computer/media/:id",
      async handler(request, reply) {
        const file = await computer.readMedia(request.params.id)
        if (!file) return reply.code(404).send()
        // Browsers seek to the MP4 index before playback. Serve a single byte
        // range from the already verified file descriptor, never a reopened path.
        const { handle, size, type } = file
        reply.type(type).header("accept-ranges", "bytes")
        if (request.method === "HEAD") {
          await handle.close()
          return reply.header("content-length", size).send()
        }
        const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.range ?? "")
        if (range && (range[1] || range[2]) && !request.headers["if-range"]) {
          const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
          const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
          if (start > end) {
            await handle.close()
            return reply.code(416).header("content-range", `bytes */${size}`).send()
          }
          reply.code(206).header("content-range", `bytes ${start}-${end}/${size}`)
          return reply.header("content-length", end - start + 1).send(handle.createReadStream({ start, end }))
        }
        return reply.header("content-length", size).send(handle.createReadStream({ end: Math.max(0, size - 1) }))
      },
    })
    routes.get("/computer/stream", { websocket: true }, (socket, request) => {
      const params = ComputerStreamSchema.safeParse(request.query)
      if (!params.success || epoch !== params.data.epoch) return socket.close(1008)
      const { clientId, mode } = params.data
      socket.on("error", () => socket.terminate())
      void computer.connect(socket, clientId, mode).catch(() => socket.close(1008))
    })
  })
  app.addHook("onClose", async () => computer.close())

  return {
    get busy() { return computer.busy },
    get hasHumanControl() { return computer.hasHumanControl },
    readCapture(path: string) { return current && !current.signal.aborted ? computer.readCapture(path) : undefined },
    async reset() {
      ownerKey = undefined
      epoch = undefined
      current?.end()
      current = undefined
      await computer.close()
      computer = new Computer(workspaceDir)
    },
    begin(req: RunnerTurnRequest, signal: AbortSignal) {
      if (!req.computerKey) return
      if (ownerKey && ownerKey !== req.computerKey) throw new StaleWriterError("Desktop binding changed")
      ownerKey = req.computerKey
      epoch = req.writerEpoch
      const addr = app.server.address()
      if (!addr || typeof addr === "string") return
      const turn = new AbortController()
      current = { token: randomBytes(32).toString("hex"), signal: AbortSignal.any([signal, turn.signal]), end: () => turn.abort() }
      return { url: `http://localhost:${addr.port}/computer/mcp`, token: current.token }
    },
    async end() {
      if (!current) return
      current.end()
      current = undefined
      await computer.finishTurn()
    },
  }
}
