import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { X509Certificate } from "node:crypto"
import type { Socket } from "node:net"
import type { Duplex } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rootCertificates } from "node:tls"
import { secretHostMatches, type SecretProxyGrant } from "@moyai/shared"
import { connectTarget, refuseTunnel, tunnelDirect, tunnelThrough } from "@moyai/shared/connect-tunnel"
import type { FastifyInstance } from "fastify"
import { agentDirectoryMode, agentFileMode } from "./agent-isolation.js"
import { configuredServer } from "./relay.js"

const SYSTEM_CERTIFICATES = "/etc/ssl/certs/ca-certificates.crt"
const IDLE_MS = 1_000
const presetProxy = /^(?:https|all)_proxy$/i

let harnessEnvironment: NodeJS.ProcessEnv = {}
/** Proxy and certificate settings for every harness, fixed for the sandbox so a prewarmed harness keeps matching. */
export const secretProxyEnvironment = () => harnessEnvironment

function certificates(path: string | undefined, fallback: () => string) {
  return path && existsSync(path) ? readFileSync(path, "utf8") : fallback()
}

/**
 * A proxy on the runner's own port. It sends a host that may need a real secret
 * through Moyai with this turn's token, which the agent never sees. Everything
 * else is dialed from the sandbox, still encrypted and under its own egress rules.
 */
export function registerSecretProxy(app: FastifyInstance, environment: NodeJS.ProcessEnv = process.env) {
  const ca = environment.MOYAI_PLACEHOLDER_CA
  const server = configuredServer(environment.MOYAI_INTERNAL_URL || environment.MOYAI_PUBLIC_URL)
  // A sandbox with its own proxy cannot use this one as well.
  const enabled = Boolean(ca && server && !Object.entries(environment).some(([name, value]) => value && presetProxy.test(name)))
  let turn: { token: string; hosts: string[]; gateway?: string; signal: AbortSignal } | undefined
  let pending: Promise<unknown> = Promise.resolve()
  const tunnels = new Map<Duplex, string>()

  /** A kept-alive connection holds the token it opened with. Closing idle ones makes clients reconnect with the new one. */
  async function closeIdle(hosts: string[]) {
    const bytes = (socket: Duplex) => (socket as Socket).bytesRead + (socket as Socket).bytesWritten
    const open = [...tunnels].filter(([, host]) => secretHostMatches(hosts, host)).map(([socket]) => ({ socket, before: bytes(socket) }))
    if (!open.length) return
    await delay(IDLE_MS)
    for (const { socket, before } of open) if (bytes(socket) === before) socket.destroy()
  }

  const handlers = {
    /** Reported to the server, which only sends placeholders to a sandbox that trusts its proxy. */
    fingerprint: enabled ? new X509Certificate(ca!).fingerprint256 : undefined,
    begin(grant: SecretProxyGrant | undefined, signal: AbortSignal, gatewayUrl?: string) {
      // An admin can point Moyai at a private gateway after this sandbox started. The proxy could not reach it.
      const gateway = gatewayUrl && URL.canParse(gatewayUrl) ? new URL(gatewayUrl).hostname : undefined
      turn = enabled && grant ? { ...grant, gateway, signal } : undefined
    },
    /** Runs one exchange of the turn's token for a wider one. A second exchange waits, so neither loses the other's field. */
    exchange<T extends { secretProxy?: SecretProxyGrant }>(run: (token: string | undefined) => Promise<T>): Promise<T> {
      const current = turn
      const result = pending.then(async () => {
        const next = await run(current?.token)
        if (current && next.secretProxy) {
          current.token = next.secretProxy.token
          current.hosts = [...new Set([...current.hosts, ...next.secretProxy.hosts])]
          await closeIdle(next.secretProxy.hosts)
        }
        return next
      })
      pending = result.catch(() => {})
      return result
    },
    end() {
      turn = undefined
    },
  }
  if (!enabled) return handlers

  const bypass = ["localhost", "127.0.0.1", "::1", ...(environment.MOYAI_PLACEHOLDER_BYPASS ?? "").split(",").filter(Boolean)]
  app.server.on("connect", (request, socket, head) => {
    const peer = request.socket.remoteAddress?.replace(/^::ffff:/, "")
    const target = connectTarget(request.url)
    // Other sandboxes can reach this port. They must not borrow the turn's secrets.
    if (peer !== "127.0.0.1" && peer !== "::1") return refuseTunnel(socket, "403 Forbidden")
    if (!target) return refuseTunnel(socket, "400 Bad Request")
    tunnels.set(socket, target.host)
    socket.once("close", () => tunnels.delete(socket))
    if (turn && !turn.signal.aborted && target.host !== turn.gateway && !bypass.includes(target.host) && secretHostMatches(turn.hosts, target.host)) {
      return tunnelThrough(socket, head, new URL(server!), target.authority, turn.token)
    }
    tunnelDirect(socket, head, target)
  })

  let directory: string | undefined
  app.server.once("listening", () => {
    const address = app.server.address()
    if (!address || typeof address === "string") return
    directory = mkdtempSync(join(tmpdir(), "moyai-certificates-"))
    chmodSync(directory, agentDirectoryMode)
    const write = (name: string, content: string) => {
      const path = join(directory!, name)
      writeFileSync(path, `${content.trimEnd()}\n${ca!.trim()}\n`.trimStart(), { mode: agentFileMode })
      return path
    }
    const all = write("all.pem", certificates(environment.SSL_CERT_FILE,
      () => certificates(SYSTEM_CERTIFICATES, () => rootCertificates.join("\n"))))
    const url = `http://127.0.0.1:${address.port}`
    const noProxy = [...new Set([environment.NO_PROXY ?? environment.no_proxy, ...bypass].filter(Boolean))].join(",")
    harnessEnvironment = {
      HTTPS_PROXY: url, https_proxy: url, NO_PROXY: noProxy, no_proxy: noProxy, NODE_USE_ENV_PROXY: "1",
      NODE_EXTRA_CA_CERTS: write("extra.pem", certificates(environment.NODE_EXTRA_CA_CERTS, () => "")),
      SSL_CERT_FILE: all, CURL_CA_BUNDLE: all, REQUESTS_CA_BUNDLE: all, GIT_SSL_CAINFO: all,
    }
  })
  app.addHook("preClose", async () => {
    for (const socket of tunnels.keys()) socket.destroy()
  })
  app.addHook("onClose", async () => {
    harnessEnvironment = {}
    if (directory) rmSync(directory, { recursive: true, force: true })
  })
  return handlers
}
