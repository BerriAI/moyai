import assert from "node:assert/strict"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { WebSocketServer } from "ws"
import { Tunnel } from "../../shared/src/tunnel"
import { ComputerConnection } from "../src/local/connection"
import type { LocalRunners } from "../src/local/runners"

test("waking up replaces the connection once", async t => {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" })
  await once(server, "listening")
  let connections = 0
  server.on("connection", socket => {
    connections++
    const tunnel = new Tunnel({ send: data => socket.send(data), close: () => socket.close() }, "server", {
      open: (_target, stream) => stream.destroy(),
      message: () => tunnel.message({ type: "ready", computerId: "0b8d3f0e-6c0b-8a55-8d53-0f1a2b3c4d5e" }),
    })
    socket.on("message", data => tunnel.receive(data as Buffer))
  })
  const connection = new ComputerConnection({
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, runners: {} as LocalRunners,
    identity: async () => ({ computerId: "7f1f8a4e-6c0b-4a55-9d53-0f1a2b3c4d5e", name: "Test Mac", platform: "darwin", version: "1" }),
    // Reading them takes a moment, so the old socket has closed by the time the new one opens.
    cookies: () => delay(100, ""),
  })
  t.after(() => { connection.close(); for (const client of server.clients) client.terminate(); server.close() })
  await connection.start()
  assert.equal(await connection.settled(), "online")
  connection.reconnect()
  assert.equal(await connection.settled(), "online")
  await delay(1_500)
  assert.equal(connections, 2)
  assert.equal(connection.state, "online")
})
