import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { connect, createServer } from "node:net"
import { join } from "node:path"
import { createWebSocketStream, type WebSocket } from "ws"
import type { Display } from "./display.js"

// Give this single viewer a connected descriptor. x11vnc never listens on TCP.
// Read-only is enforced in x11vnc even if a client sends raw RFB input.
export async function streamDesktop(display: Display, socket: WebSocket, control: boolean) {
  const path = join(display.dir, randomUUID())
  const server = createServer().listen(path)
  await once(server, "listening")
  const connected = once(server, "connection")
  const client = connect(path)
  const [peer] = await connected
  server.close()
  const vnc = spawn("x11vnc", [
    "-inetd", "-nopw", "-quiet", "-nosel", "-noxdamage", "-noshm", "-display", display.env.DISPLAY,
    ...(control ? ["-clear_keys"] : ["-viewonly"]),
  ], { env: display.env, cwd: display.dir, stdio: [peer, peer, "ignore"] })
  peer.destroy()
  const transport = createWebSocketStream(socket)
  const exited = once(vnc, "close").catch(() => {})
  const stop = async () => {
    client.destroy()
    transport.destroy()
    vnc.kill("SIGTERM")
    const timer = setTimeout(() => vnc.kill("SIGKILL"), 1000)
    await exited
    clearTimeout(timer)
  }
  client.on("error", () => socket.terminate())
  transport.on("error", () => client.destroy())
  void exited.then(() => socket.terminate())
  client.pipe(transport).pipe(client)
  return stop
}
