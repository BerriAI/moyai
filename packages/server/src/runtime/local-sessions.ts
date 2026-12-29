import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http"
import { networkInterfaces } from "node:os"
import type { AddressInfo } from "node:net"
import type { Duplex } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { createWebSocketStream, WebSocket, type RawData } from "ws"
import {
  CALLBACK_TARGET, COMPUTER_CLOSE, ComputerHello, ComputerReleased, LocalRunnerTarget, LocalSessionSettingsSchema, RUNNER_BOOT_ID_HEADER, RUNNER_SANDBOX_ID_HEADER,
  type Blueprint, type ComputerCommand, type LocalSessionSettings, type RunnerActivity, type Session,
} from "@moyai/shared"
import { Tunnel } from "@moyai/shared/tunnel"
import { checkpointSecret } from "./checkpoint-auth.js"
import type { AppConfig } from "../config.js"
import type { Computer, Store } from "../db/store.js"
import { readYoloAllowed } from "../harness-policy.js"
import { injectTraceHeaders } from "../telemetry.js"
import { SecretBox } from "../workspace/messages.js"
import { WarmPoolExhausted, type AllocatedSandbox, type AllocateOptions, type RunnerEndpoint, type SandboxProvider } from "./opensandbox.js"

export const LOCAL_SESSIONS_KEY = "local_sessions"
export const COMPUTER_STREAM_PATH = "/api/internal/computers/streams"
const LOCAL_PREFIX = "local-"
const FORWARD_HEADER = "x-moyai-forward"
const ACCESS_KEY_HEADER = "x-moyai-runner-key"
const HEARTBEAT_MS = 15_000
const OFFLINE_POLL_MS = 1_000
const KEEPALIVE_MS = 15_000
const DIAL_TIMEOUT_MS = 10_000
/** Starting a runner on a busy computer takes longer than probing one that is already up. */
const ACTIVITY_TIMEOUT_MS = 30_000
/** The runner keeps at most this much of a turn, so no single event is larger. */
const MAX_EVENT_BYTES = 32 * 1024 * 1024
const MAX_ACTIVITY_BYTES = 1024 * 1024
const MAX_WRITE_BYTES = 256 * 1024
/** Runner requests that carry callback addresses. Everything else, such as a preview upload, passes through untouched. */
const CALLBACK_REQUESTS = new Set(["/turns", "/git/push", "/git/rebase", "/acp/prepared-mcp-attach"])
const TERMINAL = new Set(["complete", "error", "interrupted"])

/** `npm run moyai` names its sandboxes local-<session>.<time>. Those are not on a connected computer. */
export const isLocalSandbox = (sandboxId: string) => /^local-[\w-]+$/.test(sandboxId)
export const localSandboxId = (sessionId: string) => LOCAL_PREFIX + sessionId

/** Why anything but the owner's own message is refused in a session on their computer. Reading it stays allowed. */
export const OWNER_ONLY = "This session runs on its owner's computer, so only the owner can work in it, from Moyai itself. Other sessions can read it."

/** Several people can sign in on one computer, and each of them needs it as their own. */
export function accountComputerId(userId: string, computerId: string): string {
  const hex = createHash("sha256").update(JSON.stringify([userId, computerId])).digest("hex")
  return [hex.slice(0, 8), hex.slice(8, 12), `8${hex.slice(13, 16)}`, `8${hex.slice(17, 20)}`, hex.slice(20, 32)].join("-")
}

export async function readLocalSessionSettings(store: Pick<Store, "getSetting">): Promise<LocalSessionSettings> {
  return LocalSessionSettingsSchema.catch({ enabled: false, requireApproval: false, computerUse: false })
    .parse((await store.getSetting(LOCAL_SESSIONS_KEY))?.value ?? {})
}

/** Whether this session may run commands without asking, under both the organization's rule and the one for local sessions. */
export async function sessionYoloAllowed(store: Pick<Store, "getSetting">, session: Pick<Session, "computerId">): Promise<boolean> {
  return await readYoloAllowed(store) && !(session.computerId && (await readLocalSessionSettings(store)).requireApproval)
}

