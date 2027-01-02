import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { ComputerLease } from "../scripts/local/computer-lease.mjs"
import { LocalSandboxes } from "../scripts/local/sandboxes.mjs"

function child(lease) {
  const runner = Object.assign(new EventEmitter(), {
    connected: true,
    replies: [],
    send(message, callback) { this.replies.push(message); callback() },
    claim(requestId = "request") {
      this.emit("message", { type: "moyai:computer:claim", requestId })
      return this.replies.at(-1)?.granted
    },
  })
  lease.attach(runner)
  return runner
}

test("the launcher grants one desktop lease and only its owner can release it", () => {
  const lease = new ComputerLease()
  const first = child(lease), second = child(lease)
  assert.equal(first.claim("one"), true)
  assert.deepEqual(first.replies[0], { type: "moyai:computer:lease", requestId: "one", granted: true })
  assert.equal(second.claim(), false)
  second.emit("message", { type: "moyai:computer:release" })
  assert.equal(second.claim(), false)
  assert.equal(first.claim(), true)
  first.emit("message", { type: "moyai:computer:release" })
  assert.equal(second.claim(), true)
  second.connected = false
  second.emit("disconnect")
  assert.equal(first.claim(), true)
  assert.equal(second.listenerCount("message"), 0)
  first.emit("exit")
  const third = child(lease)
  assert.equal(third.claim(), true)
  lease.close()
  assert.equal(third.claim(), false)
})

test("a lost claim reply cannot leave the desktop permanently owned", () => {
  const lease = new ComputerLease()
  const first = child(lease), second = child(lease)
  first.send = (_message, callback) => callback(new Error("Channel closed"))
  first.claim()
  assert.equal(second.claim(), true)
  second.emit("message", { type: "moyai:computer:release" })
  first.send = () => { throw new Error("Channel closed") }
  first.claim()
  assert.equal(second.claim(), true)
})

test("separate local runner processes share the launcher's desktop lease", { timeout: 10000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "moyai-computer-lease-"))
  const runner = join(home, "runner.mjs")
  await writeFile(runner, `import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
createServer((req, res) => {
  if (req.url === "/claim") {
    const requestId = randomUUID()
    const timer = setTimeout(() => { process.off("message", answer); res.writeHead(504).end() }, 1000)
    function answer(message) {
      if (message.type !== "moyai:computer:lease" || message.requestId !== requestId) return
      clearTimeout(timer)
      process.off("message", answer)
      res.end(JSON.stringify(message))
    }
    process.on("message", answer)
    process.send({ type: "moyai:computer:claim", requestId })
  } else {
    if (req.url === "/release") process.send({ type: "moyai:computer:release" })
    if (req.url === "/disconnect") process.disconnect()
    res.end("{}")
  }
}).on("error", error => process.exit(error.code === "EADDRINUSE" ? 98 : 1)).listen(process.env.PORT, "127.0.0.1")`)
  const attach = t.mock.method(ComputerLease.prototype, "attach")
  const sandboxes = new LocalSandboxes(runner, home)
  t.after(async () => {
    await sandboxes.close()
    await rm(home, { recursive: true, force: true })
  })
  // The launcher picks a free port and closes it before the runner listens, so another process can take it in
  // between. The runner then exits 98 and the next start picks a new port.
  const allocate = async (sessionId, tries = 5) => {
    try {
      return await sandboxes.allocate(sessionId)
    } catch (error) {
      if (tries <= 1 || error.message !== "Sandbox runner exited (98)") throw error
      return allocate(sessionId, tries - 1)
    }
  }
  const first = await allocate("first")
  const second = await allocate("second")
  const claim = async target => (await (await fetch(target.endpoint + "/claim")).json()).granted
  assert.equal(await claim(first), true)
  assert.equal(await claim(second), false)
  await fetch(second.endpoint + "/release")
  assert.equal(await claim(second), false)
  await fetch(first.endpoint + "/release")
  assert.equal(await claim(second), true)
  // The runner answers over HTTP before the launcher sees its channel close, so wait for the launcher's own event.
  const disconnected = once(attach.mock.calls.at(-1).arguments[0], "disconnect")
  await fetch(second.endpoint + "/disconnect")
  await disconnected
  assert.equal(await claim(first), true)
})
