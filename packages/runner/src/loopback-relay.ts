import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http"
import { request as httpsRequest } from "node:https"
import type { Server } from "node:net"
import { pipeline } from "node:stream"
import { reveal, type Secret } from "@moyai/shared"

/** What the agent holds in place of a secret. Only this sandbox's relays accept it. */
export function newPlaceholder(): string {
  return randomBytes(24).toString("base64url")
}

const relayPorts = new Set<number>()
/** Previews must never open these, since a relay speaks with the runner's credentials. */
export const isRelayPort = (port: number) => relayPorts.has(port)

/** The one way a relay starts listening, so that its port is closed to previews. */
export async function listenOnLoopback(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address() as { port: number }
  relayPorts.add(port)
  server.once("close", () => relayPorts.delete(port))
  return port
}

/** Undefined when the body is over the limit. The caller can still answer. */
export async function readRequestBody(request: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** Sends a request on to `upstream`, with these headers and that host, and its reply back. */
export function forward(incoming: IncomingMessage, outgoing: ServerResponse, upstream: URL, path: string, headers: IncomingHttpHeaders): void {
  const send = upstream.protocol === "https:" ? httpsRequest : httpRequest
  const forwarded = send(upstream, { path, method: incoming.method, headers: { ...headers, host: upstream.host } }, response => {
    outgoing.writeHead(response.statusCode ?? 502, response.headers)
    pipeline(response, outgoing, () => {})
  })
  forwarded.on("error", () => {
    if (!outgoing.headersSent) outgoing.writeHead(502)
    outgoing.end()
  })
  incoming.pipe(forwarded)
}

/** A path that means the same thing to this relay and to the server behind it. */
export function plainPath(url: string): boolean {
  const path = url.split("?", 1)[0]
  return path.startsWith("/") && !/\\|\/\/|%2e|%2f|%5c|\/\.{1,2}(?:\/|$)/i.test(path)
}

export class LoopbackRelay {
  private grant?: { upstream: URL; secret: Secret; placeholder: string }
  private port?: number
  private readonly server = createServer((incoming, outgoing) => {
    const grant = this.grant
    const url = incoming.url ?? "/"
    if (!grant || incoming.headers.authorization !== `Bearer ${grant.placeholder}`) {
      incoming.resume()
      outgoing.writeHead(401).end()
      return
    }
    if (!plainPath(url)) {
      incoming.resume()
      outgoing.writeHead(400).end()
      return
    }
    const { upstream } = grant
    forward(incoming, outgoing, upstream, upstream.pathname + url.slice(1),
      { ...incoming.headers, authorization: `Bearer ${reveal(grant.secret)}` })
  })

  /** Resolves once bind() can be called. */
  readonly ready: Promise<void> = listenOnLoopback(this.server).then(port => { this.port = port })

  constructor() {
    this.server.unref()
  }

  get listening(): boolean {
    return this.port !== undefined
  }

  bind(upstream: URL, secret: Secret): { url: string; placeholder: string } {
    if (this.port === undefined) throw new Error("Loopback relay is not listening yet")
    this.grant = { upstream, secret, placeholder: newPlaceholder() }
    return { url: `http://127.0.0.1:${this.port}/`, placeholder: this.grant.placeholder }
  }

  release(): void {
    this.grant = undefined
  }

  close(): void {
    this.release()
    this.server.close()
    this.server.closeAllConnections()
  }
}
