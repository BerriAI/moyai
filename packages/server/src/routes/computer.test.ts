import assert from "node:assert/strict"
import { randomUUID, sign } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import websocket from "@fastify/websocket"
import Fastify from "fastify"
import { WebSocket } from "ws"
import { createRunnerApp } from "@commit/runner"
import { DEFAULT_BLUEPRINTS } from "@commit/shared"
import { createServer } from "../index.js"
import { loadConfig } from "../config.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { runnerBindKeys } from "../runtime/runner-bind.fixture.js"

it("isolates concurrent desktops, rejects pool exhaustion and releases only the owner", async t => {
  const { privateKey, publicKey } = runnerBindKeys()
  const endpoints = await Promise.all([1, 2].map(async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "commit-warm-"))
    const runner = createRunnerApp({ workspaceDir, computer: true, bindPublicKey: publicKey })
    t.after(async () => {
      await runner.close()
      await rm(workspaceDir, { recursive: true, force: true })
    })
    return runner.listen({ host: "localhost", port: 0 })
  }))
  const pool = new WarmEndpointPoolProvider(endpoints, "portable", undefined, loadConfig({
    COMMIT_CHECKPOINT_STORAGE: "local", COMMIT_RUNNER_BIND_PRIVATE_KEY: privateKey,
  }))
  const allocate = (id: string) => pool.allocate(id, DEFAULT_BLUEPRINTS[0])
  const [a, b] = await Promise.all([allocate("first"), allocate("second")])
  assert.notEqual(a.endpoint, b.endpoint)
  assert.equal((await pool.checkActivity(a.endpoint)).sessionId, "first")
  await assert.rejects(allocate("third"), /No free warm/)
  const { challenge } = await fetch(a.endpoint + "/reset/challenge").then(res => res.json()) as { challenge: string }
  const payload = JSON.stringify({ challenge, nonce: randomUUID(), expiresAt: Date.now() + 10_000, action: "release", sessionId: "second", origins: [] })
  const signature = sign(null, Buffer.from(payload), privateKey).toString("base64url")
  const stale = await fetch(a.endpoint + "/reset", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payload, signature }),
  })
  assert.equal(stale.status, 409)
  await pool.release(a.sandboxId, a.endpoint, "first")
  assert.equal((await allocate("third")).endpoint, a.endpoint)
  assert.equal((await pool.checkActivity(b.endpoint)).sessionId, "second")
})

it("authorizes the owner and origin on HTTP, media and live streams and fences stale epochs", async t => {
  const runner = Fastify()
  await runner.register(websocket)
  let key: string | undefined
  runner.addHook("preHandler", async (req, reply) => {
    if (!key || req.headers["x-commit-computer"] !== key) return reply.status(403).send()
  })
  runner.get("/computer", async () => ({ running: true }))
  runner.post("/computer", async () => ({ running: true }))
  runner.get("/computer/media/:id", async (req, reply) => {
    if (req.headers.range === "bytes=1-3") {
      return reply.code(206).type("video/mp4").header("accept-ranges", "bytes")
        .header("content-range", "bytes 1-3/7").send(Buffer.from("xam"))
    }
    if (req.headers.range) return reply.code(416).header("content-range", "bytes */7").send()
    return reply.type("image/png").send(Buffer.from("example"))
  })
  runner.get("/computer/stream", { websocket: true }, socket => { socket.send("live") })
  const endpoint = await runner.listen({ host: "localhost", port: 0 })
  const origin = "https://commit.example.test"
  const secret = randomUUID()
  t.after(() => runner.close())
  const config = loadConfig({
    COMMIT_CHECKPOINT_STORAGE: "local",
    COMMIT_TEMPORAL_ENABLED: "false", COMMIT_AUTH_MODE: "proxy",
    COMMIT_AUTH_PROXY_SECRET: secret, COMMIT_PUBLIC_URL: origin,
  })
  const server = await createServer({ config })
  const { app, store, orchestrator } = server
  t.after(() => server.close())
  const owner = { origin, "x-commit-auth-secret": secret, "x-commit-user-email": "owner@example.test" }
  const other = { ...owner, "x-commit-user-email": "other@example.test" }
  const created = await app.inject({ method: "POST", url: "/api/sessions", headers: owner, payload: { title: "Test" } })
  const id = created.json().session.id
  const session = await store.updateSession(id, { sandboxId: "test", sandboxEndpoint: endpoint, writerEpoch: 1 })
  const target = await orchestrator.computerTarget(session!)
  key = target?.headers["x-commit-computer"]
  const path = `/api/sessions/${id}/computer`
  const media = path + "/media/" + randomUUID()
  const address = await app.listen({ port: 0, host: "localhost" })
  for (const url of [path, media]) {
    assert.equal((await app.inject({ url })).statusCode, 401)
    assert.equal((await app.inject({ url, headers: other })).statusCode, 404)
    const response = await app.inject({ url, headers: owner })
    assert.equal(response.statusCode, 200)
    assert.match(String(response.headers["cache-control"]), /no-store/)
    assert.ok(!response.body.includes(key!))
  }
  const head = await app.inject({ method: "HEAD", url: media, headers: owner })
  assert.equal(head.statusCode, 200)
  assert.equal(head.headers["content-length"], "7")
  assert.equal(head.rawPayload.length, 0)
  const range = "bytes=1-3"
  assert.equal((await app.inject({ url: media, headers: { ...other, range } })).statusCode, 404)
  const part = await app.inject({ url: media, headers: { ...owner, range } })
  assert.equal(part.statusCode, 206)
  assert.equal(part.headers["accept-ranges"], "bytes")
  assert.equal(part.headers["content-range"], "bytes 1-3/7")
  assert.equal(part.headers["content-length"], "3")
  assert.equal(part.body, "xam")
  const invalid = await app.inject({ url: media, headers: { ...owner, range: "bytes=7-" } })
  assert.equal(invalid.statusCode, 416)
  assert.equal(invalid.headers["content-range"], "bytes */7")
  const command = { method: "POST" as const, url: path, payload: { action: "open" } }
  assert.equal((await app.inject({ ...command, headers: other })).statusCode, 404)
  assert.equal((await app.inject({ ...command, headers: { ...owner, origin: "https://other.example.test" } })).statusCode, 403)
  assert.equal((await app.inject({ ...command, headers: owner })).statusCode, 200)
  const url = `${address.replace(/^http/, "ws")}${path}/stream?clientId=${randomUUID()}&mode=view&epoch=1`
  const live = new WebSocket(url, { headers: owner })
  const [frame] = await once(live, "message")
  assert.equal(frame.toString(), "live")
  live.close()
  await once(live, "close")
  for (const headers of [other, { ...owner, origin: "https://other.example.test" }]) {
    const unauthorized = new WebSocket(url, { headers })
    await assert.rejects(once(unauthorized, "open"), /403|404/)
  }
  await store.updateSession(id, { writerEpoch: 2 })
  const stale = new WebSocket(url, { headers: owner })
  assert.equal((await once(stale, "close"))[0], 1008)
  assert.equal((await app.inject({ url: path, headers: owner })).statusCode, 503)
})