export class ComputerUnavailable extends Error {
  readonly statusCode = 503
  constructor(message: string, readonly retry: boolean) { super(message) }
}

const appClosed = "The Moyai app on your computer restarted before this finished. Your files are as the work left them. Send a message to continue."

/** The parts of a request to a runner that only make sense, or are only safe, in a sandbox. */
export function localizeRunnerRequest(path: string, body: Buffer, config: Pick<AppConfig, "internalUrl" | "publicUrl">, callbackUrl: string): Buffer {
  if (!body.length || !CALLBACK_REQUESTS.has(path)) return body
  const request = JSON.parse(body.toString("utf8")) as Record<string, unknown>
  // What people wrote, and files built from it, must arrive as written.
  const { prompt, history, workspaceFiles, workspaceInstructions, ...turn } = request as Record<string, unknown> & { env?: Record<string, string> }
  if (path === "/turns") {
    // Git on the computer already has the person's own credentials, and sandbox paths do not exist there.
    const { ANTHROPIC_API_KEY } = turn.env ?? {}
    turn.env = ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY } : {}
    delete turn.gitHubRefresh
    delete turn.workspacePreparation
  }
  let text = JSON.stringify(turn)
  // Runner callbacks use an address inside the deployment. The app carries them back over its connection instead.
  for (const base of new Set([config.internalUrl, config.publicUrl])) {
    text = text.replaceAll(`${base.replace(/\/+$/, "")}/api/internal/`, `${callbackUrl}/api/internal/`)
  }
  return Buffer.from(JSON.stringify({ ...JSON.parse(text) as object, prompt, history, workspaceFiles, workspaceInstructions }))
}

interface Connection { id: string; computer: ComputerHello; userId: string; tunnel: Tunnel; delivering: Set<string>; end(code: number, reason: string): void }

/**
 * Runs sessions on people's own computers. The desktop app dials out and keeps one connection open. Each replica
 * offers the rest of the server a loopback endpoint per session that behaves like a sandbox's runner, so turns,
 * approvals, files and Git work unchanged. The endpoint finds the computer, whichever replica holds its
 * connection, and rides out sleep and network drops by replaying the runner's journal.
 */
export class LocalSessions {
  private readonly connections = new Map<string, Connection>()
  private readonly forwardKey = randomBytes(32).toString("base64url")
  private readonly secret: string
  private readonly box: SecretBox
  private readonly forwarder = createServer((request, response) => void this.forward(request, response).catch(error => {
    if (response.headersSent) return response.destroy()
    const known = error instanceof ComputerUnavailable
    if (!known) console.warn("Could not reach a runner on a computer:", error instanceof Error ? error.message : error)
    response.writeHead(503, { "content-type": "application/json" })
      .end(JSON.stringify({ error: known ? error.message : "Could not reach the computer. Try again shortly.", code: "COMPUTER_UNAVAILABLE" }))
  }))
  private readonly callbacks = createServer((request, response) => this.callback(request, response))
  private listening?: Promise<number>
  private closed = false

  constructor(
    private readonly store: Store, private readonly config: AppConfig,
    /** This server's own port, once it is listening. */
    private readonly port: () => number,
  ) {
    const shared = checkpointSecret(config) ?? config.sessionSecret
    // Several replicas always share a real secret. A single development process can use its own.
    this.secret = shared.length >= 32 ? shared : randomBytes(32).toString("base64url")
    this.box = new SecretBox(this.secret, "moyai-computer-stream-v1")
    this.forwarder.on("upgrade", (request, socket, head) => void this.upgrade(request, socket, head).catch(() => socket.destroy()))
    // A turn streams for hours, and the callbacks include model calls.
    for (const server of [this.forwarder, this.callbacks]) Object.assign(server, { requestTimeout: 0, headersTimeout: 60_000, keepAliveTimeout: 1_000 })
  }

