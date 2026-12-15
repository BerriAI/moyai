import { randomBytes } from "node:crypto"
import { createReadStream } from "node:fs"
import type { FastifyInstance } from "fastify"
import websocket from "@fastify/websocket"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { ComputerActionSchema, ComputerStreamSchema, type RunnerTurnRequest } from "@moyai/shared"
import { StaleWriterError } from "../activity.js"
import { Computer } from "./computer.js"
import { computerMcp } from "./mcp.js"

// The human connection uses a separate capability bound to this session and
// writer epoch. The adapter receives only the short-lived MCP capability.
export function registerComputer(app: FastifyInstance) {
  let computer = new Computer()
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
    routes.get<{ Params: { id: string } }>("/computer/media/:id", async (request, reply) => {
      const path = computer.mediaPath(request.params.id)
      if (!path) return reply.code(404).send()
      return reply.type(path.endsWith(".png") ? "image/png" : "video/mp4").send(createReadStream(path))
    })
    routes.get("/computer/stream", { websocket: true }, (socket, request) => {
      const params = ComputerStreamSchema.safeParse(request.query)
      if (!params.success || epoch !== params.data.epoch) return socket.close(1008)
      const { clientId, mode } = params.data
      socket.on("error", () => socket.terminate())
      void computer.connect(socket, clientId, mode === "control").catch(() => socket.close(1008))
    })
  })
  app.addHook("onClose", async () => computer.close())

  return {
    get busy() { return computer.busy },
    async reset() {
      ownerKey = undefined
      epoch = undefined
      current?.end()
      current = undefined
      await computer.close()
      computer = new Computer()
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
