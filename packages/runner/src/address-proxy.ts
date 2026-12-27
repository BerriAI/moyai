import { execFile } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type RequestListener } from "node:http"
import { createServer as createTlsServer, type Server as TlsServer } from "node:https"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Duplex } from "node:stream"
import { connect as connectTls, rootCertificates } from "node:tls"
import { promisify } from "node:util"
import { agentDirectoryMode, agentFileMode } from "./agent-isolation.js"
import { listenOnLoopback, newPlaceholder } from "./loopback-relay.js"

const run = promisify(execFile)
const SYSTEM_CERTIFICATES = "/etc/ssl/certs/ca-certificates.crt"
const LOCAL = ["localhost", "127.0.0.1", "::1"]

/**
 * The proxy of the agent's tools. It answers for the hosts of this turn itself, so a tool can keep using an
 * API's real address. Every other connection goes on as it is, still encrypted, and under the sandbox's network rules.
 */
export class AddressProxy {
  private grant?: { hosts: ReadonlySet<string>; login: string; answering: TlsServer }
  private certified?: { hosts: string; answering: TlsServer; env: Record<string, string> }
  private directory?: string
  private readonly answered = new Set<Duplex>()
  private readonly passing = new Set<Duplex>()
  private readonly company?: URL
  private readonly server = createServer((_request, response) => response.writeHead(405).end("This proxy only takes HTTPS.\n"))
  private readonly listening = listenOnLoopback(this.server)

  constructor(private readonly answer: RequestListener, private readonly environment: NodeJS.ProcessEnv) {
    this.company = companyProxy(environment)
    this.server.unref()
    this.server.on("connect", (request: IncomingMessage, socket: Duplex, head: Buffer) => this.connect(request, socket, head))
  }

  /** The settings that make a tool use this proxy, for one turn. */
  async begin(hosts: readonly string[]): Promise<Record<string, string>> {
    this.end()
    if (!hosts.length) return {}
    const [port, { answering, env }] = await Promise.all([this.listening, this.certify(hosts)])
    const placeholder = newPlaceholder()
    this.grant = { hosts: new Set(hosts), login: basic("agent", placeholder), answering }
    const url = `http://agent:${placeholder}@127.0.0.1:${port}`
    const direct = [this.environment.NO_PROXY ?? this.environment.no_proxy, ...LOCAL].filter(Boolean).join(",")
    return { HTTPS_PROXY: url, https_proxy: url, NO_PROXY: direct, no_proxy: direct, NODE_USE_ENV_PROXY: "1", ...env }
  }

  end(): void {
    this.grant = undefined
    for (const socket of this.answered) socket.destroy()
  }

  close(): void {
    this.end()
    this.server.close()
    for (const socket of this.passing) socket.destroy()
    if (this.directory) rmSync(this.directory, { recursive: true, force: true })
  }