it("finishes server shutdown with an open computer WebSocket", async t => {
  const runner = Fastify()
  await runner.register(websocket)
  runner.get("/computer/stream", { websocket: true }, socket => { socket.send("live") })
  const endpoint = await runner.listen({ host: "localhost", port: 0 })
  t.after(() => runner.close())

  const origin = "https://commit.example.test"
  const secret = randomUUID()
  const config = loadConfig({
    COMMIT_TEMPORAL_ENABLED: "false", COMMIT_AUTH_MODE: "proxy",
    COMMIT_AUTH_PROXY_SECRET: secret, COMMIT_PUBLIC_URL: origin, COMMIT_HTTP_DRAIN_SECONDS: "1",
    COMMIT_CHECKPOINT_STORAGE: "local",
  })
  const server = await createServer({ config })
  t.after(() => server.close())
  const headers = { origin, "x-commit-auth-secret": secret, "x-commit-user-email": "owner@example.test" }
  const created = await server.app.inject({ method: "POST", url: "/api/sessions", headers, payload: { title: "Test" } })
  assert.equal(created.statusCode, 201)
  const id = created.json().session.id
  await server.store.updateSession(id, { sandboxId: "test", sandboxEndpoint: endpoint, writerEpoch: 1 })
  const address = await server.app.listen({ port: 0, host: "localhost" })
  const url = `${address.replace(/^http/, "ws")}/api/sessions/${id}/computer/stream?clientId=${randomUUID()}&mode=view&epoch=1`
  const client = new WebSocket(url, { headers })
  const deadline = new AbortController()
  try {
    const [frame] = await once(client, "message", { signal: AbortSignal.timeout(3000) })
    assert.equal(frame.toString(), "live")
    client.pause()
    await Promise.race([
      server.close(),
      delay(3000, undefined, { signal: deadline.signal }).then(() => assert.fail("Shutdown waited for the computer WebSocket")),
    ])
  } finally {
    deadline.abort()
    client.terminate()
  }
})

it("finishes server shutdown while a computer WebSocket upgrade is in flight", async t => {
  const origin = "https://commit.example.test"
  const secret = randomUUID()
  const config = loadConfig({
    COMMIT_TEMPORAL_ENABLED: "false", COMMIT_AUTH_MODE: "proxy",
    COMMIT_AUTH_PROXY_SECRET: secret, COMMIT_PUBLIC_URL: origin, COMMIT_HTTP_DRAIN_SECONDS: "1",
    COMMIT_CHECKPOINT_STORAGE: "local",
  })
  const server = await createServer({ config })
  t.after(() => server.close())
  const headers = { origin, "x-commit-auth-secret": secret, "x-commit-user-email": "owner@example.test" }
  let entered!: () => void
  const upgradeEntered = new Promise<void>(resolve => { entered = resolve })
  let resume!: () => void
  const resumeUpgrade = new Promise<void>(resolve => { resume = resolve })
  server.app.addHook("preHandler", async (request, reply) => {
    if (!request.ws) return
    entered()
    await resumeUpgrade
    return reply.code(403).send()
  })
  const created = await server.app.inject({ method: "POST", url: "/api/sessions", headers, payload: { title: "Test" } })
  assert.equal(created.statusCode, 201)
  const address = await server.app.listen({ port: 0, host: "localhost" })
  const url = `${address.replace(/^http/, "ws")}/api/sessions/${created.json().session.id}/computer/stream?clientId=${randomUUID()}&mode=view&epoch=1`
  const client = new WebSocket(url, { headers })
  client.on("error", () => {})
  const deadline = new AbortController()
  try {
    await Promise.race([
      upgradeEntered,
      delay(3000, undefined, { signal: deadline.signal }).then(() => assert.fail("Computer WebSocket did not reach the upgrade hook")),
    ])
    await Promise.race([
      server.close(),
      delay(3000, undefined, { signal: deadline.signal }).then(() => assert.fail("Shutdown waited for the in-flight computer WebSocket upgrade")),
    ])
  } finally {
    deadline.abort()
    resume()
    client.terminate()
  }
})
