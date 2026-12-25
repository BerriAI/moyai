import { createServer, type IncomingHttpHeaders } from "node:http"
import { reveal, type RelayedSecret } from "@moyai/shared"
import { forward, listenOnLoopback, newPlaceholder } from "./loopback-relay.js"

/** Tells the agent how to send a request with a placeholder. */
export const placeholderUse = (target: string, relay: string, placeholder: string) =>
  `Send a request for ${target} to ${relay} instead, with the same path, and put the placeholder in the header where the key goes. ` +
  `For example: curl "${relay}/path" -H "Authorization: Bearer ${placeholder}". ` +
  "A placeholder does not work in a URL or a body, or when sent straight to the host."

type Held = RelayedSecret & { placeholder: string }

/** The headers with each placeholder replaced, and the hosts those secrets belong to. */
function withRealValues(headers: IncomingHttpHeaders, held: Held[]) {
  const hosts = new Set<string>()
  const swap = (text: string) => held.reduce((swapped, secret) => {
    if (!swapped.includes(secret.placeholder)) return swapped
    hosts.add(secret.host)
    return swapped.replaceAll(secret.placeholder, () => reveal(secret.value))
  }, text)
  const swapHeader = (value: string) => {
    const encoded = /^Basic (.+)$/i.exec(value)?.[1]
    if (!encoded) return swap(value)
    const login = Buffer.from(encoded, "base64").toString("utf8")
    const swapped = swap(login)
    return swapped === login ? value : `Basic ${Buffer.from(swapped).toString("base64")}`
  }
  const swapped = Object.fromEntries(Object.entries(headers)
    .map(([name, value]) => [name, typeof value === "string" ? swapHeader(value) : value]))
  return { headers: swapped, hosts: [...hosts] }
}

/**
 * Lets the agent use secrets that have a host without holding them. The agent sends a
 * request here with a placeholder in a header, and the relay sends it to that secret's host.
 */
export class UserSecretRelay {
  private held: Held[] = []
  private readonly server = createServer((incoming, outgoing) => {
    const refuse = (status: number, reason: string) => {
      incoming.resume()
      outgoing.writeHead(status, { "content-type": "text/plain" }).end(reason + "\n")
    }
    const { headers, hosts: [host, ...others] } = withRealValues(incoming.headers, this.held)
    if (!host) return refuse(401, "Put a placeholder from this turn in a request header.")
    if (others.length) return refuse(400, "These placeholders belong to different hosts. Send one request to each host.")
    const path = incoming.url ?? "/"
    // TRACE answers with the request's own headers, which hold the real value by then.
    if (!path.startsWith("/") || incoming.method === "TRACE") return refuse(400, "The relay cannot send this request.")
    try {
      forward(incoming, outgoing, new URL(`https://${host}`), path, headers)
    } catch {
      refuse(400, "This secret cannot be sent in a header.")
    }
  })
  private readonly listening = listenOnLoopback(this.server)

  constructor() {
    this.server.unref()
  }

  /** What the agent gets in place of the secrets, for one turn. */
  async begin(secrets: Record<string, RelayedSecret> = {}): Promise<{ env: Record<string, string>; instructions: string } | undefined> {
    const named = Object.entries(secrets).map(([name, secret]) => ({ ...secret, variable: `MOYAI_SECRET_${name}`, placeholder: newPlaceholder() }))
    this.held = named
    if (!named.length) return
    const port = await this.listening
    return {
      env: { ...Object.fromEntries(named.map(({ variable, placeholder }) => [variable, placeholder])), MOYAI_SECRETS_URL: `http://127.0.0.1:${port}` },
      instructions: [
        "These environment variables hold placeholders, not the real secrets. Each works for one host only:",
        ...named.map(({ variable, host }) => `- ${variable} for https://${host}`),
        placeholderUse("that host", "$MOYAI_SECRETS_URL", `$${named[0]!.variable}`),
      ].join("\n"),
    }
  }

  /** Adds a secret the agent asked for during the turn. */
  async hold(secret: RelayedSecret, turn: AbortSignal): Promise<{ placeholder: string; url: string }> {
    const port = await this.listening
    turn.throwIfAborted()
    const placeholder = newPlaceholder()
    this.held = [...this.held, { ...secret, placeholder }]
    return { placeholder, url: `http://127.0.0.1:${port}` }
  }

  end(): void {
    this.held = []
  }

  close(): void {
    this.end()
    this.server.close()
    this.server.closeAllConnections()
  }
}
