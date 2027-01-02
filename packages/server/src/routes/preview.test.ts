import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { test } from "node:test"
import Fastify from "fastify"
import websocket from "@fastify/websocket"
import { WebSocket } from "ws"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { publicationToken } from "../runtime/delegation-access.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { previewId } from "./publications.js"
import { createPreviewServer } from "./preview.js"
import { registerRunnerPreview } from "../../../runner/src/preview.js"

test("private artifact snapshots and HTTP/WS previews use the owner and current sandbox", { timeout: 15000 }, async t => {
  const origin = "https://moyai.example.test"
  const secret = randomUUID()
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_AUTH_MODE: "proxy",
    MOYAI_AUTH_PROXY_SECRET: secret, MOYAI_PUBLIC_URL: origin, MOYAI_PREVIEW_DOMAIN: "preview.example-other.test",
  })
  const app = Fastify()
  await app.register(websocket)
  app.post("/echo", async (req, reply) => reply.header("x-frame-options", "DENY")
    .header("content-security-policy", "default-src 'self'; frame-ancestors 'none', img-src https:")
    .send({ data: req.body, key: req.headers["x-moyai-preview-key"], cookie: req.headers.cookie,
      proxyIdentity: req.headers["x-auth-request-user"] }))
  app.get("/echo", { websocket: true }, ws => { ws.on("message", data => ws.send(data.toString())) })
  await app.listen({ host: "127.0.0.1", port: 0 })
  t.after(() => app.close())
  const port = (app.server.address() as { port: number }).port
  const secondary = Fastify()
  secondary.get("/health", async () => "second preview port")
  await secondary.listen({ host: "127.0.0.1", port: 0 })
  t.after(() => secondary.close())
  const secondPort = (secondary.server.address() as { port: number }).port
  const runner = Fastify()
  await runner.register(websocket)
  let currentEpoch = 1
  const binding = registerRunnerPreview(runner, (_id, epoch) => epoch === currentEpoch)
  const endpoint = await runner.listen({ host: "127.0.0.1", port: 0 })
  t.after(() => runner.close())
  const server = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(() => server.close())
  const nestedConfig = { ...config, previewDomain: "preview.moyai.example.test" }
  await (await createPreviewServer(nestedConfig, server.store, server.orchestrator))?.close()
  await assert.rejects(createPreviewServer({ ...nestedConfig, publicUrl: "http://moyai.example.test" }, server.store, server.orchestrator),
    /Nested previews require an HTTPS UI/)
  const owner = { origin, "x-moyai-auth-secret": secret, "x-moyai-user-email": "owner@example.test" }
  const other = { ...owner, "x-moyai-user-email": "other@example.test" }
  const created = await server.app.inject({ method: "POST", url: "/api/sessions", headers: owner, payload: { title: "Run the app" } })
  assert.equal(created.statusCode, 201, created.body)
  const { session: { id } } = created.json()
  const session = await server.store.updateSession(id, { sandboxId: "sandbox", sandboxEndpoint: endpoint, writerEpoch: 1 })
  assert.ok(session)
  const run = await server.store.createRun({
    id: randomUUID(), sessionId: id, initiatorUserId: session.userId, initiatorSource: "web",
    operationKey: randomUUID(), startedAt: new Date().toISOString(), finishedAt: null, status: "running",
    prompt: "Run the app", harnessId: session.harnessId, modelId: session.modelId,
    sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, traceId: null, error: null,
  })
  const target = await server.orchestrator.previewTarget(session)
  assert.ok(target)
  binding.bind(id, 1, target.headers["x-moyai-preview-key"])
  const url = `/api/internal/publications/${run.id}`
  const headers = { authorization: `Bearer ${publicationToken(config, run.id, 1)}` }
  const payload = { kind: "artifact", writerEpoch: 1, path: "docs/readme.md", content: Buffer.from("# Snapshot").toString("base64") }
  assert.equal((await server.app.inject({ method: "POST", url, payload })).statusCode, 401)
  const artifact = await server.app.inject({ method: "POST", url, headers, payload })
  assert.equal(artifact.statusCode, 201, artifact.body)
  const artifactUrl = `/api/sessions/${id}/artifacts/${artifact.json().id}`
  // attach_file hands this link to the agent: the session in the web app, opened on the attached file.
  assert.equal(artifact.json().url, `${origin}/sessions/${id}#panel=artifact%3A${artifact.json().id}`)
  assert.equal((await server.app.inject({ url: artifactUrl, headers: other })).statusCode, 404)
  assert.equal((await server.app.inject({ url: artifactUrl, headers: owner })).body, "# Snapshot")
  const empty = await server.app.inject({ method: "POST", url, headers, payload: { ...payload, path: "docs/empty.md", content: "" } })
  assert.equal(empty.statusCode, 201)
  const emptyFile = await server.app.inject({ url: `/api/sessions/${id}/artifacts/${empty.json().id}`, headers: owner })
  assert.equal(emptyFile.statusCode, 200)
  assert.equal(emptyFile.body, "")
  const publication = await server.app.inject({ method: "POST", url, headers, payload: { kind: "preview", writerEpoch: 1, name: "My app", ports: [port, secondPort] } })
  assert.equal(publication.statusCode, 201, publication.body)
  const preview = publication.json().id
  assert.equal(preview, previewId(secret, id, "my APP"))
  const access = (headers: Record<string, string>) => server.app.inject({ method: "POST", url: `/api/sessions/${id}/previews/${preview}/access`, headers })
  assert.equal((await access(other)).statusCode, 404)
  const granted = await access(owner)
  assert.equal(granted.statusCode, 200, granted.body)
  const { url: ticket, origin: previewOrigin } = granted.json()
  const { host, pathname, search } = new URL(ticket)
  assert.equal(host, `${preview}.preview.example-other.test`)
  const proxy = server.previews!
  const exchange = await proxy.inject({ url: pathname + search, headers: { host } })
  assert.equal(exchange.statusCode, 303, exchange.body)
  assert.match(String(exchange.headers["set-cookie"]), /HttpOnly/i)
  assert.match(String(exchange.headers["set-cookie"]), /Secure/i)
  assert.match(String(exchange.headers["set-cookie"]), /SameSite=None/i)
  assert.match(String(exchange.headers["set-cookie"]), /Partitioned/i)
  assert.doesNotMatch(String(exchange.headers["set-cookie"]), /Domain=/i)
  const cookie = String(exchange.headers["set-cookie"]).split(";")[0]
  assert.equal((await proxy.inject({ url: "/echo", headers: { host } })).statusCode, 403)
  const echoed = await proxy.inject({ method: "POST", url: "/echo", headers: { host, cookie, origin: previewOrigin, "x-auth-request-user": "proxy-user" }, payload: { hello: "preview" } })
  assert.equal(echoed.statusCode, 200, echoed.body)
  assert.deepEqual(echoed.json(), { data: { hello: "preview" } })
  assert.equal(echoed.headers["x-frame-options"], undefined)
  assert.equal(echoed.headers["content-security-policy"], `frame-ancestors ${origin}; worker-src 'none', default-src 'self', img-src https:`)
  const cold = await proxy.inject({ url: "/health", headers: {
    host: `${preview}-${secondPort}.preview.example-other.test`, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document",
  } })
  assert.equal(cold.statusCode, 303)
  const authorization = new URL(cold.headers.location!)
  assert.equal(authorization.origin, origin)
  assert.equal(authorization.searchParams.get("port"), String(secondPort))
  assert.equal((await server.app.inject({ url: authorization.pathname + authorization.search, headers: other })).statusCode, 404)
  const open = await server.app.inject({ url: authorization.pathname + authorization.search, headers: owner })
  assert.equal(open.statusCode, 303)
  const fresh = await server.app.inject({ url: open.headers.location!, headers: owner })
  assert.equal(fresh.statusCode, 303)
  const newTicket = new URL(fresh.headers.location!)
  assert.notEqual(newTicket.search, search)
  const secondHeaders = { host: newTicket.host }
  const secondExchange = await proxy.inject({ url: newTicket.pathname + newTicket.search, headers: secondHeaders, remoteAddress: "192.0.2.2" })
  assert.equal(secondExchange.headers.location, "/health")
  const secondCookie = String(secondExchange.headers["set-cookie"]).split(";")[0]
  assert.equal((await proxy.inject({ url: "/health", headers: { ...secondHeaders, cookie: secondCookie } })).body, "second preview port")
  assert.equal((await proxy.inject({ url: "/health", headers: { ...secondHeaders, cookie } })).statusCode, 403)
  assert.equal((await proxy.inject({ url: newTicket.pathname + newTicket.search, headers: secondHeaders, remoteAddress: "192.0.2.3" })).statusCode, 403)
  const unsafe = await server.app.inject({ url: authorization.pathname + "?path=%2F%2Fevil.example", headers: owner })
  assert.equal(unsafe.statusCode, 400)
  const listener = await proxy.listen({ host: "127.0.0.1", port: 0 })
  const socket = new WebSocket(listener.replace("http:", "ws:") + "/echo", { headers: { host, cookie, origin: previewOrigin } })
  t.after(() => socket.terminate())
  await once(socket, "open")
  socket.send("hello")
  assert.equal((await once(socket, "message"))[0].toString(), "hello")
  socket.close()
  await once(socket, "close")
  currentEpoch = 2
  await server.store.updateSession(id, { sandboxId: null, sandboxEndpoint: null, writerEpoch: 2 })
  assert.equal((await proxy.inject({ url: "/echo", headers: { host, cookie } })).statusCode, 410)
  assert.deepEqual((await access(owner)).json(), { stopped: true })
  assert.equal((await server.app.inject({ url: artifactUrl, headers: owner })).body, "# Snapshot")

  for (let attempt = 1; attempt < 600; attempt++) {
    assert.equal((await proxy.inject({ url: pathname, headers: { host } })).statusCode, 403)
  }
  const limited = await proxy.inject({ url: pathname, headers: { host } })
  assert.equal(limited.statusCode, 429)
  assert.ok(Number(limited.headers["retry-after"]) > 0)
  assert.equal((await proxy.inject({ url: "/echo", headers: { host, cookie } })).statusCode, 410)
  await server.store.updateUser(session.userId, { revokeSessions: true })
  assert.equal((await proxy.inject({ url: "/echo", headers: { host, cookie } })).statusCode, 403)
})
