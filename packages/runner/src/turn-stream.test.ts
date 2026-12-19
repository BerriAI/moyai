import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { it } from "node:test"
import { TurnStream } from "./turn-stream.js"

it("keeps approval and native session identifiers intact while redacting journal content", async t => {
  const stream = new TurnStream("run", "session", 1)
  stream.emit({ type: "native_session", nativeSessionId: "native-id" }, ["id"])
  stream.emit({ type: "approval_request", approvalId: "approval-id", toolName: "Edit", summary: "id", input: {} }, ["id"])
  stream.emit({ type: "complete", text: "id" }, ["id"])
  stream.finish()
  assert.equal(stream.nativeSessionId(), "native-id")
  assert.deepEqual(stream.completedResult(), { type: "complete", text: "[REDACTED]" })
  const server = createServer((_req, res) => stream.attach(res, 0)).listen(0, "127.0.0.1")
  t.after(() => server.close())
  await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const replay = await fetch(`http://127.0.0.1:${address.port}`).then(response => response.text())
  assert.deepEqual(JSON.parse(replay.split("\n")[1]!), {
    type: "approval_request", approvalId: "approval-id", toolName: "Edit", summary: "[REDACTED]", input: {},
  })
})

it("keeps idle turn streams open without advancing the replay cursor", { timeout: 5000 }, async () => {
  const stream = new TurnStream("run", "session", 1, 20)
  const idleTimeout = 200
  const server = createServer((req, res) => {
    res.setTimeout(idleTimeout, () => res.destroy())
    stream.attach(res, req.method === "POST" ? 0 : 1)
  })
  server.listen(0, "127.0.0.1")
  try {
    await once(server, "listening")
    const address = server.address()
    assert.ok(address && typeof address === "object")
    const endpoint = `http://127.0.0.1:${address.port}`
    const first = { type: "delta", text: "first" } as const
    const second = { type: "delta", text: "second" } as const
    const initial = await fetch(`${endpoint}/turns`, { method: "POST" })
    const initialBody = initial.text()
    void initialBody.catch(() => {})
    await delay(idleTimeout * 2)
    stream.emit(first, [])

    const replay = await fetch(`${endpoint}/turns/run/events?after=1`)
    const replayBody = replay.text()
    void replayBody.catch(() => {})
    await delay(idleTimeout * 2)
    stream.emit(second, [])
    stream.finish()

    const [initialText, replayText] = await Promise.all([initialBody, replayBody])
    assert.ok(initialText.startsWith("\n"))
    assert.ok(replayText.startsWith("\n"))
    const events = (body: string) => body.split("\n").filter(Boolean).map(line => JSON.parse(line))
    assert.deepEqual(events(initialText), [first])
    assert.deepEqual(events(replayText), [second])
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
