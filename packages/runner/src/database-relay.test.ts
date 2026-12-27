import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { connect, type AddressInfo, type Socket } from "node:net"
import { test, type TestContext } from "node:test"
import { Secret } from "@moyai/shared"
import { WebSocketServer } from "ws"
import { DatabaseRelay } from "./database-relay.js"
import { isRelayPort } from "./loopback-relay.js"

const TLS_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])
const START = Buffer.from([0, 0, 0, 9, 0, 3, 0, 0, 0])

/** The Moyai server. It opens connections to `analytics`, refuses any other, and answers with what it was sent. */
async function setup(t: TestContext) {
  const reached: { url?: string; authorization?: string }[] = []
  const sockets = new WebSocketServer({ noServer: true })
  const server = createServer().on("upgrade", (request, socket, head) => {
    reached.push({ url: request.url, authorization: request.headers.authorization })
    if (!request.url!.includes("/analytics/")) {
      return socket.end("HTTP/1.1 403 Forbidden\r\nx-litellm-error: service_not_in_session\r\ncontent-length: 0\r\n\r\n")
    }
    sockets.handleUpgrade(request, socket, head, opened => opened.on("message", data => opened.send(data)))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const relay = new DatabaseRelay()
  t.after(() => { relay.close(); sockets.clients.forEach(client => client.terminate()); server.close() })
  const services = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway/apis/`, token: new Secret("the run's credential"),
    available: (["analytics", "payroll"] as const).map(name =>
      ({ name, type: "postgres" as const, url: `postgres://db.internal/${name}`, hosts: [], howToUse: "", allow: [] })),
  }
  return { relay, services, reached, sockets, ports: await relay.begin(services) }
}

const open = async (port: number) => {
  const socket = connect(port, "127.0.0.1")
  await once(socket, "connect")
  return socket
}

async function ask(socket: Socket, sent: Buffer): Promise<string> {
  socket.write(sent)
  return String((await once(socket, "data", { signal: AbortSignal.timeout(5000) }))[0])
}

test("a connection is carried as it is, with the turn's credential added on the way", async t => {
  const { ports, reached } = await setup(t)
  const socket = await open(ports.get("analytics")!)
  assert.equal(await ask(socket, Buffer.from("anything")), "anything")
  assert.deepEqual(reached, [{ url: "/gateway/apis/analytics/connect", authorization: "Bearer the run's credential" }])
  assert.ok(isRelayPort(ports.get("analytics")!), "previews can't open it")
})

test("a client that is refused gets a Postgres error, also when it asks for encryption first", async t => {
  const { ports } = await setup(t)
  const socket = await open(ports.get("payroll")!)
  assert.equal(await ask(socket, TLS_REQUEST), "N")
  assert.match(await ask(socket, START), /^E.*SFATAL\0.*C08006\0MMoyai: not connected \(service_not_in_session\)\0\0$/s)
})

test("the end of a turn ends its connections, and the next turn has the same port", async t => {
  const { relay, services, ports, sockets } = await setup(t)
  const port = ports.get("analytics")!
  const socket = await open(port)
  await ask(socket, Buffer.from("anything"))
  const [carried] = sockets.clients
  relay.end()
  await Promise.all([once(socket, "close"), once(carried!, "close")])
  assert.match(await ask(await open(port), START), /this turn can't use this database/)

  assert.equal((await relay.begin(services)).get("analytics"), port)
  assert.equal(await ask(await open(port), Buffer.from("anything")), "anything")
})
