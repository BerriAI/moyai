import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { ErrorCode, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { LocalComputer } from "./computer/local.js"
import { MacComputer } from "./computer/local-native.js"

const active = () => new AbortController().signal
const timedOut = () => new McpError(ErrorCode.RequestTimeout, "Request timed out")
const success: CallToolResult = { content: [{ type: "text", text: "done" }] }

function fixture(t: TestContext) {
  const calls: string[] = []
  let client: Client | undefined, connections = 0, closes = 0, pings = 0
  let operation: () => Promise<CallToolResult> = async () => { throw timedOut() }
  let barrier: () => Promise<object> = async () => ({})
  // The transport is never started: these tests cannot reach an app or ask for
  // OS permissions. Only the MCP reply/cancellation lifecycle is simulated.
  t.mock.method(Client.prototype, "connect", async function (this: Client) { client = this; connections++ })
  t.mock.method(Client.prototype, "callTool", async (request: { name: string }) => { calls.push(request.name); return operation() })
  t.mock.method(Client.prototype, "ping", async (options: { timeout?: number }) => {
    pings++
    assert.equal(options.timeout, 5000, "drain retries must have a bounded wait")
    return barrier()
  })
  t.mock.method(Client.prototype, "notification", async () => {})
  t.mock.method(Client.prototype, "close", async () => { closes++; client?.onclose?.() })
  const native = new MacComputer()
  t.mock.method(native, "permissions", async () => ({ allGranted: true, accessibilityTrusted: true, screenCaptureGranted: true }))
  return { native, calls,
    get counts() { return { connections, closes, pings } },
    set operation(value: typeof operation) { operation = value },
    set barrier(value: typeof barrier) { barrier = value },
    disconnect() { assert.ok(client); client.onclose?.() },
  }
}

test("a timed-out native action must pass the FIFO barrier before another action", async t => {
  const f = fixture(t)
  await assert.rejects(f.native.call("get_app_state", { app: "Safari" }, active()), /Request timed out/)
  let drained!: () => void
  const pending = new Promise<object>(resolve => { drained = () => resolve({}) })
  f.barrier = () => pending
  f.operation = async () => success
  const next = f.native.call("click", { app: "Safari", x: 1, y: 2 }, active())
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.calls, ["get_app_state"], "a tool timeout is not proof that the app stopped")
  assert.deepEqual(f.counts, { connections: 1, closes: 0, pings: 1 })
  drained()
  assert.deepEqual(await next, success)
  assert.deepEqual(f.calls, ["get_app_state", "click"])
  await f.native.close()
  assert.equal(f.counts.closes, 1)
})

test("an unconfirmed native timeout keeps the desktop lease until a later drain succeeds", async t => {
  const f = fixture(t)
  let releases = 0
  const computer = new LocalComputer(f.native, { acquire: async () => true, release: () => { releases++ } })
  const result = await computer.desktop({ action: "get_app_state", app: "Safari" }, active())
  assert.equal(result.isError, true)
  f.barrier = async () => { throw timedOut() }
  await assert.rejects(computer.end(), /remains reserved/)
  assert.equal(releases, 0)
  assert.equal(computer.busy, true)
  assert.equal(f.counts.closes, 0, "keep the native FIFO alive so its completion can be checked again")
  assert.equal((await computer.desktop({ action: "list_apps" }, active())).isError, true)
  assert.deepEqual(f.calls, ["get_app_state"], "a failed drain must not send another native action")
  f.barrier = async () => ({})
  await computer.end()
  assert.equal(releases, 1)
  assert.equal(computer.busy, false)
  assert.equal(f.counts.closes, 1)
})

test("losing the native connection after a timeout cannot silently release control or reconnect", async t => {
  const f = fixture(t)
  let releases = 0
  const computer = new LocalComputer(f.native, { acquire: async () => true, release: () => { releases++ } })
  await computer.desktop({ action: "get_app_state", app: "Safari" }, active())
  f.disconnect()
  await assert.rejects(computer.end(), /remains reserved/)
  assert.equal(releases, 0)
  assert.equal(computer.busy, true)
  assert.equal((await computer.desktop({ action: "list_apps" }, active())).isError, true)
  assert.equal(f.counts.connections, 1)
  assert.equal(f.counts.closes, 0)
  assert.deepEqual(f.calls, ["get_app_state"])
})
