import type { FastifyInstance } from "fastify"
import { ComputerActionSchema, ComputerStreamSchema, type RunnerStreamEvent, type RunnerTurnRequest } from "@moyai/shared"
import { StaleWriterError } from "../activity.js"
import { registerTurnMcp } from "../turn-mcp.js"
import { Computer } from "./computer.js"
import { computerMcp } from "./mcp.js"

// The human connection uses a separate capability bound to this session and
// writer epoch. The adapter receives only the short-lived MCP capability.
export function registerComputer(app: FastifyInstance, workspaceDir = "/workspace") {
  let computer = new Computer(workspaceDir)
  let ownerKey: string | undefined
  let epoch: number | undefined
  let turn: AbortSignal | undefined

  const mcp = registerTurnMcp(app, "/computer/mcp")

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
    nativeTurn(req: RunnerTurnRequest, signal: AbortSignal, emit: (event: RunnerStreamEvent) => void) {
      return computer.nativeTurn(req, signal, emit)
    },
    get busy() { return computer.busy },
    get hasHumanControl() { return computer.hasHumanControl },
    helperPids() { return computer.helperPids() },
    readCapture(path: string) { return turn && !turn.aborted ? computer.readCapture(path) : undefined },
    async reset() {
      ownerKey = undefined
      epoch = undefined
      mcp.end()
      turn = undefined
      await computer.close()
      computer = new Computer(workspaceDir)
    },
    begin(req: RunnerTurnRequest, signal: AbortSignal) {
      if (!req.computerKey) return
      if (ownerKey && ownerKey !== req.computerKey) throw new StaleWriterError("Desktop binding changed")
      ownerKey = req.computerKey
      epoch = req.writerEpoch
      if (req.nativeClaude) return
      const endpoint = mcp.begin(signal, (active, reply) => {
        const connection = new AbortController()
        reply.raw.once("close", () => connection.abort())
        return computerMcp(computer, AbortSignal.any([active, connection.signal]))
      })
      if (endpoint) turn = signal
      return endpoint
    },
    async end() {
      if (!turn) return
      mcp.end()
      turn = undefined
      await computer.finishTurn()
    },
  }
}
