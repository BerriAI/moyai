import { createServer, type AddressInfo } from "node:net"
import WebSocket from "ws"
import { CALLBACK_TARGET, COMPUTER_CLOSE, ComputerCommand, LocalRunnerTarget, type ComputerHello, type ComputerReleased } from "../../../shared/src/local-sessions"
import { Tunnel } from "../../../shared/src/tunnel"
import type { LocalRunners } from "./runners"

const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000
/** After the server turns this computer away, there is no point in asking often. */
const REFUSED_RETRY_MS = 60_000
/** The server pings every 15 seconds. Silence for this long means the connection is dead. */
const SILENCE_MS = 40_000

export type ConnectionState = "connecting" | "online" | "disabled" | "signed-out" | "offline"

export interface ConnectionOptions {
  origin: string
  identity: () => Promise<Pick<ComputerHello, "computerId" | "name" | "platform" | "version">>
  /** The app's signed-in cookies for the server, including an access proxy's. */
  cookies: () => Promise<string>
  runners: LocalRunners
}

/** Keeps one outbound connection to Moyai open, so sessions can run here without opening a port to the network. */
export class ComputerConnection {
  state: ConnectionState = "connecting"
  private socket?: WebSocket
  private tunnel?: Tunnel
  private retry?: NodeJS.Timeout
  private delay = FIRST_RETRY_MS
  private closed = false
  private attempt = 0
  /** Moyai's id for this computer, once it has been online. */
  computerId?: string
  private readonly waiters = new Set<(state: ConnectionState) => void>()
  /** Runners call Moyai back here. Their calls travel over the same connection. */
  private readonly callbacks = createServer(socket => {
    if (!this.tunnel || this.state !== "online") return void socket.destroy()
    let stream
    try { stream = this.tunnel.open(CALLBACK_TARGET) } catch { return void socket.destroy() }
    const close = () => { socket.destroy(); stream.destroy() }
    for (const end of [socket, stream]) end.on("error", close).once("close", close)
    socket.pipe(stream).pipe(socket)
  })
  callbackUrl = ""

  constructor(private readonly options: ConnectionOptions) {}

  async start() {
    await new Promise<void>((resolve, reject) => this.callbacks.once("error", reject).listen(0, "127.0.0.1", resolve))
    if (this.closed) return void this.callbacks.close()
    this.callbackUrl = `http://127.0.0.1:${(this.callbacks.address() as AddressInfo).port}`
    void this.connect()
  }

  /** Tries again now, for example after signing in or waking up. */
  refresh() {
    if (this.closed || !this.callbackUrl || this.state === "online" && this.socket?.readyState === WebSocket.OPEN) return
    this.delay = FIRST_RETRY_MS
    void this.connect()
  }

  /** After sleep the socket can look open for a while although the other end gave up on it. */
  reconnect() {
    this.socket?.terminate()
    this.delay = FIRST_RETRY_MS
    if (!this.closed && this.callbackUrl) void this.connect()
  }

  /** Resolves once the server has accepted or refused this computer. */
  async settled(timeoutMs = 15_000): Promise<ConnectionState> {
    if (this.state !== "connecting") return this.state
    return new Promise(resolve => {
      const done = (state: ConnectionState) => { clearTimeout(timer); this.waiters.delete(done); resolve(state) }
      const timer = setTimeout(() => done("offline"), timeoutMs)
      this.waiters.add(done)
    })
  }

  private become(state: ConnectionState) {
    this.state = state
    if (state !== "connecting") for (const done of [...this.waiters]) done(state)
  }

  private async connect() {
    clearTimeout(this.retry)
    const attempt = ++this.attempt
    // Forget the old socket first, or its close would schedule another attempt that cuts this one off.
    const previous = this.socket
    this.socket = undefined
    previous?.terminate()
    this.become("connecting")
    const { origin, runners } = this.options
    const url = new URL("/api/computers/connect", origin)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    const [cookie, identity] = await Promise.all([this.options.cookies(), this.options.identity()])
    if (this.closed || attempt !== this.attempt) return
    const socket = this.socket = new WebSocket(url, { origin, headers: cookie ? { cookie } : {}, handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: 1024 * 1024 })
    let silence: NodeJS.Timeout | undefined
    const heard = () => { clearTimeout(silence); silence = setTimeout(() => socket.terminate(), SILENCE_MS) }
    const tunnel = new Tunnel({ send: data => { if (socket.readyState === WebSocket.OPEN) socket.send(data) }, close: () => socket.close() }, "computer", {
      open: (target, stream) => {
        let runner
        try { runner = LocalRunnerTarget.parse(JSON.parse(target)) } catch { return void stream.destroy() }
        void runners.serve(runner, stream).catch(() => stream.destroy())
      },
      message: value => {
        // A newer server may send commands this version does not know.
        const { data: command } = ComputerCommand.safeParse(value)
        if (command?.type === "ready") {
          const previous = this.computerId
          this.delay = FIRST_RETRY_MS
          this.computerId = command.computerId
          const online = () => { if (this.socket === socket) this.become("online") }
          // Someone else signed in. The last person's work must not go on, or reach Moyai through this connection.
          if (previous && previous !== command.computerId) void runners.stopAll().then(online, online)
          else online()
        }
        if (command?.type === "release") {
          const { sandboxId } = command
          void runners.release(sandboxId).then(() => tunnel.message({ type: "released", sandboxId } satisfies ComputerReleased))
            .catch(error => console.warn("Could not clean up a session:", error?.message))
        }
      },
    })
    socket.on("open", () => { heard(); tunnel.message({ type: "hello", ...identity, callbackUrl: this.callbackUrl } satisfies ComputerHello) })
    socket.on("ping", heard)
    socket.on("message", (data, binary) => { if (binary) tunnel.receive(data as Buffer) })
    let refused = false
    // A server without local sessions, or an access proxy, answers the upgrade with an ordinary page.
    socket.on("unexpected-response", (_request, response) => { refused = true; response.resume(); this.refused(response.statusCode); socket.terminate() })
    socket.on("error", () => {})
    socket.once("close", code => {
      clearTimeout(silence)
      tunnel.close()
      if (this.socket !== socket || this.closed) return
      this.tunnel = undefined
      if (code === COMPUTER_CLOSE.disabled) { refused = true; this.become("disabled") }
      else if (code === COMPUTER_CLOSE.signedOut) { refused = true; this.become("signed-out") }
      else if (!refused) this.become("offline")
      // Another copy of the app took over. Fighting it for the connection would break both.
      if (code === COMPUTER_CLOSE.replaced) return
      this.retry = setTimeout(() => void this.connect(), refused ? REFUSED_RETRY_MS : this.delay)
      this.delay = Math.min(this.delay * 2, MAX_RETRY_MS)
    })
    this.tunnel = tunnel
  }

  private refused(status?: number) {
    this.become(status === 404 ? "disabled" : "signed-out")
  }

  close() {
    this.closed = true
    clearTimeout(this.retry)
    this.tunnel?.close()
    this.socket?.close()
    this.callbacks.close()
  }
}
