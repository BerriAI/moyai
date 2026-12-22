import assert from "node:assert/strict"
import { once } from "node:events"
import { existsSync, readFileSync } from "node:fs"
import { createServer, request as httpRequest } from "node:http"
import type { AddressInfo, Socket } from "node:net"
import { test, type TestContext } from "node:test"
import { X509Certificate } from "node:crypto"
import { secretHostMatches } from "@moyai/shared"
import Fastify from "fastify"
import { registerSecretProxy, secretProxyEnvironment } from "./secret-proxy.js"

// A self-signed CA used only by these tests. Its private key was discarded.
const ca = `-----BEGIN CERTIFICATE-----
MIIBhzCCAS2gAwIBAgIUcnVen3Qf1mQ1Q84BlFshNVLwy9IwCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNTW95YWkgdGVzdCBDQTAgFw0yNjEyMjIwOTAyMjJaGA8yMTI2
MTEyODA5MDIyMlowGDEWMBQGA1UEAwwNTW95YWkgdGVzdCBDQTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABHWfifGFTUY0y33AAH2qdt42g3OnfeuhQ2D+2mhmgUeP
P4I3ENEvJ8aXnIYehPWEoBPwIAf7xHARBjB9p2WUPeWjUzBRMB0GA1UdDgQWBBQL
uv47IvR4BhxDLkGts/nTvQX56TAfBgNVHSMEGDAWgBQLuv47IvR4BhxDLkGts/nT
vQX56TAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIQDljbV2VmKc
PoFXlAMAgfEC0nowUUcYwltw7cO1H29pBQIgRBROuRHpRS6fbOqKHti6EGaz8sIF
42BoQZIHmrKN60M=
-----END CERTIFICATE-----`

/** Echoes the CONNECT request it was given, so a test can see which route a tunnel took. */
async function echoProxy(t: TestContext) {
  const seen: { url?: string; token?: string }[] = []
  const sockets: Socket[] = []
  const server = createServer((_request, response) => { response.end("direct") })
  server.on("connect", (request, socket: Socket) => {
    sockets.push(socket)
    seen.push({ url: request.url, token: request.headers["proxy-authorization"] })
    socket.write("HTTP/1.1 200 OK\r\n\r\n")
  })
  await once(server.listen(0, "127.0.0.1"), "listening")
  t.after(() => { server.closeAllConnections(); for (const socket of sockets) socket.destroy(); server.close() })
  return { seen, port: (server.address() as AddressInfo).port }
}

async function fixture(t: TestContext, environment: NodeJS.ProcessEnv = {}) {
  const moyai = await echoProxy(t)
  const app = Fastify()
  const proxy = registerSecretProxy(app, {
    MOYAI_PLACEHOLDER_CA: ca, MOYAI_INTERNAL_URL: `http://127.0.0.1:${moyai.port}`, MOYAI_PLACEHOLDER_BYPASS: "moyai.example", ...environment,
  })
  await app.listen({ host: "127.0.0.1", port: 0 })
  t.after(() => app.close())
  const open = async (path: string) => {
    const request = httpRequest({ host: "127.0.0.1", port: (app.server.address() as AddressInfo).port, method: "CONNECT", path }).end()
    const [response, socket] = await once(request, "connect") as [{ statusCode: number }, Socket]
    t.after(() => socket.destroy())
    return { status: response.statusCode, socket }
  }
  return { app, moyai, open, proxy }
}

test("only a host that may need a secret goes through Moyai, and only during its turn", async t => {
  const { moyai, open, proxy } = await fixture(t)
  const target = await echoProxy(t)
  const local = `127.0.0.1:${target.port}`
  const controller = new AbortController()
  proxy.begin({ token: "turn-token", hosts: ["api.example.com"] }, controller.signal, `http://127.0.0.1:${target.port}/v1`)
  assert.equal((await open("api.example.com:443")).status, 200)
  assert.deepEqual(moyai.seen, [{ url: "api.example.com:443", token: "Bearer turn-token" }])

  const direct = await open(local)
  assert.equal(direct.status, 200)
  direct.socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
  assert.match(String((await once(direct.socket, "data"))[0]), /direct/)
  assert.equal(moyai.seen.length, 1)
  assert.equal((await open("api.example.com")).status, 400)

  const before = await open("api.example.com:443")
  moyai.seen.pop()

  // Every other host counts once a secret has no host limit, except Moyai and the sandbox itself.
  await proxy.exchange(async token => {
    assert.equal(token, "turn-token")
    return { secretProxy: { token: "wider-token", hosts: ["*"] } }
  })
  // A connection opened with the old token cannot carry the new placeholder.
  assert.equal(before.socket.destroyed || (await once(before.socket, "close")).length === 1, true)
  await open("elsewhere.example:443")
  await open(local)
  await open("moyai.example:443")
  assert.deepEqual(moyai.seen.slice(1), [{ url: "elsewhere.example:443", token: "Bearer wider-token" }])
  controller.abort()
  await open("api.example.com:443")
  assert.equal(moyai.seen.length, 2)
})

test("concurrent exchanges build on each other's token, and a failed one changes nothing", async t => {
  const { proxy } = await fixture(t)
  proxy.begin({ token: "0", hosts: [] }, new AbortController().signal)
  const extend = async (token: string | undefined) => {
    await new Promise(resolve => setImmediate(resolve))
    return { secretProxy: { token: String(Number(token) + 1), hosts: [] } }
  }
  const failed = proxy.exchange(async () => { throw new Error("refused") })
  const results = await Promise.all([proxy.exchange(extend), proxy.exchange(extend), assert.rejects(failed, /refused/)])
  assert.deepEqual(results.slice(0, 2), [{ secretProxy: { token: "1", hosts: [] } }, { secretProxy: { token: "2", hosts: [] } }])
  proxy.end()
  await proxy.exchange(async token => { assert.equal(token, undefined); return {} })
})

test("harnesses trust the proxy on top of the certificates they already had", async t => {
  const { app, proxy } = await fixture(t, { NO_PROXY: "internal.example" })
  assert.equal(proxy.fingerprint, new X509Certificate(ca).fingerprint256)
  const env = secretProxyEnvironment()
  assert.equal(env.HTTPS_PROXY, `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`)
  assert.equal(env.NO_PROXY, "internal.example,localhost,127.0.0.1,::1,moyai.example")
  const bundle = readFileSync(env.SSL_CERT_FILE!, "utf8")
  assert.ok(bundle.trimEnd().endsWith(ca))
  assert.ok(bundle.split("BEGIN CERTIFICATE").length > 50)
  assert.equal(readFileSync(env.NODE_EXTRA_CA_CERTS!, "utf8").trim(), ca)
  await app.close()
  assert.deepEqual(secretProxyEnvironment(), {})
  assert.equal(existsSync(env.SSL_CERT_FILE!), false)
})

test("a sandbox with its own proxy, or no certificate, reports that it cannot use placeholders", async t => {
  for (const environment of [{ https_proxy: "http://corporate.example" }, { MOYAI_PLACEHOLDER_CA: undefined }]) {
    const { proxy } = await fixture(t, environment)
    assert.equal(proxy.fingerprint, undefined)
    assert.deepEqual(secretProxyEnvironment(), {})
  }
})

test("a wildcard covers subdomains only", () => {
  assert.equal(secretHostMatches(["*.example.com"], "api.EXAMPLE.com."), true)
  assert.equal(secretHostMatches(["*.example.com"], "example.com"), false)
  assert.equal(secretHostMatches(["*.example.com"], "badexample.com"), false)
  assert.equal(secretHostMatches(["example.com"], "api.example.com"), false)
})
