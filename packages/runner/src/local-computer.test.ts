import assert from "node:assert/strict"
import { test } from "node:test"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema } from "@moyai/shared"
import { LocalComputer, registerLocalComputer } from "./computer/local.js"
import type { NativeComputer } from "./computer/local-native.js"

const png = { type: "image" as const, mimeType: "image/png", data: Buffer.from("png screenshot").toString("base64") }
const req = RunnerTurnRequestSchema.parse({ sessionId: "local", runId: "run", writerEpoch: 1, prompt: "Use my browser",
  harness: DEFAULT_HARNESSES[0], modelId: "test", computerKey: "owner-secret", localComputer: true,
  gatewayBaseUrl: "http://gateway.example/v1", gatewayApiKey: "test", attribution: {
    "x-moyai-user-id": "owner", "x-moyai-session-id": "local", "x-moyai-run-id": "run", "x-moyai-harness-id": "claude-code",
  } })

function fixture() {
  const calls: { name: string; args: Record<string, unknown> }[] = []
  let granted = true, available = true, checks = 0, onboarding = 0, closed = 0, claims = 0, releases = 0
  let operation: (name: string, args: Record<string, unknown>) => Promise<CallToolResult> = async () => ({ content: [{ type: "text", text: "Observed app" }, png] })
  const native: NativeComputer = {
    pid: null,
    permissions: async () => { checks++; return { allGranted: granted, accessibilityTrusted: granted, screenCaptureGranted: granted } },
    requestPermissions: async () => { onboarding++ },
    call: async (name, args) => { calls.push({ name, args }); return operation(name, args) },
    close: async () => { closed++ },
  }
  const computer = new LocalComputer(native, { acquire: async () => { claims++; return available }, release: () => { releases++ } })
  return { computer, calls, native,
    get counts() { return { checks, onboarding, closed, claims, releases } },
    set granted(value: boolean) { granted = value }, set available(value: boolean) { available = value },
    set operation(value: typeof operation) { operation = value },
  }
}
const active = () => new AbortController().signal
const resultText = (result: CallToolResult) => result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n")