  private connect(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => socket.destroy())
    const target = URL.parse(`https://${request.url}`)
    if (!target || target.pathname !== "/" || target.username) return void socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")
    const { grant } = this
    const login = request.headers["proxy-authorization"]
    if (!grant?.hosts.has(target.host)) return this.passOn(target, socket, head)
    if (!login) return void socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"Moyai\"\r\n\r\n")
    // A program an earlier turn left running has that turn's placeholder. It gets the real API, as if there were no proxy.
    if (login !== grant.login) return this.passOn(target, socket, head)
    hold(this.answered, socket)
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    if (head.length) socket.unshift(head)
    grant.answering.emit("connection", socket)
  }

  private passOn(target: URL, socket: Duplex, head: Buffer): void {
    const { company } = this
    const authority = `${target.hostname}:${target.port || 443}`
    const remote = company ? dial(company) : connect(Number(target.port || 443), plainHost(target))
    hold(this.passing, socket)
    remote.on("error", () => {
      if (remote.bytesRead || !socket.writable) return socket.destroy()
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
    })
    remote.once(company?.protocol === "https:" ? "secureConnect" : "connect", () => {
      if (company) {
        const login = company.username && `Proxy-Authorization: ${basic(decodeURIComponent(company.username), decodeURIComponent(company.password))}\r\n`
        remote.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${login}\r\n`)
      } else socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      remote.write(head)
      remote.pipe(socket).pipe(remote)
    })
    socket.once("close", () => remote.destroy())
    remote.once("close", () => socket.end())
  }

  /** One certificate for exactly these hosts. It can't sign another, and its key never touches the disk. */
  private async certify(hosts: readonly string[]): Promise<{ answering: TlsServer; env: Record<string, string> }> {
    const wanted = [...hosts].sort().join()
    if (this.certified?.hosts === wanted) return this.certified
    const names = new Set(hosts.map(host => new URL(`https://${host}`).hostname))
    const { stdout } = await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "-", "-days", "365",
      "-subj", "/CN=Moyai address proxy", "-addext", `subjectAltName=${[...names].map(name => `DNS:${name}`).join()}`,
      "-addext", "basicConstraints=critical,CA:FALSE", "-addext", "extendedKeyUsage=serverAuth"], { timeout: 10_000 })
    const [key, cert] = ["PRIVATE KEY", "CERTIFICATE"].map(kind => new RegExp(`-----BEGIN ${kind}-----[^-]+-----END ${kind}-----\n`).exec(stdout)?.[0])
    if (!key || !cert) throw new Error("Could not make a certificate for this turn's APIs.")
    this.certified = { hosts: wanted, answering: createTlsServer({ key, cert }, this.answer), env: this.trust(cert) }
    return this.certified
  }

  /** Some tools add a file to the certificates they trust, and others replace theirs with it. */
  private trust(cert: string): Record<string, string> {
    if (!this.directory) {
      this.directory = mkdtempSync(join(tmpdir(), "moyai-certificates-"))
      chmodSync(this.directory, agentDirectoryMode)
    }
    const write = (name: string, others: string) => {
      const path = join(this.directory!, name)
      writeFileSync(path, [others.trimEnd(), cert].filter(Boolean).join("\n"), { mode: agentFileMode })
      return path
    }
    const { SSL_CERT_FILE, NODE_EXTRA_CA_CERTS } = this.environment
    const system = [SSL_CERT_FILE, SYSTEM_CERTIFICATES].find(path => path && existsSync(path))
    const all = write("all.pem", system ? readFileSync(system, "utf8") : rootCertificates.join("\n"))
    const extra = write("extra.pem", NODE_EXTRA_CA_CERTS && existsSync(NODE_EXTRA_CA_CERTS) ? readFileSync(NODE_EXTRA_CA_CERTS, "utf8") : "")
    return { NODE_EXTRA_CA_CERTS: extra, SSL_CERT_FILE: all, CURL_CA_BUNDLE: all, REQUESTS_CA_BUNDLE: all, GIT_SSL_CAINFO: all }
  }
}

const basic = (name: string, password: string) => `Basic ${Buffer.from(`${name}:${password}`).toString("base64")}`
const plainHost = ({ hostname }: URL) => hostname.replace(/^\[|\]$/g, "")

function hold(sockets: Set<Duplex>, socket: Duplex): void {
  sockets.add(socket)
  socket.once("close", () => sockets.delete(socket))
}

/** The proxy the sandbox itself has to go through, if there is one. */
function companyProxy(environment: NodeJS.ProcessEnv): URL | undefined {
  const { HTTPS_PROXY, https_proxy, ALL_PROXY, all_proxy } = environment
  const url = URL.parse(HTTPS_PROXY || https_proxy || ALL_PROXY || all_proxy || "")
  return url && /^https?:$/.test(url.protocol) ? url : undefined
}

function dial(proxy: URL) {
  const host = plainHost(proxy)
  return proxy.protocol === "https:"
    ? connectTls({ host, port: Number(proxy.port || 443), servername: host })
    : connect(Number(proxy.port || 80), host)
}
