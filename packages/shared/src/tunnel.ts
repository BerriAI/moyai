import { Duplex } from "node:stream"

/**
 * Carries many byte streams over one WebSocket, in both directions, so a computer that can only dial out can
 * still be reached. Each frame is a type, a stream ID and a payload. A sender may have at most WINDOW bytes of a
 * stream unread at the other end, so one slow stream cannot fill memory or hold up the rest.
 */
const enum Frame { Message, Open, Data, End, Reset, Window }

const HEADER = 5
const CHUNK = 64 * 1024
export const TUNNEL_WINDOW = 512 * 1024
const MAX_STREAMS = 512

export interface TunnelSocket {
  send(data: Buffer): void
  close(): void
}

export interface TunnelHandlers {
  /** The other end opened a stream to `target`. Destroy it to refuse. */
  open(target: string, stream: Duplex): void
  message(value: unknown): void
}

class TunnelStream extends Duplex {
  private credit = TUNNEL_WINDOW
  private unread = 0
  private consumed = 0
  private pending?: { chunk: Buffer; done: (error?: Error | null) => void }
  /** The other end is gone or already knows, so do not send a reset. */
  silent = false

  constructor(private readonly id: number, private readonly frame: (type: Frame, id: number, payload?: Buffer) => void,
    private readonly forget: (id: number) => void) {
    super({ allowHalfOpen: true })
  }

  receive(chunk: Buffer) {
    this.unread += chunk.length
    if (this.unread > TUNNEL_WINDOW) return void this.destroy(new Error("Tunnel stream exceeded its window"))
    this.push(chunk)
    this.settle()
  }

  grant(bytes: number) {
    this.credit += bytes
    this.flush()
  }

  override _read() {}

  override read(size?: number) {
    const chunk = super.read(size)
    this.settle()
    return chunk
  }

  /** Gives credit back for bytes the reader has taken. Bytes still buffered here do not count. */
  private settle() {
    const taken = this.unread - this.readableLength
    if (taken <= 0) return
    this.unread -= taken
    this.consumed += taken
    if (this.consumed < TUNNEL_WINDOW / 4 || this.destroyed) return
    const grant = Buffer.alloc(4)
    grant.writeUInt32BE(this.consumed)
    this.consumed = 0
    this.frame(Frame.Window, this.id, grant)
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.pending = { chunk, done }
    this.flush()
  }

  private flush() {
    const pending = this.pending
    if (!pending) return
    while (pending.chunk.length && this.credit > 0) {
      const part = pending.chunk.subarray(0, Math.min(CHUNK, this.credit))
      pending.chunk = pending.chunk.subarray(part.length)
      this.credit -= part.length
      this.frame(Frame.Data, this.id, part)
    }
    if (pending.chunk.length) return
    this.pending = undefined
    pending.done()
  }

  override _final(done: (error?: Error | null) => void) {
    this.frame(Frame.End, this.id)
    done()
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void) {
    if (!this.silent && !(this.readableEnded && this.writableFinished)) this.frame(Frame.Reset, this.id)
    this.forget(this.id)
    const pending = this.pending
    this.pending = undefined
    pending?.done(error ?? new Error("Tunnel stream closed"))
    done(error)
  }

  // http and ws expect a socket. The tunnel has its own keepalive, so these have nothing to do.
  setTimeout() { return this }
  setNoDelay() { return this }
  setKeepAlive() { return this }
  ref() { return this }
  unref() { return this }
}

export class Tunnel {
  private readonly streams = new Map<number, TunnelStream>()
  private next: number
  private closed = false

  /** The two ends number their streams odd and even, so both can open one at the same time. */
  constructor(private readonly socket: TunnelSocket, side: "server" | "computer", private readonly handlers: TunnelHandlers) {
    this.next = side === "server" ? 1 : 2
  }

  private readonly frame = (type: Frame, id: number, payload: Buffer = Buffer.alloc(0)) => {
    if (this.closed) return
    const head = Buffer.alloc(HEADER)
    head[0] = type
    head.writeUInt32BE(id, 1)
    this.socket.send(Buffer.concat([head, payload]))
  }

  private add(id: number) {
    const stream = new TunnelStream(id, this.frame, gone => this.streams.delete(gone))
    this.streams.set(id, stream)
    // A dropped connection fails every stream at once. One nobody is listening to must not crash the process.
    stream.on("error", () => {})
    return stream
  }

  message(value: unknown) {
    this.frame(Frame.Message, 0, Buffer.from(JSON.stringify(value)))
  }

  open(target: string): Duplex {
    if (this.closed) throw new Error("The tunnel is closed")
    if (this.streams.size >= MAX_STREAMS) throw new Error("Too many open tunnel streams")
    const id = this.next
    this.next += 2
    const stream = this.add(id)
    this.frame(Frame.Open, id, Buffer.from(target))
    return stream
  }

  /** Handles one WebSocket message. Closes the tunnel on anything malformed. */
  receive(data: Buffer) {
    if (this.closed) return
    try {
      this.handle(data)
    } catch (error) {
      console.warn("Closing a tunnel after an invalid frame:", error instanceof Error ? error.message : error)
      this.close()
    }
  }

  private handle(data: Buffer) {
    if (data.length < HEADER) throw new Error("Short frame")
    const type = data[0] as Frame, id = data.readUInt32BE(1), payload = data.subarray(HEADER)
    if (type === Frame.Message) return this.handlers.message(JSON.parse(payload.toString("utf8")))
    if (type === Frame.Open) {
      if (id % 2 === this.next % 2 || this.streams.has(id)) throw new Error("Invalid stream ID")
      if (this.streams.size >= MAX_STREAMS) return this.frame(Frame.Reset, id)
      return this.handlers.open(payload.toString("utf8"), this.add(id))
    }
    // A frame can cross a reset on its way here.
    const stream = this.streams.get(id)
    if (!stream) return
    if (type === Frame.Data) stream.receive(payload)
    else if (type === Frame.End) stream.push(null)
    else if (type === Frame.Window) stream.grant(payload.readUInt32BE(0))
    else if (type === Frame.Reset) {
      stream.silent = true
      stream.destroy(Object.assign(new Error("The other end closed the stream"), { code: "ECONNRESET" }))
    } else throw new Error("Unknown frame")
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const stream of [...this.streams.values()]) {
      stream.silent = true
      stream.destroy(Object.assign(new Error("The computer disconnected"), { code: "ECONNRESET" }))
    }
    this.socket.close()
  }
}
