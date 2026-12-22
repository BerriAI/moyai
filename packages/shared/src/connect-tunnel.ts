import { connect } from "node:net"
import type { Duplex } from "node:stream"
import { connect as connectTls } from "node:tls"

export function connectTarget(authority: string | undefined) {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+):(\d{1,5})$/i.exec(authority ?? "")
  const port = Number(match?.[2])
  if (!match || port < 1 || port > 65_535) return
  return { host: match[1].replace(/^\[|\]$/g, ""), port, authority: match[0] }
}

export function refuseTunnel(client: Duplex, status: string) {
  client.on("error", () => {})
  client.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
}

function join(client: Duplex, upstream: Duplex, head: Buffer, opening: { toClient?: string; toUpstream?: string }) {
  client.on("error", () => upstream.destroy())
  client.on("close", () => upstream.destroy())
  upstream.on("close", () => client.destroy())
  if (opening.toUpstream) upstream.write(opening.toUpstream)
  if (opening.toClient) client.write(opening.toClient)
  if (head.length) upstream.write(head)
  upstream.pipe(client).pipe(upstream)
}

function open(client: Duplex, dial: () => ReturnType<typeof connect>, ready: "connect" | "secureConnect", joined: (upstream: Duplex) => void) {
  const upstream = dial()
  const abandon = () => upstream.destroy()
  const fail = () => refuseTunnel(client, "502 Bad Gateway")
  upstream.setTimeout(30_000, abandon)
  upstream.once("close", fail)
  upstream.on("error", () => {})
  client.once("close", abandon)
  client.once("error", abandon)
  upstream.once(ready, () => {
    upstream.setTimeout(0)
    upstream.setKeepAlive(true, 60_000)
    upstream.off("close", fail)
    joined(upstream)
  })
}

/** Answers a CONNECT by dialing the target itself. */
export function tunnelDirect(client: Duplex, head: Buffer, target: { host: string; port: number }) {
  open(client, () => connect(target.port, target.host), "connect",
    upstream => join(client, upstream, head, { toClient: "HTTP/1.1 200 Connection Established\r\n\r\n" }))
}

/** Forwards a CONNECT to another proxy, which writes the response the client sees. */
export function tunnelThrough(client: Duplex, head: Buffer, proxy: URL, authority: string, token: string) {
  const secure = proxy.protocol === "https:"
  const host = proxy.hostname.replace(/^\[|\]$/g, "")
  const port = Number(proxy.port) || (secure ? 443 : 80)
  open(client, () => secure ? connectTls({ host, port, servername: host }) : connect(port, host), secure ? "secureConnect" : "connect",
    upstream => join(client, upstream, head, {
      toUpstream: `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: Bearer ${token}\r\n\r\n`,
    }))
}