test("local computer discovery is lazy and requires the explicit local turn grant", async t => {
  const f = fixture(), app = Fastify()
  const handle = registerLocalComputer(app, () => f.computer)
  await app.listen({ host: "127.0.0.1", port: 0 })
  const client = new Client({ name: "test", version: "1" })
  t.after(async () => { await client.close(); await app.close() })
  assert.equal(handle.begin({ ...req, localComputer: undefined }, active()), undefined)
  assert.equal(handle.begin({ ...req, computerKey: undefined }, active()), undefined)
  const endpoint = handle.begin(req, active())!
  const url = endpoint.url.replace("localhost", "127.0.0.1")
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${endpoint.token}` } } }))
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["desktop", "capture"])
  assert.deepEqual(f.counts, { checks: 0, onboarding: 0, closed: 0, claims: 0, releases: 0 })
  const denied = await app.inject({ url: "/computer" })
  assert.equal(denied.statusCode, 403)
  const state = await app.inject({ url: "/computer", headers: { "x-moyai-computer": req.computerKey! } })
  assert.equal(state.json().local.permissions, "unknown")
  assert.equal(f.counts.checks, 0)
  assert.throws(() => handle.begin({ ...req, computerKey: "other-owner" }, active()), /binding changed/)
  await handle.end()
  assert.equal((await fetch(url, { method: "POST", headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" }, body: "{}" })).status, 403)
})

test("only an explicit owner permission action opens onboarding", async t => {
  const f = fixture(), app = Fastify()
  f.granted = false
  const handle = registerLocalComputer(app, () => f.computer)
  await app.listen({ host: "127.0.0.1", port: 0 })
  t.after(() => app.close())
  handle.begin(req, active())
  const headers = { "x-moyai-computer": req.computerKey! }
  assert.equal((await app.inject({ method: "POST", url: "/computer", payload: { action: "permissions" } })).statusCode, 403)
  const checked = await app.inject({ method: "POST", url: "/computer", headers, payload: { action: "open" } })
  assert.equal(checked.json().local.permissions, "required")
  assert.match(checked.json().local.message, /Accessibility and Screen Recording/)
  assert.equal(f.counts.onboarding, 0)
  await app.inject({ method: "POST", url: "/computer", headers, payload: { action: "permissions" } })
  assert.equal(f.counts.onboarding, 1)
  assert.equal(f.calls.length, 0)
  assert.equal(f.counts.claims, 0)
  assert.equal((await app.inject({ method: "POST", url: "/computer", headers, payload: { action: "record" } })).statusCode, 400)
})

test("missing permissions and another session's lease prevent native actions", async t => {
  const f = fixture()
  t.after(() => f.computer.close())
  f.granted = false
  const denied = await f.computer.desktop({ action: "list_apps" }, active())
  assert.equal(denied.isError, true)
  assert.match(resultText(denied), /Open Computer Use/)
  assert.equal(f.counts.onboarding, 0)
  assert.equal(f.counts.claims, 0)
  f.granted = true; f.available = false
  const busy = await f.computer.desktop({ action: "get_app_state", app: "Safari" }, active())
  assert.equal(busy.isError, true)
  assert.match(resultText(busy), /Another Moyai session/)
  assert.equal(f.calls.length, 0)
})

test("requires an app observation and forwards native coordinates, arguments and images unchanged", async t => {
  const f = fixture()
  t.after(() => f.computer.close())
  assert.equal((await f.computer.desktop({ action: "click", app: "Safari", x: 1, y: 2 }, active())).isError, true)
  assert.equal((await f.computer.desktop({ action: "click", app: "Safari" }, active())).isError, true)
  assert.equal(f.calls.length, 0)
  const image = { ...png, mimeType: "image/webp" }
  f.operation = async () => ({ content: [image, { type: "text", text: "Current browser tabs" }] })
  const observed = await f.computer.desktop({ action: "get_app_state", app: "Safari", window_id: 17, text_limit: "max" }, active())
  assert.deepEqual(observed.content[0], image)
  assert.deepEqual(f.calls[0], { name: "get_app_state", args: { app: "Safari", window_id: 17, text_limit: "max" } })
  await f.computer.desktop({ action: "click", app: "Safari", x: 1.5, y: 20.75, text: "not a click argument" }, active())
  assert.deepEqual(f.calls.at(-1), { name: "click", args: { app: "Safari", x: 1.5, y: 20.75 } })
  await f.computer.desktop({ action: "perform_secondary_action", app: "Safari", element_index: "4", secondary_action: "AXShowMenu" }, active())
  assert.deepEqual(f.calls.at(-1), { name: "perform_secondary_action", args: { app: "Safari", element_index: "4", action: "AXShowMenu" } })
  // The helper requires these explicit methods for input addressed to a
  // nonfocused window selected by get_app_state.window_id.
  await f.computer.desktop({ action: "click", app: "Safari", x: 1, y: 2, click_method: "sky_click", key_method: "sky_key" }, active())
  assert.deepEqual(f.calls.at(-1), { name: "click", args: { app: "Safari", x: 1, y: 2, click_method: "sky_click" } })
  await f.computer.desktop({ action: "type_text", app: "Safari", text: "search", key_method: "sky_key" }, active())
  assert.deepEqual(f.calls.at(-1), { name: "type_text", args: { app: "Safari", text: "search", key_method: "sky_key" } })
  await f.computer.desktop({ action: "press_key", app: "Safari", key: "cmd+l", key_method: "sky_key" }, active())
  assert.deepEqual(f.calls.at(-1), { name: "press_key", args: { app: "Safari", key: "cmd+l", key_method: "sky_key" } })
  assert.equal(f.counts.claims, 1)
  await f.computer.end()
  assert.equal(f.counts.releases, 1)
  const after = await f.computer.desktop({ action: "type_text", app: "Safari", text: "hello" }, active())
  assert.equal(after.isError, true)
  assert.match(resultText(after), /get_app_state/)
})

test("turn cancellation drains an in-flight operation before releasing desktop control", async t => {
  const f = fixture(), abort = new AbortController()
  t.after(() => f.computer.close())
  let finish!: () => void, started!: () => void
  const begun = new Promise<void>(resolve => { started = resolve })
  f.operation = async () => { started(); await new Promise<void>(resolve => { finish = resolve }); return { content: [png] } }
  const first = f.computer.desktop({ action: "get_app_state", app: "Safari" }, abort.signal)
  await begun
  const queued = f.computer.desktop({ action: "list_apps" }, abort.signal)
  abort.abort()
  let ended = false
  const end = f.computer.end().then(() => { ended = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ended, false)
  assert.equal(f.counts.releases, 0)
  finish()
  assert.equal((await first).isError, true)
  assert.equal((await queued).isError, true)
  await end
  assert.equal(f.calls.length, 1)
  assert.equal(f.counts.releases, 1)
  assert.equal(f.counts.closed, 1)
})

test("saves only explicit captures and restricts attachment access to the active computer turn", async t => {
  const f = fixture(), app = Fastify()
  const handle = registerLocalComputer(app, () => f.computer)
  await app.listen({ host: "127.0.0.1", port: 0 })
  t.after(() => app.close())
  handle.begin(req, active())
  await f.computer.capture("Safari", false, active())
  assert.equal((await f.computer.state()).media.length, 0)
  const saved = await f.computer.capture("Safari", true, active())
  const path = /Screenshot saved in (.+?)\. Use send_file/.exec(resultText(saved))![1]
  const file = await handle.readCapture(path)
  assert.equal(file?.type, "image/png")
  assert.equal(await file?.handle.readFile("utf8"), "png screenshot")
  await file?.handle.close()
  assert.equal(await handle.readCapture("/etc/passwd"), undefined)
  const [media] = (await f.computer.state()).media
  assert.equal((await app.inject({ url: `/computer/media/${media.id}`, headers: { "x-moyai-computer": req.computerKey! } })).statusCode, 200)
  await handle.end()
  assert.equal(await handle.readCapture(path), undefined)
  assert.equal(handle.begin({ ...req, localComputer: false }, active()), undefined)
  assert.equal(await handle.readCapture(path), undefined)
})