  private replicaUrl(): string {
    if (process.env.MOYAI_REPLICA_URL) return process.env.MOYAI_REPLICA_URL.replace(/\/+$/, "")
    const address = Object.values(networkInterfaces()).flat().find(item => item?.family === "IPv4" && !item.internal)?.address
    return `http://${address ?? "127.0.0.1"}:${this.port()}`
  }

  /** Serves one desktop app connection until it closes. */
  accept(socket: WebSocket, userId: string, stillAllowed: () => Promise<boolean>) {
    let connection: Connection | undefined
    let alive = true
    const end = (code: number, reason: string) => {
      // Close with the reason first. Closing the tunnel closes the socket without one.
      if (socket.readyState === WebSocket.OPEN) socket.close(code, reason)
      tunnel.close()
    }
    const tunnel = new Tunnel({ send: data => { if (socket.readyState === WebSocket.OPEN) socket.send(data) }, close: () => socket.close() }, "server", {
      open: (target, stream) => {
        if (target !== CALLBACK_TARGET || !connection) return void stream.destroy()
        this.callbacks.emit("connection", stream)
      },
      message: value => {
        if (connection) {
          const { data: released } = ComputerReleased.safeParse(value)
          // Only an answer to something this connection was asked to clean up counts.
          if (released && connection.delivering.delete(released.sandboxId)) void this.store.completeLocalStop(released.sandboxId).catch(() => {})
          return
        }
        const hello = ComputerHello.safeParse(value)
        if (!hello.success) return end(1008, "Invalid hello")
        void register(hello.data).catch(() => end(1011, "Could not register"))
      },
    })
    const register = async (hello: ComputerHello) => {
      const computerId = accountComputerId(userId, hello.computerId), computer = { ...hello, computerId }
      const { name, platform, callbackUrl } = computer
      if (!(await readLocalSessionSettings(this.store)).enabled) return end(COMPUTER_CLOSE.disabled, "Local sessions are turned off")
      const created: Connection = { id: randomUUID(), computer, userId, tunnel, delivering: new Set(), end }
      const saved = await this.store.connectComputer({
        id: computerId, userId, name, platform, callbackUrl, connectionId: created.id, replicaUrl: this.replicaUrl(),
      })
      if (!saved) return end(1008, "This computer is registered to another account")
      if (socket.readyState !== WebSocket.OPEN) return void await this.store.touchComputer(computerId, created.id, false)
      this.connections.get(computerId)?.end(COMPUTER_CLOSE.replaced, "Connected again")
      connection = created
      this.connections.set(computerId, created)
      tunnel.message({ type: "ready", computerId } satisfies ComputerCommand)
      await this.deliverStops(created).catch(() => {})
    }
    socket.on("message", (data: RawData, binary) => {
      if (binary) tunnel.receive(Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data))
    })
    socket.on("pong", () => { alive = true })
    socket.on("error", () => socket.terminate())
    const heartbeat = setInterval(async () => {
      if (!alive) return socket.terminate()
      alive = false
      socket.ping()
      try {
        if (!await stillAllowed()) return end(COMPUTER_CLOSE.signedOut, "Signed out")
        if (!(await readLocalSessionSettings(this.store)).enabled) return end(COMPUTER_CLOSE.disabled, "Local sessions are turned off")
        if (connection && !await this.store.touchComputer(connection.computer.computerId, connection.id, true)) return end(COMPUTER_CLOSE.replaced, "Connected again")
        // Another replica may have accepted a Stop just as this computer came back.
        if (connection) await this.deliverStops(connection)
      } catch { /* A database blip or a busy runner should not drop the computer. The next beat tries again. */ }
    }, HEARTBEAT_MS)
    const introduction = setTimeout(() => { if (!connection) end(1008, "Expected a hello") }, DIAL_TIMEOUT_MS)
    socket.once("close", () => {
      clearInterval(heartbeat)
      clearTimeout(introduction)
      tunnel.close()
      if (!connection) return
      const { computerId } = connection.computer
      if (this.connections.get(computerId) === connection) this.connections.delete(computerId)
      void this.store.touchComputer(computerId, connection.id, false).catch(() => {})
    })
  }

  private async session(sandboxId: string): Promise<{ session: Session; computer: Computer }> {
    if (!(await readLocalSessionSettings(this.store)).enabled) {
      throw new ComputerUnavailable("An admin turned off local sessions.", false)
    }
    const session = await this.store.getSession(sandboxId.slice(LOCAL_PREFIX.length))
    const [computer] = session?.computerId ? await this.store.listComputers({ id: session.computerId }) : []
    if (!session || !computer || computer.userId !== session.userId) throw new ComputerUnavailable("This session's computer is not registered.", false)
    return { session, computer }
  }

  private runnerKey(sandboxId: string) {
    return createHmac("sha256", this.secret).update(JSON.stringify(["moyai-local-runner-v1", sandboxId])).digest("base64url")
  }

  /** Opens a stream to the session's runner. The app starts the runner when it is not running. */
  private async dial(sandboxId: string): Promise<{ stream: Duplex; computer: Computer }> {
    const { session, computer } = await this.session(sandboxId)
    const target = JSON.stringify({ sandboxId, folder: session.computerFolder ?? null, accessKey: this.runnerKey(sandboxId) } satisfies LocalRunnerTarget)
    const own = this.connections.get(computer.id)
    if (own) return { stream: own.tunnel.open(target), computer }
    if (!computer.online || !computer.replicaUrl) throw new ComputerUnavailable(`${computer.name} is offline. Open the Moyai app there to continue.`, true)
    const url = new URL(COMPUTER_STREAM_PATH, computer.replicaUrl)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    const token = this.box.seal("stream", { computerId: computer.id, target, expires: Date.now() + 60_000 })
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: DIAL_TIMEOUT_MS, perMessageDeflate: false })
    const stream = createWebSocketStream(socket)
    // http treats this as a socket.
    Object.assign(stream, { setTimeout: () => stream, setNoDelay: () => stream, setKeepAlive: () => stream, ref: () => stream, unref: () => stream })
    return { stream, computer }
  }

  /** Another replica asks for a stream over a connection this one holds. */
  acceptStream(socket: WebSocket, authorization?: string) {
    const grant = this.box.open<{ computerId: string; target: string; expires: number }>("stream", authorization?.replace(/^Bearer /, ""))
    const connection = grant && grant.expires > Date.now() ? this.connections.get(grant.computerId) : undefined
    if (!connection) return socket.close(1008)
    const remote = createWebSocketStream(socket)
    const runner = connection.tunnel.open(grant!.target)
    const close = () => { remote.destroy(); runner.destroy(); socket.terminate() }
    for (const stream of [remote, runner]) stream.on("error", close)
    runner.once("close", () => socket.close())
    remote.once("close", () => runner.destroy())
    remote.pipe(runner).pipe(remote)
  }

  private async send(sandboxId: string, method: string, path: string, headers: OutgoingHttpHeaders, body: Buffer): Promise<IncomingMessage> {
    const { stream, computer } = await this.dial(sandboxId)
    const route = path.split("?")[0]
    const payload = localizeRunnerRequest(route, body, this.config, computer.callbackUrl)
    return new Promise((resolve, reject) => {
      const request = httpRequest({
        method, path, createConnection: () => stream,
        headers: {
          ...headers, host: "127.0.0.1", connection: "close", [ACCESS_KEY_HEADER]: this.runnerKey(sandboxId), [RUNNER_SANDBOX_ID_HEADER]: sandboxId,
          ...(payload.length ? { "content-length": String(payload.length) } : {}),
        },
      }, resolve)
      request.once("error", reject)
      // Each write becomes one message to another replica, which accepts no large ones.
      for (let start = 0; start < payload.length; start += MAX_WRITE_BYTES) request.write(payload.subarray(start, start + MAX_WRITE_BYTES))
      request.end()
    })
  }

  private route(request: IncomingMessage) {
    const supplied = Buffer.from(String(request.headers[FORWARD_HEADER] ?? "")), expected = Buffer.from(this.forwardKey)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return
    const match = /^\/(local-[\w-]+)(\/.*)$/.exec(request.url ?? "")
    if (!match) return
    const headers: OutgoingHttpHeaders = { ...request.headers }
    for (const name of [FORWARD_HEADER, "host", "connection", "content-length", "transfer-encoding", "keep-alive"]) delete headers[name]
    return { sandboxId: match[1], path: match[2], headers }
  }

  private async forward(request: IncomingMessage, response: ServerResponse) {
    const target = this.route(request)
    if (!target) return void response.writeHead(404).end()
    const { sandboxId, path, headers } = target
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks), route = path.split("?")[0], method = request.method ?? "GET"
    const events = /^\/turns\/([^/]+)\/events$/.exec(route)
    if ((method === "POST" && route === "/turns") || (method === "GET" && events)) return this.forwardTurn(target, method, body, response)
    const interrupt = /^\/turns\/([^/]+)\/interrupt$/.exec(route)
    let upstream: IncomingMessage
    try {
      upstream = await this.send(sandboxId, method, path, headers, body)
    } catch (error) {
      if (!interrupt || (error instanceof ComputerUnavailable && !error.retry)) throw error
      // The computer is asleep or offline, or its connection broke before it answered. Whichever replica is waiting for it ends the turn.
      const { computer } = await this.session(sandboxId)
      await this.store.requestLocalStop({ runId: decodeURIComponent(interrupt[1]), sandboxId, computerId: computer.id })
      return void response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}')
    }
    const { [RUNNER_BOOT_ID_HEADER]: _boot, connection: _connection, "keep-alive": _keepAlive, ...reply } = upstream.headers
    response.once("close", () => upstream.destroy())
    if (route === "/activity" && upstream.statusCode === 200) {
      // A new runner process means the app restarted, not that the workspace is gone. The files never moved.
      const { bootId: _bootId, ...activity } = JSON.parse((await read(upstream, MAX_ACTIVITY_BYTES)).toString("utf8")) as RunnerActivity
      return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(activity))
    }
    response.writeHead(upstream.statusCode ?? 502, reply)
    upstream.once("error", () => response.destroy())
    upstream.pipe(response)
  }

  /**
   * Streams a turn. When the connection drops, the runner keeps working and keeps a journal, so this waits for the
   * computer and continues from the first event the server has not seen. The prompt is never submitted twice.
   */
  private async forwardTurn(target: { sandboxId: string; path: string; headers: OutgoingHttpHeaders }, method: string, body: Buffer, response: ServerResponse) {
    const { sandboxId, path, headers } = target
    const query = new URL(path, "http://runner").searchParams
    const turn = method === "POST" ? JSON.parse(body.toString("utf8")) as { runId: string; sessionId: string; writerEpoch: number }
      : { runId: decodeURIComponent(path.split("/")[2]), sessionId: query.get("sessionId") ?? "", writerEpoch: Number(query.get("epoch")) }
    let seen = method === "POST" ? 0 : Number(query.get("after"))
    let closed = false, stopped = false
    let upstream: IncomingMessage | undefined
    const wake = new AbortController()
    response.once("close", () => { closed = true; wake.abort(); upstream?.destroy() })
    const line = (event: object) => response.write(JSON.stringify(event) + "\n")
    const start = () => { if (!response.headersSent) response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" }) }
    const giveUp = (event: object) => { start(); line(event); response.end() }

    try {
      upstream = await this.send(sandboxId, method, path, headers, body)
    } catch (error) {
      // Nothing was sent when the computer could not be found. After that, the runner may have the prompt.
      if (error instanceof ComputerUnavailable && (method === "POST" || !error.retry)) throw error
    }
    for (;;) {
      if (closed) return void upstream?.destroy()
      if (upstream && upstream.statusCode !== 200) {
        // Some of this turn was seen before, so a runner that does not know it is a new one.
        if (response.headersSent || (upstream.statusCode === 404 && seen)) {
          const lost = upstream.statusCode === 404
          upstream.destroy()
          return giveUp({ type: "error", message: lost ? appClosed : "The runner on your computer could not continue this task." })
        }
        if (upstream.statusCode === 503) {
          // The app could not start the runner and says why.
          const { error } = JSON.parse((await read(upstream, MAX_ACTIVITY_BYTES)).toString("utf8")) as { error?: string }
          return giveUp({ type: "error", message: error ?? "Could not start this session on your computer." })
        }
        const { [RUNNER_BOOT_ID_HEADER]: _boot, connection: _connection, ...reply } = upstream.headers
        response.writeHead(upstream.statusCode ?? 502, reply)
        return void upstream.pipe(response)
      }
      if (upstream) {
        start()
        const result = await this.pump(upstream, response, () => { seen++ }).catch(error => error as Error)
        if (result instanceof Error) {
          upstream.destroy()
          return giveUp({ type: "error", message: result.message })
        }
        if (result !== "dropped") return void response.end()
      }
      // Dropped. Wait for the computer, then pick up the journal where this left off.
      start()
      upstream = undefined
      const keepalive = setInterval(() => response.write("\n"), KEEPALIVE_MS)
      try {
        while (!upstream && !closed && !stopped) {
          await delay(OFFLINE_POLL_MS, undefined, { signal: wake.signal }).catch(() => {})
          if (closed) break
          stopped = await this.store.hasLocalStop(turn.runId).catch(() => false)
          if (stopped) break
          const resume = new URLSearchParams({ sessionId: turn.sessionId, epoch: String(turn.writerEpoch), after: String(seen) })
          const { "content-type": _type, ...rest } = headers
          try {
            upstream = await this.send(sandboxId, "GET", `/turns/${encodeURIComponent(turn.runId)}/events?${resume}`, rest, Buffer.alloc(0))
          } catch (error) {
            if (error instanceof ComputerUnavailable && !error.retry) return giveUp({ type: "error", message: error.message })
          }
        }
      } finally {
        clearInterval(keepalive)
      }
      if (stopped) {
        upstream?.destroy()
        return giveUp({ type: "interrupted" })
      }
    }
  }

  /**
   * Delivers the Stops that arrived while this computer was away. They stay in the database until its runner has
   * them, so they survive a restart of any replica, and whether or not the turn has already reconnected.
   * A runner answers once its work has stopped, which can take a while, so each Stop is delivered on its own.
   */
  private async deliverStops({ computer, delivering, tunnel }: Connection) {
    const stops = (await this.store.listLocalStops(computer.computerId)).filter(stop => !delivering.has(stop.runId))
    await Promise.allSettled(stops.map(async ({ runId, sandboxId }) => {
      const exists = Boolean(await this.store.getSession(sandboxId.slice(LOCAL_PREFIX.length)))
      if (runId === sandboxId) {
        // Its files go only once the session is gone. The app says when it has removed them.
        if (exists) return
        delivering.add(runId)
        return tunnel.message({ type: "release", sandboxId } satisfies ComputerCommand)
      }
      if (delivering.has(runId)) return
      delivering.add(runId)
      try {
        if (exists) {
          const reply = await this.send(sandboxId, "POST", `/turns/${encodeURIComponent(runId)}/interrupt`, {}, Buffer.alloc(0))
          reply.on("error", () => {}).resume()
          if (reply.statusCode !== 200) return
        }
        await this.store.completeLocalStop(runId)
      } finally {
        delivering.delete(runId)
      }
    }))
  }

  /** Copies whole events only, so a drop mid-line is replayed rather than corrupted. */
  private async pump(upstream: IncomingMessage, response: ServerResponse, counted: () => void): Promise<"finished" | "ended" | "dropped"> {
    let partial: Buffer[] = [], partialBytes = 0, finished = false
    try {
      for await (const chunk of upstream as AsyncIterable<Buffer>) {
        const end = chunk.lastIndexOf(10)
        if (end < 0) {
          partial.push(chunk)
          partialBytes += chunk.length
          if (partialBytes > MAX_EVENT_BYTES) throw new OversizedEvent()
          continue
        }
        const lines = Buffer.concat([...partial, chunk.subarray(0, end + 1)])
        partial = [chunk.subarray(end + 1)]
        partialBytes = partial[0].length
        const valid: string[] = []
        let entries = 0, terminal = false
        for (const text of lines.toString("utf8").split("\n")) {
          if (!text) continue
          entries++
          try {
            const event = JSON.parse(text) as { type: string }
            if (typeof event?.type !== "string") continue
            terminal ||= TERMINAL.has(event.type)
            valid.push(text)
          } catch { continue }
        }
        const ready = !valid.length || response.write(valid.length === entries ? lines : Buffer.from(valid.join("\n") + "\n"))
        for (let index = 0; index < entries; index++) counted()
        finished ||= terminal
        if (!ready && !response.destroyed) {
          await new Promise<void>(resolve => {
            const done = () => { response.off("drain", done); response.off("close", done); resolve() }
            response.once("drain", done)
            response.once("close", done)
          })
        }
      }
      return finished ? "finished" : upstream.complete ? "ended" : "dropped"
    } catch (error) {
      if (error instanceof OversizedEvent) throw error
      return finished ? "finished" : "dropped"
    }
  }

  /** WebSockets to a runner, used by the live desktop and previews. */
  private async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const target = this.route(request)
    if (!target) return void socket.destroy()
    const { stream } = await this.dial(target.sandboxId)
    const headers = { ...target.headers, host: "127.0.0.1", connection: "Upgrade", [ACCESS_KEY_HEADER]: this.runnerKey(target.sandboxId), [RUNNER_SANDBOX_ID_HEADER]: target.sandboxId }
    stream.write(`GET ${target.path} HTTP/1.1\r\n${Object.entries(headers).flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map(item => `${name}: ${item}\r\n`)).join("")}\r\n`)
    if (head.length) stream.write(head)
    const close = () => { stream.destroy(); socket.destroy() }
    for (const end of [stream, socket]) end.on("error", close).once("close", close)
    stream.pipe(socket).pipe(stream)
  }

  /** Runners call Moyai back through the app's connection. Only run-scoped internal routes are reachable this way. */
  private callback(request: IncomingMessage, response: ServerResponse) {
    const url = request.url ?? ""
    if (!url.startsWith("/api/internal/") || url.startsWith("/api/internal/computers")) return void response.writeHead(404).end()
    const headers: OutgoingHttpHeaders = { ...request.headers }
    // Runner calls carry a run token. Nothing here may borrow a browser session or pose as the access proxy.
    for (const name of Object.keys(headers)) {
      if (name === "cookie" || name === "host" || name === "connection" || name.startsWith("x-forwarded-") || name.startsWith("x-moyai-auth") || name === "x-moyai-user-email") delete headers[name]
    }
    const upstream = httpRequest({ host: "127.0.0.1", port: this.port(), method: request.method, path: url, headers }, reply => {
      response.writeHead(reply.statusCode ?? 502, reply.headers)
      reply.once("error", () => response.destroy())
      reply.pipe(response)
    })
    upstream.once("error", () => response.headersSent ? response.destroy() : response.writeHead(502).end())
    response.once("close", () => upstream.destroy())
    request.pipe(upstream)
  }

  async endpoint(sandboxId: string): Promise<Required<RunnerEndpoint>> {
    this.listening ??= new Promise((resolve, reject) => {
      this.forwarder.once("error", reject)
      this.forwarder.listen(0, "127.0.0.1", () => resolve((this.forwarder.address() as AddressInfo).port))
    })
    return { endpoint: `http://127.0.0.1:${await this.listening}/${sandboxId}`, headers: { [FORWARD_HEADER]: this.forwardKey } }
  }

  /** Throws when the session's computer cannot take work right now. */
  async assertReachable(sandboxId: string): Promise<Computer> {
    const { computer } = await this.session(sandboxId)
    if (!computer.online && !this.connections.has(computer.id)) {
      throw new ComputerUnavailable(`${computer.name} is offline. Open the Moyai app there to continue.`, true)
    }
    return computer
  }

  /**
   * Has the computer clean up after a session once it is deleted. This is saved like a Stop for the whole session,
   * because the computer may be away or connected to another replica.
   */
  async release(sandboxId: string) {
    const session = await this.store.getSession(sandboxId.slice(LOCAL_PREFIX.length))
    if (session?.computerId) await this.store.requestLocalStop({ runId: sandboxId, sandboxId, computerId: session.computerId })
  }

  async close() {
    this.closed = true
    for (const connection of this.connections.values()) connection.end(1001, "Restarting")
    this.forwarder.closeAllConnections()
    this.forwarder.close()
    this.callbacks.close()
  }
}

