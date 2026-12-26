import { createServer, type Server, type Socket } from "node:net"
import { pipeline } from "node:stream"
import { reveal, type RunnerTurnRequest } from "@moyai/shared"
import { createWebSocketStream, WebSocket } from "ws"
import { listenOnLoopback } from "./loopback-relay.js"

type Services = NonNullable<RunnerTurnRequest["gatewayServices"]>

const TLS_REQUEST = 80877103
const GSS_REQUEST = 80877104

/**
 * Gives the agent a local port for each database. Every connection to it is carried over a WebSocket
 * to the Moyai server, and LiteLLM logs in, so there is no password here.
 */
export class DatabaseRelay {
  private services?: Services
  // A port stays the same for as long as the sandbox runs, so a program the agent started keeps working in its next turn.
  private readonly ports = new Map<string, { server: Server; port: Promise<number> }>()
  private readonly open = new Set<Socket>()

  /** The port of each database this turn can use. */
  async begin(services: Services): Promise<Map<string, number>> {
    this.services = services
    const names = services.available.filter(({ type }) => type === "postgres").map(({ name }) => name)
    return new Map(await Promise.all(names.map(async name => [name, await this.port(name)] as const)))
  }

  end(): void {
    this.services = undefined
    for (const socket of this.open) socket.destroy()
  }

  close(): void {
    this.end()
    for (const { server } of this.ports.values()) server.close()
  }

  private port(name: string): Promise<number> {
    const known = this.ports.get(name)
    if (known) return known.port
    const server = createServer(socket => this.connect(name, socket))
    server.unref()
    const port = listenOnLoopback(server)
    this.ports.set(name, { server, port })
    return port
  }

  private connect(name: string, socket: Socket): void {
    this.open.add(socket)
    socket.once("close", () => this.open.delete(socket)).on("error", () => socket.destroy())
    const { services } = this
    if (!services?.available.some(service => service.name === name)) return refuse(socket, "this turn can't use this database")
    const url = new URL(`${name}/connect`, services.url)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    const remote = new WebSocket(url, {
      headers: { authorization: `Bearer ${reveal(services.token)}` }, handshakeTimeout: 60_000, perMessageDeflate: false,
    })
    socket.once("close", () => remote.close())
    new Promise<void>((resolve, reject) => {
      remote.once("open", resolve)
      remote.once("unexpected-response", (request, response) => {
        request.destroy()
        reject(new Error(`not connected (${response.headers["x-litellm-error"] || `HTTP ${response.statusCode}`})`))
      })
      remote.on("error", () => reject(new Error("the Moyai server can't be reached")))
    }).then(
      () => { pipeline(socket, createWebSocketStream(remote), socket, () => socket.destroy()) },
      (error: Error) => refuse(socket, error.message),
    )
  }
}

/** Answers a Postgres client with an error it can show. A client first asks for encryption, and only then reads one. */
function refuse(socket: Socket, reason: string): void {
  socket.setTimeout(10_000, () => socket.destroy())
  socket.on("data", asked => {
    const code = asked.length === 8 ? asked.readUInt32BE(4) : 0
    if (code === TLS_REQUEST || code === GSS_REQUEST) return void socket.write("N")
    const fields = Buffer.from(`SFATAL\0VFATAL\0C08006\0MMoyai: ${reason}\0\0`)
    const head = Buffer.from([0x45, 0, 0, 0, 0])
    head.writeUInt32BE(fields.length + 4, 1)
    socket.end(Buffer.concat([head, fields]))
  })
}
