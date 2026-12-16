import assert from "node:assert/strict"
import { test } from "node:test"
import { WebClient } from "@slack/web-api"
import { filePublisher } from "./files.js"

test("Slack file completion can outlast the metadata deadline and stops on cancellation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const bot = new WebClient("example-bot", { timeout: 10_000 })
  const controller = new AbortController()
  // Keep the SDK intact and intercept only the HTTP boundary.
  const transport = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const signal = init.signal
    assert.equal(signal, controller.signal)
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ ok: true })), 12_000)
      signal.addEventListener("abort", () => {
        clearTimeout(timer)
        reject(signal.reason)
      }, { once: true })
    })
  })
  const publish = () => filePublisher(bot, controller.signal).files.completeUploadExternal({
    files: [{ id: "F1" }], channel_id: "C1",
  })
  const slow = publish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(transport.mock.callCount(), 1)
  t.mock.timers.tick(12_000)
  assert.equal((await slow).ok, true)

  const cancelled = assert.rejects(publish(), error => error instanceof Error && error.cause === controller.signal.reason)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await cancelled
  assert.equal(transport.mock.callCount(), 2)
})
