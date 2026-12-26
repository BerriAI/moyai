import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { request as httpsRequest } from "node:https"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import websocket from "@fastify/websocket"
import Fastify from "fastify"
import { Secret } from "@moyai/shared"
import { previewPortKey, runnerPreviewPath } from "@moyai/shared/preview-http"
import { GitHubCredentialLease } from "./github-credentials.js"
import { LoopbackRelay } from "./loopback-relay.js"
import { readGrant } from "./oidc-cli.js"
import { registerRunnerPreview } from "./preview.js"
import { WorkloadIdentityLease } from "./workload-identity.js"

async function serve(t: TestContext, server: Server): Promise<number> {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.close(); server.closeAllConnections() })
  return (server.address() as { port: number }).port
}

/** fetch() cleans up a path before it sends it, so the request line is written by hand. */
async function send(port: number, path: string, token?: string): Promise<number> {
  const socket = connect(port, "127.0.0.1")
  socket.write(`GET ${path} HTTP/1.1\r\nHost: relay\r\n${token ? `Authorization: Bearer ${token}\r\n` : ""}Connection: close\r\n\r\n`)
  let reply = ""
  for await (const chunk of socket) reply += chunk
  return Number(reply.split(" ")[1])
}

test("the relay sends the secret only to its upstream, and answers a bad path", async t => {
  const reached: string[] = []
  const upstream = await serve(t, createServer((request, response) => {
    reached.push(`${request.headers.host} ${request.url} ${request.headers.authorization}`)
    response.end()
  }))
  const other = await serve(t, createServer((request, response) => { reached.push(`other ${request.url}`); response.end() }))
  const relay = new LoopbackRelay()
  t.after(() => relay.close())
  await relay.ready
  const local = relay.bind(new URL(`http://127.0.0.1:${upstream}/api/git/`), new Secret("grant"))
  const port = Number(new URL(local.url).port)

  const bad = ["/http://[", "/https://a:99999/", `/http://127.0.0.1:${other}/x`, `//127.0.0.1:${other}/x`, `/\\\\127.0.0.1:${other}/x`,
    `http://127.0.0.1:${other}/x`, "/../admin", "/a/./b", "/%2e%2e/admin", "/..%2fadmin", "/a%5cb"]
  for (const path of bad) {
    assert.equal(await send(port, path), 401, `${path} without a placeholder`)
    assert.equal(await send(port, path, local.placeholder), 400, path)
  }
  assert.deepEqual(reached, [])

  assert.equal(await send(port, "/acme/.github/info/refs?service=git-upload-pack&next=http://x/../y", local.placeholder), 200)
  assert.deepEqual(reached, [
    `127.0.0.1:${upstream} /api/git/acme/.github/info/refs?service=git-upload-pack&next=http://x/../y Bearer grant`,
  ])
})

test("a reply cut off by the server fails instead of hanging", async t => {
  const upstream = await serve(t, createServer((_request, response) => {
    response.writeHead(200, { "content-length": "100" })
    response.write("part", () => response.destroy())
  }))
  const relay = new LoopbackRelay()
  t.after(() => relay.close())
  await relay.ready
  const local = relay.bind(new URL(`http://127.0.0.1:${upstream}/`), new Secret("grant"))
  const reply = fetch(local.url, { headers: { authorization: `Bearer ${local.placeholder}` }, signal: AbortSignal.timeout(5000) })
  await assert.rejects(reply.then(response => response.text()), error => (error as Error).name !== "TimeoutError")
})

async function githubRelay(t: TestContext, onRequest: () => void) {
  const upstream = await serve(t, createServer((request, response) => {
    onRequest()
    request.resume().on("end", () => response.end("{}"))
  }))
  const previous = process.env.MOYAI_INTERNAL_URL
  process.env.MOYAI_INTERNAL_URL = `http://127.0.0.1:${upstream}`
  t.after(() => {
    if (previous === undefined) delete process.env.MOYAI_INTERNAL_URL
    else process.env.MOYAI_INTERNAL_URL = previous
  })
  const workspace = mkdtempSync(join(tmpdir(), "moyai-relay-"))
  const lease = new GitHubCredentialLease(workspace)
  t.after(() => { lease.close(); rmSync(workspace, { recursive: true, force: true }) })
  const env = lease.environment({ PATH: process.env.PATH })
  await lease.begin({ MOYAI_GITHUB_API_RELAY: JSON.stringify({ baseUrl: `http://127.0.0.1:${upstream}/api/internal/github/api/`, token: "grant" }) })
  const state = JSON.parse(readFileSync(join(env.GH_CONFIG_DIR!, "gh-relay.json"), "utf8")) as { host: string; token: string; cert: string }
  return { ...state, port: Number(state.host.split(":")[1]) }
}

test("the GitHub API relay refuses a body the server would not take", async t => {
  let requests = 0
  const relay = await githubRelay(t, () => { requests++ })
  const post = (bytes: number) => new Promise<number>((resolve, reject) => {
    const request = httpsRequest({
      host: "127.0.0.1", port: relay.port, path: "/repos/acme/demo/git/blobs", method: "POST", ca: readFileSync(relay.cert),
      headers: { authorization: `token ${relay.token}` },
    }, response => { response.resume(); resolve(response.statusCode!) })
    request.on("error", reject)
    request.end(Buffer.alloc(bytes))
  })
  assert.equal(await post(10 * 1024 * 1024), 200)
  assert.equal(await post(10 * 1024 * 1024 + 1), 413)
  assert.equal(requests, 1)
})

async function identityRelay(t: TestContext, url: string) {
  const lease = new WorkloadIdentityLease()
  t.after(() => lease.close())
  const env: NodeJS.ProcessEnv = {}
  lease.install(env)
  await lease.begin({ url, capability: new Secret("grant"), expiresAt: 1 })
  return readGrant(env)
}

test("the workload identity relay refuses a large body and keeps serving", async t => {
  const reached: string[] = []
  const upstream = await serve(t, createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    reached.push(body)
    response.end("{}")
  }))
  const local = await identityRelay(t, `http://127.0.0.1:${upstream}/token`)
  const post = async (body: object) => (await fetch(local.url, { method: "POST", body: JSON.stringify(body) })).status
  assert.equal(await post({ capability: local.capability, audience: "x".repeat(16 * 1024) }), 413)
  assert.equal(await post({ capability: "guess" }), 403)
  assert.equal(await post({ capability: local.capability, audience: "aws" }), 200)
  assert.deepEqual(reached.map(body => JSON.parse(body)), [{ capability: "grant", audience: "aws" }])
})

test("a preview cannot open a relay's port", async t => {
  const app = Fastify()
  await app.register(websocket)
  registerRunnerPreview(app, () => true).bind("session", 1, "key")
  await app.ready()
  t.after(() => app.close())
  const preview = async (port: number) => (await app.inject({
    url: `${runnerPreviewPath}/`, headers: { "x-moyai-preview-port": String(port), "x-moyai-preview-key": previewPortKey("key", port) },
  })).statusCode

  const page = await serve(t, createServer((_request, response) => { response.end("page") }))
  assert.equal(await preview(page), 200)

  const relay = new LoopbackRelay()
  t.after(() => relay.close())
  await relay.ready
  assert.equal(await preview(Number(new URL(relay.bind(new URL("http://127.0.0.1:1/"), new Secret("grant")).url).port)), 404)
  assert.equal(await preview((await githubRelay(t, () => {})).port), 404)
  assert.equal(await preview(Number(new URL((await identityRelay(t, "http://127.0.0.1:1/")).url).port)), 404)
})