class OversizedEvent extends Error {
  constructor() { super("The computer sent an event that is too large.") }
}

async function read(stream: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of stream) {
    bytes += (chunk as Buffer).length
    if (bytes > maxBytes) throw new Error("The computer sent a response that is too large.")
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

/** Sends local sessions to their computer and everything else to the deployment's sandboxes. */
export function withLocalSessions(sandboxes: SandboxProvider, local: LocalSessions, store: Pick<Store, "getSession">): SandboxProvider {
  return {
    warmup: blueprint => sandboxes.warmup?.(blueprint),
    controllerReady: async () => await sandboxes.controllerReady?.() ?? true,
    async allocate(sessionId: string, blueprint: Blueprint, signal?: AbortSignal, options?: AllocateOptions): Promise<AllocatedSandbox> {
      if (!(await store.getSession(sessionId))?.computerId) return sandboxes.allocate(sessionId, blueprint, signal, options)
      const sandboxId = localSandboxId(sessionId)
      try {
        await local.assertReachable(sandboxId)
      } catch (error) {
        // An accepted turn waits for the computer the way it would wait for a free sandbox.
        if (options?.queueOnOverflow && error instanceof ComputerUnavailable && error.retry) throw new WarmPoolExhausted(error.message)
        throw error
      }
      return { ...await local.endpoint(sandboxId), sandboxId, fromWarmPool: false, profile: blueprint.runtimeProfile, leaseRenewed: true }
    },
    release: (sandboxId, endpoint, sessionId) => isLocalSandbox(sandboxId) ? local.release(sandboxId) : sandboxes.release(sandboxId, endpoint, sessionId),
    ...(sandboxes.renew && {
      renew: async (sandboxId: string, seconds: number, signal?: AbortSignal) => { if (!isLocalSandbox(sandboxId)) await sandboxes.renew!(sandboxId, seconds, signal) },
    }),
    connect: async sandboxId => isLocalSandbox(sandboxId) ? local.endpoint(sandboxId) : sandboxes.connect?.(sandboxId),
    diagnoseFailure: async (sandboxId, signal) => isLocalSandbox(sandboxId) ? undefined : sandboxes.diagnoseFailure?.(sandboxId, signal),
    async checkActivity(endpoint, headers) {
      if (!headers?.[FORWARD_HEADER]) return sandboxes.checkActivity(endpoint, headers)
      const response = await fetch(`${endpoint}/activity`, { headers: injectTraceHeaders(headers), redirect: "error", signal: AbortSignal.timeout(ACTIVITY_TIMEOUT_MS) })
      const body = await response.json() as RunnerActivity & { error?: string }
      if (!response.ok) throw new ComputerUnavailable(body.error ?? "Could not reach the computer.", true)
      return body
    },
    status: () => sandboxes.status(),
    async close() { await Promise.all([sandboxes.close(), local.close()]) },
  }
}
