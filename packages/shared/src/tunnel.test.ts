import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { createServer, request } from "node:http"
import type { Duplex } from "node:stream"
import { buffer } from "node:stream/consumers"
import { setTimeout as delay } from "node:timers/promises"
import { it } from "node:test"
import { Tunnel, TUNNEL_WINDOW } from "./tunnel.js"

function link(open: { server?: (target: string, stream: Duplex) => void; computer?: (target: string, stream: Duplex) => void } = {}) {
  let sent = 0
  const messages: unknown[] = []
  const refuse = (_: string, stream: Duplex) => void stream.destroy()
  // Deliver later, as a socket would.
  const server: Tunnel = new Tunnel({ send: data => { sent += data.length; setImmediate(() => computer.receive(data)) }, close() { setImmediate(() => computer.close()) } },
    "server", { open: open.server ?? refuse, message: value => messages.push(value) })
  const computer: Tunnel = new Tunnel({ send: data => setImmediate(() => server.receive(data)), close() { setImmediate(() => server.close()) } },
    "computer", { open: open.computer ?? refuse, message: value => messages.push(value) })
  return { server, computer, messages, sent: () => sent }
}

it("carries HTTP both ways at once, including large bodies", async t => {
  const http = createServer(async (req, res) => {
    const body = await buffer(req)
    res.setHeader("x-hash", createHash("sha256").update(body).digest("hex"))
    res.end(body)
  })
  t.after(() => http.close())
  const accept = (_target: string, stream: Duplex) => void http.emit("connection", stream)
  const { server, computer } = link({ server: accept, computer: accept })
  const send = (tunnel: Tunnel, body: Buffer) => new Promise<Buffer>((resolve, reject) => {
    const req = request({ method: "POST", path: "/", createConnection: () => tunnel.open("x"), headers: { "content-length": body.length } }, res => {
      assert.equal(res.headers["x-hash"], createHash("sha256").update(body).digest("hex"))
      buffer(res).then(resolve, reject)
    })
    req.once("error", reject)
    req.end(body)
  })
  const bodies = [Buffer.from("small"), randomBytes(3 * TUNNEL_WINDOW), randomBytes(TUNNEL_WINDOW + 1)]
  const results = await Promise.all(bodies.flatMap(body => [send(server, body), send(computer, body)]))
  results.forEach((result, i) => assert.ok(result.equals(bodies[Math.floor(i / 2)])))
})

it("stops sending when the other end does not read, without blocking other streams", async () => {
  const opened: Duplex[] = []
  const { server, sent } = link({ computer: (_, stream) => { opened.push(stream) } })
  server.open("slow").write(randomBytes(4 * TUNNEL_WINDOW))
  await delay(50)
  assert.ok(sent() < TUNNEL_WINDOW * 1.2, String(sent()))
  const quick = server.open("quick")
  quick.end("hello")
  await delay(20)
  opened[1].end()
  assert.equal((await buffer(opened[1])).toString(), "hello")
})

it("ends every stream when the connection drops, and refuses malformed frames", async () => {
  const { server, computer, messages } = link({ computer: () => {} })
  server.message({ type: "ready" })
  const stream = server.open("x")
  const failed = new Promise<NodeJS.ErrnoException>(resolve => stream.once("error", resolve))
  await delay(10)
  assert.deepEqual(messages, [{ type: "ready" }])
  computer.receive(Buffer.from([1, 0, 0]))
  assert.equal((await failed).code, "ECONNRESET")
  assert.throws(() => server.open("again"), /closed/)
})
