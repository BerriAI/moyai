import type { FastifyInstance } from "fastify"
import { ComputerActionSchema, ComputerStreamSchema, type RunnerTurnRequest } from "@moyai/shared"
import { StaleWriterError } from "../activity.js"
import { sendFile } from "../file-response.js"
import { registerTurnMcp } from "../turn-mcp.js"
import { Computer } from "./computer.js"
import { computerMcp, type TestPasswords } from "./mcp.js"
import type { Speak } from "../voice.js"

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
        return sendFile(request, reply, file)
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
    begin(req: RunnerTurnRequest, signal: AbortSignal, passwords?: TestPasswords, speak?: Speak) {
      if (!req.computerKey) return
      if (ownerKey && ownerKey !== req.computerKey) throw new StaleWriterError("Desktop binding changed")
      ownerKey = req.computerKey
      epoch = req.writerEpoch
      const endpoint = mcp.begin(signal, (active, reply) => {
        const connection = new AbortController()
        reply.raw.once("close", () => connection.abort())
        return computerMcp(computer, AbortSignal.any([active, connection.signal]), passwords, speak)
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
