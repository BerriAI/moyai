import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { SpanStatusCode, context, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { errors } from "playwright-core"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, TEST_PASSWORD_TOOL, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge, turnMcpServers } from "./acp-bridge.js"
import { Computer } from "./computer/computer.js"
import { Capture, RecordingError } from "./computer/capture.js"
import { Display } from "./computer/display.js"
import { CaptureFiles } from "./computer/files.js"
import { computerMcp } from "./computer/mcp.js"
import { createRunnerApp } from "./index.js"
import { registerComputer } from "./computer/routes.js"
import { computerEvents } from "./computer/events.js"
import { openAttachment } from "./attachments.js"
import { registerRunnerHttpTelemetry } from "./telemetry.js"
import { readToolErrorClass } from "./tool-errors.js"

const req = RunnerTurnRequestSchema.parse({
  sessionId: "session", runId: "first", writerEpoch: 1, prompt: "Test desktop",
  harness: DEFAULT_HARNESSES[0], modelId: "test", computerKey: randomUUID(),
  gatewayBaseUrl: "https://gateway.example.test/v1", gatewayApiKey: "example",
  attribution: { "x-moyai-user-id": "sample", "x-moyai-session-id": "session", "x-moyai-run-id": "first", "x-moyai-harness-id": "claude-code" },
})

it("tracks desktop helper PIDs during startup and removes them on close or failed startup", {
  skip: process.platform !== "linux", timeout: 5000,
}, async t => {
  const bin = await mkdtemp(join(tmpdir(), "moyai-desktop-helpers-"))
  const path = process.env.PATH
  process.env.PATH = path ? `${bin}:${path}` : bin
  t.after(async () => {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
    await rm(bin, { recursive: true, force: true })
  })
  await writeFile(join(bin, "xauth"), "#!/bin/sh\nread -r line\n", { mode: 0o700 })
  await writeFile(join(bin, "xdpyinfo"), "#!/bin/sh\nexit 0\n", { mode: 0o700 })
  for (const name of ["Xvfb", "dbus-daemon", "openbox"]) {
    await writeFile(join(bin, name), "#!/bin/sh\nexec /bin/sleep 60\n", { mode: 0o700 })
  }

  for (const fail of [false, true]) {
    await t.test(fail ? "failed startup" : "normal startup and close", async t => {
      const computer = new Computer()
      t.after(() => computer.close())
      assert.deepEqual([...computer.helperPids()], [])
      let pids: number[] = []
      t.mock.method(Display.prototype, "page", async () => {
        pids = [...computer.helperPids()]
        if (fail) throw new Error("browser startup failed")
      })
      const opening = computer.action({ action: "open" })
      if (fail) {
        await assert.rejects(opening, /browser startup failed/)
        assert.equal((await computer.state()).running, false)
      } else {
        assert.equal((await opening).running, true)
        assert.deepEqual([...computer.helperPids()], pids)
        for (const pid of pids) assert.doesNotThrow(() => process.kill(pid, 0))
        await computer.close()
      }
      assert.equal(new Set(pids).size, 3)
      assert.deepEqual([...computer.helperPids()], [])
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
    })
  }
})

it("fails immediately with a safe error if Xvfb exits before readiness", { timeout: 3000 }, async t => {
  const bin = await mkdtemp(join(tmpdir(), "xvfb-exit-"))
  const savedPath = process.env.PATH
  t.after(async () => {
    process.env.PATH = savedPath
    await rm(bin, { recursive: true, force: true })
  })
  await Promise.all(Object.entries({
    xauth: "read -r line",
    Xvfb: "echo private-process-output >&2; exit 42",
    xdpyinfo: "exec /bin/sleep 10",
    "dbus-daemon": "exit 0",
  }).map(([name, body]) => writeFile(join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o700 })))
  process.env.PATH = bin
  await assert.rejects(Display.start(), { message: "Xvfb exited before the display was ready (exit code 42)." })
})

it("allows MCP discovery only inside the current turn and never starts a desktop for discovery", async t => {
  const app = Fastify()
  const computer = registerComputer(app)
  await app.listen({ port: 0, host: "localhost" })
  t.after(() => app.close())
  const first = new AbortController()
  const local = computer.begin(req, first.signal)!
  const turn = { ...req, computer: local }
  assert.deepEqual(turnMcpServers(turn), [])
  assert.deepEqual(turnMcpServers(turn, { mcpCapabilities: { http: true } }).map(s => s.name), ["computer"])
  assert.ok(!("computer" in RunnerTurnRequestSchema.parse(turn)), "a wire request cannot supply a local endpoint")
  const headers = { authorization: "Bearer " + local.token }
  const client = new Client({ name: "test-client", version: "1" })
  await client.connect(new StreamableHTTPClientTransport(new URL(local.url), { requestInit: { headers } }))
  assert.match(client.getInstructions() ?? "", /start_recording.*stop_recording.*Computer panel/)
  const tools = (await client.listTools()).tools
  assert.deepEqual(tools.map(t => t.name), ["browser", "desktop", "capture", "request_handoff"])
  assert.match(tools.find(t => t.name === "browser")?.description ?? "", /Work directly in the browser/)
  assert.match(tools.find(t => t.name === "request_handoff")?.description ?? "", /only the user can perform/)
  await client.close()
  assert.equal((await app.inject({ method: "GET", url: "/computer", headers })).statusCode, 403)
  const owner = { "x-moyai-computer": req.computerKey! }
  const state = await app.inject({ method: "GET", url: "/computer", headers: owner })
  assert.equal(state.json().running, false)
  const probe = () => app.inject({ method: "POST", url: "/computer/mcp", headers, payload: {} })
  first.abort()
  assert.equal((await probe()).statusCode, 403)
  await computer.end()
  const next = computer.begin({ ...req, runId: "second" }, new AbortController().signal)!
  assert.ok(next.token !== local.token)
  assert.equal((await probe()).statusCode, 403)
  await computer.end()
  assert.throws(() => computer.begin({ ...req, computerKey: randomUUID() }, first.signal), /binding changed/)
  await computer.reset()
  assert.equal((await app.inject({ method: "GET", url: "/computer", headers: owner })).statusCode, 403)
})

it("traces browser actions and exports only safe failure reasons", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  const app = Fastify()
  registerRunnerHttpTelemetry(app)
  const computer = registerComputer(app)
  const client = new Client({ name: "test-client", version: "1" })
  t.after(async () => {
    await client.close()
    await app.close()
    await provider.shutdown()
    trace.disable()
    context.disable()
  })

  const secrets = Array.from({ length: 5 }, () => randomUUID())
  const [header, cookie, token, env, value] = secrets
  let failure: unknown
  let presses = 0
  let clicks = 0
  let navigations = 0
  let navigationStatus = 200
  const fill = t.mock.fn(async () => {})
  let snapshots = 0
  let filledPassword = false
  let snapshotTimeouts = 0
  let snapshotFailure: Error | undefined
  const frame = { url: () => "https://example.com/login", isDetached: () => false, locator: () => ({ evaluateAll: async () => filledPassword }) }
  const page = {
    context: () => ({ pages: () => [page] }),
    bringToFront: async () => {},
    goto: async () => {
      navigations++
      if (failure) throw failure
      return { status: () => navigationStatus }
    },
    frames: () => [frame],
    title: async () => "Demo",
    ariaSnapshot: async () => {
      snapshots++
      if (snapshotFailure) throw snapshotFailure
      if (snapshotTimeouts > 0) {
        snapshotTimeouts--
        throw new errors.TimeoutError("snapshot failed")
      }
      return "- heading Demo"
    },
    keyboard: { press: async () => { presses++; throw failure } },
    getByRef: () => ({ click: async () => { clicks++; if (failure) throw failure },
      getAttribute: async () => "PASSWORD", elementHandle: async () => ({ ownerFrame: async () => frame, fill }) }),
  }
  const displayPage = t.mock.fn(async () => page)
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {}, page: displayPage }))
  const agent = t.mock.method(Computer.prototype, "agent")

  await app.listen({ port: 0, host: "localhost" })
  const local = computer.begin(req, new AbortController().signal)!
  const headers = { authorization: "Bearer " + local.token, cookie: "session=" + cookie, "x-private": header }
  await client.connect(new StreamableHTTPClientTransport(new URL(local.url), { requestInit: { headers } }))

  const call = async (action: string, args = {}) => {
    exporter.reset()
    const result = await client.callTool({ name: "browser", arguments: { action, ...args } })
    const spans = exporter.getFinishedSpans()
    const browser = spans.find(span => span.name === "moyai.runner.computer.browser")
    assert.ok(browser)
    assert.ok(spans.some(span => span.name === "POST /computer/mcp" && span.spanContext().spanId === browser.parentSpanId))
    const { "moyai.tool.error.type": _type, "moyai.tool.error.operation": _operation,
      "http.response.status_code": _status, "moyai.tool.error.reason": _reason,
      "moyai.tool.route": _route, "moyai.tool.outcome": _outcome, ...attributes } = browser.attributes
    assert.deepEqual(attributes, { "moyai.tool.name": "browser", "moyai.tool.action": action })
    return { result, browser }
  }

  const snapshot = await call("snapshot")
  assert.deepEqual(snapshot.result, { content: [{ type: "text", text: "Tabs: 1* Demo\n- heading Demo" }] })
  assert.deepEqual(snapshot.browser.status, { code: SpanStatusCode.OK })
  assert.deepEqual(snapshot.browser.events, [])

  await t.test("preserves desktop control guidance in the tool result but not the span", async () => {
    const recovery = "Control changed. Look at the current screen before acting: capture inspect or screenshot, browser snapshot, or desktop get_app_state."
    agent.mock.mockImplementationOnce(async () => {
      throw Object.assign(new Error(recovery), { statusCode: 409 })
    })
    const rejected = await call("click", { ref: "e1" })
    const message = "Desktop control unavailable."
    assert.deepEqual(rejected.result, { content: [{ type: "text", text: "Moyai tool error: computer.desktop_acquire_failed\n" + recovery +
      "\nBrowser failure: desktop.acquire (Error)" }], isError: true })
    assert.equal(rejected.browser.attributes["moyai.tool.error.operation"], "desktop.acquire")
    assert.deepEqual(rejected.browser.status, { code: SpanStatusCode.ERROR, message })
    assert.deepEqual(rejected.browser.events.map(event => event.attributes), [{ "exception.message": message }])
  })

  const missingRef = await call("click")
  const hint = "Use a ref from the current browser snapshot."
  const missingRefMessage = "Moyai tool error: computer.browser_action_failed\n" + hint +
    "\nBrowser failure: input.validate (BrowserActionError)"
  assert.deepEqual(missingRef.result, { content: [{ type: "text", text: missingRefMessage }], isError: true })
  assert.deepEqual(missingRef.browser.status, { code: SpanStatusCode.ERROR, message: hint })
  await t.test("rejects missing element refs before acquiring the desktop", async () => {
    for (const action of ["click", "fill", "select"]) {
      const agentCalls = agent.mock.callCount()
      const pageCalls = displayPage.mock.callCount()
      const rejected = await call(action)
      assert.equal(rejected.browser.attributes["moyai.tool.error.operation"], "input.validate")
      assert.equal(agent.mock.callCount(), agentCalls)
      assert.equal(displayPage.mock.callCount(), pageCalls)
      assert.deepEqual(rejected.result, { content: [{ type: "text", text: missingRefMessage }], isError: true })
    }
  })

  for (const [action, url, message, cause] of [
    ["navigate", "ftp://example.com", "Use an http:// or https:// web address (or about:blank).", "BrowserActionError"],
    ["navigate", "not a url", "Invalid browser URL. Use a full http:// or https:// web address (or about:blank).", "ERR_INVALID_URL"],
  ]) {
    await t.test(`rejects ${action} before acquiring the desktop: ${message}`, async () => {
      const agentCalls = agent.mock.callCount()
      const pageCalls = displayPage.mock.callCount()
      const rejected = await call(action, { url })
      assert.equal(rejected.browser.attributes["moyai.tool.error.operation"], "input.validate")
      assert.equal(agent.mock.callCount(), agentCalls)
      assert.equal(displayPage.mock.callCount(), pageCalls)
      assert.deepEqual(rejected.result, { content: [{ type: "text", text: "Moyai tool error: computer.browser_action_failed\n" + message +
        `\nBrowser failure: input.validate (${cause})` }], isError: true })
      assert.deepEqual(rejected.browser.status, { code: SpanStatusCode.ERROR, message })
      assert.deepEqual(rejected.browser.events.map(event => event.attributes), [{ "exception.message": message }])
    })
  }

  await t.test("returns a handoff without taking a snapshot of a filled password field", async () => {
    const before = snapshots
    filledPassword = true
    try {
      const guarded = await call("snapshot")
      assert.deepEqual(guarded.result, { content: [{ type: "text", text:
        "Sign-in is still open. Request a handoff and ask the user to finish or dismiss it.",
      }] })
      assert.equal(snapshots, before)
      assert.equal(guarded.browser.attributes["moyai.tool.outcome"], "handoff_required")
      assert.deepEqual(guarded.browser.status, { code: SpanStatusCode.OK })
      assert.deepEqual(guarded.browser.events, [])
    } finally {
      filledPassword = false
    }
  })

  for (const [action, args, message] of [
    ["new_tab", { url: `https://${value}@example.com` }, "Ask the user to sign in."],
    ["fill", { ref: "e1", value }, "Request a private sign-in."],
  ] as const) {
    await t.test(`reports ${action} as a private sign-in handoff rather than an error`, async () => {
      const agentCalls = agent.mock.callCount()
      const pageCalls = displayPage.mock.callCount()
      const guarded = await call(action, args)
      if (action === "new_tab") {
        assert.equal(agent.mock.callCount(), agentCalls)
        assert.equal(displayPage.mock.callCount(), pageCalls)
      }
      assert.equal(fill.mock.callCount(), 0)
      assert.deepEqual(guarded.result, { content: [{ type: "text", text: message }] })
      assert.deepEqual(guarded.browser.attributes, {
        "moyai.tool.name": "browser", "moyai.tool.action": action, "moyai.tool.outcome": "handoff_required",
      })
      assert.deepEqual(guarded.browser.status, { code: SpanStatusCode.OK })
      assert.deepEqual(guarded.browser.events, [])
    })
  }

  failure = new errors.TimeoutError([
    "x-private: " + header, "Cookie: session=" + cookie, "Authorization: Bearer " + token, "PRIVATE_ENV=" + env, value,
  ].join("\n"))
  const timeout = await call("press", { value })
  assert.equal(timeout.result.isError, true)
  assert.equal(presses, 1)
  assert.equal(timeout.browser.attributes["moyai.tool.error.type"], "TimeoutError")
  assert.equal(timeout.browser.attributes["moyai.tool.error.operation"], "keyboard.press")
  const reason = "Browser operation timed out."
  assert.deepEqual(timeout.browser.status, { code: SpanStatusCode.ERROR, message: reason })
  assert.deepEqual(timeout.browser.events.map(({ name, attributes }) => ({ name, attributes })), [
    { name: "exception", attributes: { "exception.message": reason } },
  ])
  const traceData = JSON.stringify(exporter.getFinishedSpans().map(({ attributes, events, status }) => ({ attributes, events, status })))
  for (const secret of [...secrets, local.token]) assert.ok(!traceData.includes(secret))
  assert.doesNotMatch(traceData, /x-private|Cookie:|Authorization:|PRIVATE_ENV/)

  await t.test("suggests a fresh snapshot after a locator click times out", async () => {
    const ref = "e123"
    failure = new errors.TimeoutError(`locator.click: timed out waiting for ${ref} at https://example.com/${value}`)
    const clicked = await call("click", { ref })
    const message = "Browser operation timed out waiting for the element. Take a fresh snapshot before retrying."
    assert.equal(clicks, 1)
    assert.equal(clicked.browser.attributes["moyai.tool.error.type"], "computer.browser_locator_timeout")
    assert.equal(clicked.browser.attributes["moyai.tool.error.operation"], "locator.click")
    assert.deepEqual(clicked.browser.status, { code: SpanStatusCode.ERROR, message })
    assert.deepEqual(clicked.browser.events.map(event => event.attributes), [{ "exception.message": message }])
    assert.deepEqual(clicked.result, { content: [{ type: "text", text: "Moyai tool error: computer.browser_locator_timeout\n" + message +
      "\nBrowser failure: locator.click (TimeoutError)" }], isError: true })
  })

  for (const [log, errorClass, hint] of [
    ["  - waiting for locator('aria-ref=e123')", "computer.browser_locator_not_found", /^No element on the active tab matches that ref\./],
    [`  - waiting for locator('aria-ref=e123')\n    - locator resolved to <button id="${value}">Go</button>\n  - attempting click action\n` +
      `      - <div id="${value}">…</div> intercepts pointer events`, "computer.browser_element_not_actionable", /Another element covers it/],
    [`  - waiting for locator('aria-ref=e123')\n    - locator resolved to <button disabled id="${value}">Go</button>\n      - element is not enabled`,
      "computer.browser_element_not_actionable", /It is disabled\./],
    [`  - waiting for locator('aria-ref=e123')\n    - locator resolved to <button id="${value}">Go</button>\n` +
      `      - <div id="${value}">…</div> intercepts pointer events\n    - retrying click action\n      - element is not enabled`,
      "computer.browser_element_not_actionable", /It is disabled\./],
    [`  - waiting for locator('aria-ref=e123')\n    - locator resolved to <a id="${value}">Go</a>\n` +
      `      - element is not visible\n    - retrying click action\n      - element is not stable`,
      "computer.browser_locator_timeout", /^Browser operation timed out waiting for the element\./],
    [`  - waiting for locator('aria-ref=e123')\n    - locator resolved to <a id="${value}">Go</a>\n      - element is not stable`,
      "computer.browser_locator_timeout", /^Browser operation timed out waiting for the element\./],
  ] as const) {
    await t.test(`names why a locator click timed out: ${errorClass} ${hint.source}`, async () => {
      failure = new errors.TimeoutError(`locator.click: Timeout 5000ms exceeded.\nCall log:\n${log}\n`)
      const { result, browser } = await call("click", { ref: "e123" })
      const resultText = Array.isArray(result.content) && result.content[0].type === "text" ? result.content[0].text : ""
      assert.equal(result.isError, true)
      assert.equal(readToolErrorClass("Computer · browser", resultText), errorClass)
      assert.match(resultText.split("\n")[1], hint)
      assert.equal(resultText.split("\n")[2], "Browser failure: locator.click (TimeoutError)")
      assert.equal(browser.attributes["moyai.tool.error.type"], errorClass)
      assert.equal(browser.status.code, SpanStatusCode.ERROR)
      assert.ok(!JSON.stringify([result, browser.status, browser.events]).includes(value))
    })
  }

  failure = undefined
  const unknown = await call("press")
  assert.equal(unknown.result.isError, true)
  assert.deepEqual(unknown.browser.status, { code: SpanStatusCode.ERROR, message: "Browser operation failed." })

  snapshotTimeouts = 1
  const retried = await call("snapshot")
  assert.deepEqual(retried.result, snapshot.result)
  assert.equal(snapshots, 3)
  assert.deepEqual(retried.browser.status, { code: SpanStatusCode.OK })

  const url = "https://example.test/private/" + value
  const navigation = await call("navigate", { url })
  assert.deepEqual(navigation.result, snapshot.result)
  assert.deepEqual(navigation.browser.status, { code: SpanStatusCode.OK })
  await t.test("retries browser reads after a transport failure but never clicks twice", async () => {
    const disconnected = Object.assign(new Error(url), { code: "ECONNRESET" })
    displayPage.mock.mockImplementationOnce(async () => { throw disconnected })
    assert.deepEqual((await call("snapshot")).result, snapshot.result)
    const beforeSnapshots = snapshots
    snapshotFailure = new TypeError("fetch failed", { cause: disconnected })
    try {
      const { result, browser } = await call("snapshot")
      assert.equal(snapshots, beforeSnapshots + 2)
      assert.equal(browser.attributes["moyai.tool.error.type"], "computer.browser_network_error")
      assert.equal(browser.attributes["moyai.tool.error.reason"], "ECONNRESET")
      assert.match(JSON.stringify(result), /computer\.browser_network_error/)
      assert.ok(!JSON.stringify([result, browser.status, browser.events]).includes(url))
    } finally {
      snapshotFailure = undefined
    }
    const beforeClicks = clicks
    failure = disconnected
    try {
      const { browser } = await call("click", { ref: "e123" })
      assert.equal(clicks, beforeClicks + 1)
      assert.equal(browser.attributes["moyai.tool.error.type"], "computer.browser_network_error")
    } finally {
      failure = undefined
    }
  })
  for (const [error, suffix, message, cause] of [
    [new errors.TimeoutError("page.goto: " + url), "timeout", "Browser operation timed out.", "TimeoutError"],
    [new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at " + url), "network_error",
      "Browser operation failed (net::ERR_NAME_NOT_RESOLVED).", "net::ERR_NAME_NOT_RESOLVED"],
    [new Error("page.goto: Unexpected response at " + url), "failed", "Browser operation failed.", "Error"],
  ] as const) {
    failure = error
    const { result, browser } = await call("navigate", { url })
    const errorClass = "computer.browser_navigation_" + suffix
    assert.deepEqual(result, {
      isError: true, content: [{ type: "text", text: "Moyai tool error: " + errorClass + "\n" + message +
        `\nBrowser failure: page.goto (${cause})` }],
    })
    assert.equal(browser.attributes["moyai.tool.error.type"], errorClass)
    assert.equal(browser.attributes["moyai.tool.error.operation"], "page.goto")
    assert.equal(browser.attributes["moyai.tool.error.reason"], cause)
    assert.equal(browser.attributes["moyai.tool.route"], "example.test")
    assert.deepEqual(browser.status, { code: SpanStatusCode.ERROR, message })
    assert.ok(!JSON.stringify([browser.attributes, browser.events, browser.status]).includes(url))
  }
  failure = undefined
  const beforeNavigation = navigations
  navigationStatus = 503
  const unavailable = await call("navigate", { url })
  assert.equal(unavailable.result.isError, true)
  assert.equal(navigations, beforeNavigation + 1)
  assert.equal(unavailable.browser.attributes["moyai.tool.error.type"], "computer.browser_navigation_network_error")
  assert.equal(unavailable.browser.attributes["http.response.status_code"], 503)
  assert.deepEqual(unavailable.browser.status, { code: SpanStatusCode.ERROR, message: "Browser network error (HTTP 503)." })
  navigationStatus = 200
  const screenshot = t.mock.method(Capture.prototype, "screenshot", async () => { throw new Error(value) })
  exporter.reset()
  assert.equal((await client.callTool({ name: "capture", arguments: { action: "inspect" } })).isError, true)
  const capture = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.computer.capture")
  assert.ok(capture)
  assert.deepEqual(capture.attributes, {
    "moyai.tool.name": "capture", "moyai.tool.action": "inspect", "moyai.tool.outcome": "failed",
    "moyai.tool.error.type": "Error",
  })
  assert.deepEqual(capture.status, { code: SpanStatusCode.ERROR })
  assert.deepEqual(capture.events, [])
  await t.test("retries capture inspection without replaying saved screenshots", async () => {
    let attempts = screenshot.mock.callCount()
    const disconnected = Object.assign(new Error(value), { code: "EPIPE" })
    screenshot.mock.mockImplementationOnce(async () => { throw disconnected })
    screenshot.mock.mockImplementationOnce(async () => ({ data: Buffer.from("image"), path: undefined }), attempts + 1)
    const inspect = await client.callTool({ name: "capture", arguments: { action: "inspect" } })
    assert.equal(inspect.isError, undefined)
    assert.equal(screenshot.mock.callCount(), attempts + 2)
    attempts = screenshot.mock.callCount()
    screenshot.mock.mockImplementationOnce(async () => { throw disconnected })
    const save = await client.callTool({ name: "capture", arguments: { action: "screenshot" } })
    assert.equal(save.isError, true)
    assert.match(JSON.stringify(save), /computer\.capture_network_error/)
    assert.equal(screenshot.mock.callCount(), attempts + 1)
  })

  for (const [error, suffix] of [
    [`strict mode violation: locator('#${value}') resolved to 2 elements:`, "locator_ambiguous"],
    ["Element is not attached to the DOM", "element_detached"],
    ["Element is outside of the viewport", "element_not_actionable"],
    ["Element is disabled", "element_not_actionable"],
    ["Element is obscured", "element_not_actionable"],
    ["Frame was detached", "frame_unavailable"],
    ["Execution context was destroyed, most likely because of a navigation", "frame_unavailable"],
    ["Target page, context or browser has been closed", "target_closed"],
    ["Unexpected failure", "action_failed"],
    [`Error: strict mode violation: locator('#${value}') resolved to 2 elements:`, "locator_ambiguous"],
    ["Error: Element is outside of the viewport", "element_not_actionable"],
    ["Error: Unexpected failure", "action_failed"],
  ]) {
    await t.test(`classifies locator failure as ${suffix}: ${error.split(":")[0]}`, async () => {
      failure = new Error(`locator.click: ${error}\nCall log: private selector #${value} at ${url}`)
      const { result, browser } = await call("click", { ref: "e123" })
      const errorClass = "computer.browser_" + suffix
      assert.ok(Array.isArray(result.content))
      const resultText = result.content[0].type === "text" ? result.content[0].text : undefined
      assert.equal(result.isError, true)
      assert.equal(readToolErrorClass("Computer · browser", resultText), errorClass)
      assert.equal(readToolErrorClass("mcp__computer__browser", resultText), errorClass)
      assert.equal(browser.attributes["moyai.tool.error.operation"], "locator.click")
      assert.equal(browser.attributes["moyai.tool.error.type"], suffix === "action_failed" ? "Error" : errorClass)
      assert.ok(!JSON.stringify([result, browser.status, browser.events]).includes(value))
    })
  }

  failure = undefined
  const completed = "The browser action completed, but the snapshot could not be refreshed. Take a fresh snapshot without replaying the action."
  for (const [error, suffix] of [
    [new errors.TimeoutError(url), "timeout"],
    [new Error(url), "failed"],
  ] as const) {
    await t.test(`reports a completed click separately from snapshot ${suffix}`, async () => {
      const before = clicks
      snapshotFailure = error
      try {
        const { result, browser } = await call("click", { ref: "e123" })
        const errorClass = "computer.browser_snapshot_" + suffix
        assert.equal(clicks, before + 1)
        assert.equal(browser.attributes["moyai.tool.error.operation"], "page.ariaSnapshot")
        assert.equal(browser.attributes["moyai.tool.error.type"], errorClass)
        assert.deepEqual(browser.status, { code: SpanStatusCode.ERROR, message: completed })
        const cause = suffix === "timeout" ? "TimeoutError" : "Error"
        assert.deepEqual(result, { isError: true, content: [{ type: "text", text: "Moyai tool error: " + errorClass + "\n" + completed +
          `\nBrowser failure: page.ariaSnapshot (${cause})` }] })
      } finally {
        snapshotFailure = undefined
      }
    })
  }
})

it("bounds concurrent frame password checks and never snapshots an unchecked page", async t => {
  const computer = new Computer()
  const server = computerMcp(computer, new AbortController().signal)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })

  let enter!: () => void
  let release!: (found: boolean) => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const hung = new Promise<boolean>(resolve => { release = resolve })
  const parsed = t.mock.fn(async () => {})
  let address = "about:blank"
  const frame = (check: () => Promise<boolean>, isDetached = () => false) => ({
    url: () => address, isDetached, locator: () => ({ evaluateAll: check }), waitForFunction: parsed,
  })
  let mainCheck = async () => false
  const main = frame(() => mainCheck())
  const checked = t.mock.fn(async () => false)
  let frames = [main, frame(() => { enter(); return hung }), frame(checked)]
  const title = t.mock.fn(async () => "Demo")
  const ariaSnapshot = t.mock.fn(async () => "- heading Demo")
  const page = {
    context: () => ({ pages: () => [page] }),
    frames: () => frames, mainFrame: () => main, title, ariaSnapshot,
    getByRef: () => ({ click: async () => {} }),
  }
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {}, page: async () => page }))
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const call = (action: string) => client.callTool({ name: "browser", arguments: { action, ref: "e1" } })
  const click = call("click")
  await entered
  try {
    t.mock.timers.tick(2_999)
    assert.equal(await Promise.race([click, new Promise<void>(resolve => setImmediate(resolve))]), undefined)
    t.mock.timers.tick(1)
    const result = await Promise.race([click, new Promise<void>(resolve => setImmediate(resolve))])
    assert.deepEqual(result, { isError: true, content: [{ type: "text", text:
      "Moyai tool error: computer.browser_snapshot_timeout\nThe browser action completed, but the snapshot could not be refreshed. Take a fresh snapshot without replaying the action.\nBrowser failure: locator.evaluateAll (PasswordCheckTimeoutError)",
    }] })
    assert.equal(checked.mock.callCount(), 1)
    assert.equal(title.mock.callCount(), 0)
    assert.equal(ariaSnapshot.mock.callCount(), 0)
  } finally {
    release(true)
    await click
  }

  const skipped = t.mock.fn(async () => true)
  let detached = false
  const detaching = frame(async () => { detached = true; throw new Error("Frame was detached") }, () => detached)
  frames = [main, frame(skipped, () => true), detaching]
  assert.deepEqual(await call("snapshot"), { content: [{ type: "text", text: "Tabs: 1* Demo\n- heading Demo" }] })
  assert.equal(skipped.mock.callCount(), 0)

  frames = [main, frame(async () => true)]
  assert.deepEqual(await call("click"), { content: [{ type: "text", text:
    "Sign-in is still open. Request a handoff and ask the user to finish or dismiss it.",
  }] })
  assert.equal(ariaSnapshot.mock.callCount(), 1)

  frames = [main, frame(async () => { throw new Error("Frame was detached") })]
  const refresh = await call("snapshot")
  assert.equal(refresh.isError, true)
  assert.match(JSON.stringify(refresh), /computer\.browser_frame_unavailable/)
  assert.equal(ariaSnapshot.mock.callCount(), 1)

  const replaceDuringCheck = (check: () => Promise<boolean>) => {
    const replacement = frame(check)
    let detached = false
    return frame(async () => {
      detached = true
      frames = [main, replacement]
      throw new Error("Frame was detached")
    }, () => detached)
  }
  const clearReplacement = t.mock.fn(async () => false)
  frames = [main, replaceDuringCheck(clearReplacement)]
  assert.deepEqual(await call("snapshot"), { content: [{ type: "text", text: "Tabs: 1* Demo\n- heading Demo" }] })
  assert.equal(clearReplacement.mock.callCount(), 1)

  const passwordInReplacement = t.mock.fn(async () => true)
  frames = [main, replaceDuringCheck(passwordInReplacement)]
  const signInRequired = { content: [{ type: "text", text:
    "Sign-in is still open. Request a handoff and ask the user to finish or dismiss it.",
  }] }
  assert.deepEqual(await call("snapshot"), signInRequired)
  assert.equal(passwordInReplacement.mock.callCount(), 1)

  let detachedWithPassword = false
  frames = [main, frame(async () => { detachedWithPassword = true; return true }, () => detachedWithPassword)]
  assert.deepEqual(await call("snapshot"), signInRequired)
  assert.equal(ariaSnapshot.mock.callCount(), 2)

  // A page that redirects as it loads destroys the main frame's context mid-check.
  const redirectThen = (found: boolean) => {
    const check = t.mock.fn(async () => {
      if (check.mock.callCount() === 0) throw new Error("locator.evaluateAll: Execution context was destroyed, most likely because of a navigation")
      return found
    })
    mainCheck = check
    return check
  }
  frames = [main]
  const redirected = redirectThen(false)
  assert.deepEqual(await call("snapshot"), { content: [{ type: "text", text: "Tabs: 1* Demo\n- heading Demo" }] })
  assert.equal(redirected.mock.callCount(), 2)
  assert.equal(parsed.mock.callCount(), 1)
  assert.equal(ariaSnapshot.mock.callCount(), 3)

  redirectThen(true)
  assert.deepEqual(await call("snapshot"), signInRequired)
  assert.equal(ariaSnapshot.mock.callCount(), 3)

  // A subframe that navigates mid-check is checked again too.
  mainCheck = async () => false
  const subframe = t.mock.fn(async () => {
    if (subframe.mock.callCount() === 0) throw new Error("locator.evaluateAll: Execution context was destroyed, most likely because of a navigation")
    return true
  })
  frames = [main, frame(subframe)]
  assert.deepEqual(await call("snapshot"), signInRequired)
  assert.equal(subframe.mock.callCount(), 2)
  frames = [main]

  // An answer for one sandbox site does not carry over when the page lands on another.
  address = "http://localhost:3000/"
  const moved = t.mock.fn(async () => {
    address = "http://localhost:4000/"
    return moved.mock.callCount() === 0 ? false : true
  })
  mainCheck = moved
  const waits = parsed.mock.callCount()
  assert.deepEqual(await call("snapshot"), signInRequired)
  assert.equal(moved.mock.callCount(), 2)
  assert.equal(parsed.mock.callCount(), waits + 1)
  assert.equal(ariaSnapshot.mock.callCount(), 3)
})

it("returns the page a stalled visibility probe was asked about instead of waiting on it", { timeout: 10_000 }, async () => {
  const hidden = { evaluate: async () => false }
  const stalled = { evaluate: () => new Promise<boolean>(() => {}) }
  const visible = { evaluate: async () => true }
  const page = (pages: unknown[]) => Display.prototype.page.call({ browser: { pages: () => pages, newPage: async () => "new" } })
  const started = Date.now()
  // A hung renderer used to hold display.page until the 25s browser deadline.
  assert.equal(await page([hidden, stalled]), stalled)
  assert.ok(Date.now() - started < 5000)
  assert.equal(await page([stalled, visible]), visible)
  assert.equal(await page([hidden, visible]), visible)
  assert.equal(await page([hidden]), hidden)
  assert.equal(await page([]), "new")
})

it("classes desktop rejections and lets OCU take the screenshot that x/y actions need", async t => {
  const computer = new Computer()
  const reply = { text: "", isError: true }
  const native = t.mock.fn(async (_name: string, _args: Record<string, unknown>) => ({
    isError: reply.isError, content: [{ type: "text", text: reply.text }, { type: "image", data: "AAAA", mimeType: "image/png" }],
  }))
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {}, native }))
  const server = computerMcp(computer, new AbortController().signal)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })
  const desktop = (args: Record<string, unknown>) => client.callTool({ name: "desktop", arguments: args })

  // Replies captured from open-computer-use 1.1.7.
  for (const [text, errorClass] of [
    ['appNotFound("chromium")', "computer.desktop_app_unavailable"],
    ["chromium is running (pid 1130) but not on the accessibility bus: one that started a moment ago may still be joining", "computer.desktop_app_unavailable"],
    ["No app state is available for mousepad. Run get_app_state before action tools.", "computer.desktop_state_required"],
    ['unknown element_index "9999"', "computer.desktop_state_required"],
    ["Screenshot omitted by include_screenshot=false; request a screenshot before screenshot-coordinate actions.", "computer.desktop_state_required"],
    ["Missing required argument: app", "computer.desktop_invalid_arguments"],
    ["Something else broke", "computer.desktop_action_failed"],
  ]) {
    reply.text = text
    const result = await desktop({ action: "get_app_state", app: "mousepad" })
    assert.ok(Array.isArray(result.content))
    assert.equal(result.isError, true)
    assert.equal(readToolErrorClass("Computer · desktop", result.content[0].type === "text" ? result.content[0].text : ""), errorClass)
    // The model still reads OCU's own words, and never an implicit screenshot.
    assert.deepEqual(result.content.slice(1), [{ type: "text", text }])
  }

  Object.assign(reply, { text: "App=mousepad", isError: false })
  assert.deepEqual(await desktop({ action: "get_app_state", app: "mousepad" }), { content: [{ type: "text", text: "App=mousepad" }], isError: false })
  assert.deepEqual(native.mock.calls.at(-1)?.arguments, ["get_app_state", { app: "mousepad", include_screenshot: true }])
  await desktop({ action: "click", app: "mousepad", x: 19, y: 12 })
  assert.deepEqual(native.mock.calls.at(-1)?.arguments, ["click", { app: "mousepad", x: 19, y: 12 }])
})

it("reports a cancelled handoff as a tool failure without suggesting a retry", async t => {
  const computer = new Computer()
  t.mock.method(computer, "request", async () => "cancelled")
  const server = computerMcp(computer, new AbortController().signal)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })

  const result = await client.callTool({ name: "request_handoff", arguments: {} })
  assert.deepEqual(result, {
    isError: true,
    content: [{ type: "text", text: "Moyai tool error: computer.cancelled\nThe user cancelled. Do not assume success or repeat the action." }],
  })
})

it("preserves safe recording guidance without exposing unexpected capture errors", async t => {
  const computer = new Computer()
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {} }))
  const server = computerMcp(computer, new AbortController().signal)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })

  const capture = (action: string) => client.callTool({ name: "capture", arguments: { action } })
  const failure = (text: string) => ({
    isError: true, content: [{ type: "text", text: "Moyai tool error: computer.capture_failed\n" + text }],
  })
  assert.deepEqual(await capture("stop_recording"), failure("No recording in progress"))
  const dir = await mkdtemp(join(tmpdir(), "moyai-recording-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const part = await new CaptureFiles(dir).prepare("recording")
  const partial = "Recording stopped during startup. Saved a partial clip in Computer."
  let error: Error = new RecordingError("Already recording")
  t.mock.method(Capture.prototype, "start", async () => { throw error })
  assert.deepEqual(await capture("start_recording"), failure("Already recording"))
  error = new RecordingError(partial, part)
  assert.deepEqual(await capture("start_recording"), failure(partial + " Saved in the sandbox at " + part.path))
  error = new Error(partial + " Saved in the sandbox at " + randomUUID())
  assert.deepEqual(await capture("start_recording"), failure("Could not capture the desktop."))
})

it("distinguishes pending handoff, inspect-first, and closed desktop failures", { timeout: 5000 }, async t => {
  const computer = new Computer()
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {} }))
  const signal = new AbortController().signal
  const server = computerMcp(computer, signal)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })

  const handoff = computer.request("Finish the private step", false, signal)
  const desktop = () => client.callTool({ name: "desktop", arguments: { action: "open_editor" } })
  const pending = await desktop()
  const request = (await computer.state()).request
  assert.ok(request)
  await computer.action({ action: "confirm", requestId: request.id, clientId: "viewer" })
  assert.equal(await handoff, "confirmed")
  const inspect = await desktop()
  await computer.close()
  const closed = await desktop()
  for (const [result, reason] of [
    [pending, "computer.handoff_pending\nA handoff is still waiting on the user, so the computer is unavailable until they finish or dismiss it in Moyai. Retrying will not change that. If your own request_handoff call is still running, wait for its result. Otherwise tell the user what is needed and continue without the computer."],
    [inspect, "computer.desktop_observation_required\nControl changed. Look at the current screen before acting: capture inspect or screenshot, browser snapshot, or desktop get_app_state."],
    [closed, "computer.desktop_closed\nThe desktop is no longer available."],
  ] as const) {
    assert.deepEqual(result, { isError: true, content: [{ type: "text", text: "Moyai tool error: " + reason }] })
  }
})

it("accepts a saved screenshot as the look at the screen after control changes", { timeout: 5000 }, async t => {
  const computer = new Computer()
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {} }))
  t.mock.method(Capture.prototype, "screenshot", async () => ({ data: Buffer.from("screen"), path: "/tmp/screen.png" }))
  const signal = new AbortController().signal
  const server = computerMcp(computer, signal)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })
  const call = async (name: string, action: string) => JSON.stringify(await client.callTool({ name, arguments: { action } }))
  const required = /computer\.desktop_observation_required/

  for (const look of ["screenshot", "inspect"]) {
    const handoff = computer.request("Finish the private step", false, signal)
    assert.match(await call("desktop", "open_editor"), /computer\.handoff_pending/)
    const request = (await computer.state()).request
    assert.ok(request)
    await computer.action({ action: "confirm", requestId: request.id, clientId: "viewer" })
    assert.equal(await handoff, "confirmed")
    assert.match(await call("desktop", "open_editor"), required)
    assert.match(await call("capture", "start_recording"), required)
    assert.doesNotMatch(await call("capture", look), /isError/)
    assert.doesNotMatch(await call("desktop", "open_editor"), required)
  }
})

it("clears an expired or MCP-cancelled handoff and allows a browser snapshot", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  const computer = new Computer()
  const turn = new AbortController()
  const server = computerMcp(computer, turn.signal)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => {
    await client.close()
    await server.close()
    await computer.close()
    await provider.shutdown()
    trace.disable()
    context.disable()
  })
  const page = {
    context: () => ({ pages: () => [page] }),
    frames: () => [],
    title: async () => "Demo",
    ariaSnapshot: async () => "- heading Demo",
  }
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {}, page: async () => page }))
  const reason = randomUUID()
  const handoff = (signal?: AbortSignal) => client.callTool({
    name: "request_handoff", arguments: { reason },
  }, undefined, { signal, timeout: 300_000 })
  const snapshot = async () => {
    const result = await client.callTool({ name: "browser", arguments: { action: "snapshot" } })
    assert.deepEqual(result, { content: [{ type: "text", text: "Tabs: 1* Demo\n- heading Demo" }] })
  }

  const previous = process.env.MOYAI_HANDOFF_TIMEOUT_MS
  delete process.env.MOYAI_HANDOFF_TIMEOUT_MS
  t.after(() => {
    if (previous === undefined) delete process.env.MOYAI_HANDOFF_TIMEOUT_MS
    else process.env.MOYAI_HANDOFF_TIMEOUT_MS = previous
  })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const endPause = t.mock.method(Capture.prototype, "endPause", async () => { throw new Error(reason) })
  const expired = handoff()
  await new Promise<void>(resolve => setImmediate(resolve))
  const request = (await computer.state()).request
  assert.ok(request)
  t.mock.timers.tick(239_999)
  assert.deepEqual((await computer.state()).request, request)
  t.mock.timers.tick(1)
  assert.deepEqual(await expired, {
    content: [{ type: "text", text: "The handoff timed out. Desktop control returned. Inspect the screen before acting." }],
  })
  assert.equal((await computer.state()).request, null)
  assert.deepEqual(endPause.mock.calls.map(call => call.arguments), [["stop"]])
  assert.equal((await client.callTool({ name: "browser", arguments: { action: "press" } })).isError, true)
  await snapshot()

  const controller = new AbortController()
  const interrupted = handoff(controller.signal)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok((await computer.state()).request)
  controller.abort(new Error("Test MCP cancellation"))
  await assert.rejects(interrupted, /Test MCP cancellation/)
  assert.equal(turn.signal.aborted, false)
  await snapshot()
  assert.equal((await computer.state()).request, null)
  assert.deepEqual(endPause.mock.calls.map(call => call.arguments), [["stop"], ["stop"]])

  const spans = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.computer.handoff")
  assert.deepEqual(spans.map(span => span.attributes), ["timed_out", "cancelled"].map(outcome => ({
    "moyai.tool.name": "request_handoff", "moyai.tool.action": "request_handoff", "moyai.tool.outcome": outcome,
  })))
  assert.ok(spans.every(span => span.status.code === SpanStatusCode.OK && !span.events.length))
})

it("keeps a private handoff protected after the tool stops waiting", async t => {
  const computer = new Computer()
  const server = computerMcp(computer, new AbortController().signal)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {} }))
  const screenshot = t.mock.method(Capture.prototype, "screenshot", async () => ({ data: Buffer.from("screen") }))
  const endPause = t.mock.method(Capture.prototype, "endPause", async () => {})
  const previous = process.env.MOYAI_HANDOFF_TIMEOUT_MS
  process.env.MOYAI_HANDOFF_TIMEOUT_MS = "1000"
  t.after(() => {
    if (previous === undefined) delete process.env.MOYAI_HANDOFF_TIMEOUT_MS
    else process.env.MOYAI_HANDOFF_TIMEOUT_MS = previous
  })
  t.mock.timers.enable({ apis: ["setTimeout"] })

  const inspect = () => client.callTool({ name: "capture", arguments: { action: "inspect" } })
  for (const outcome of ["timed_out", "cancelled"] as const) {
    const controller = new AbortController()
    const handoff = client.callTool({ name: "request_handoff", arguments: { signIn: true } },
      undefined, { signal: controller.signal })
    await new Promise<void>(resolve => setImmediate(resolve))
    const request = (await computer.state()).request
    assert.ok(request?.signIn)
    if (outcome === "timed_out") {
      t.mock.timers.tick(1000)
      assert.deepEqual(await handoff, {
        content: [{ type: "text", text: "The handoff timed out. Private sign-in is still active, so the computer is unavailable until the user finishes or dismisses it in Moyai. Do not poll the screen or request another handoff. Tell the user what is needed, then continue without the computer or end the turn." }],
      })
    } else {
      controller.abort(new Error("Test MCP cancellation"))
      await assert.rejects(handoff, /Test MCP cancellation/)
    }
    assert.deepEqual(await inspect(), {
      isError: true,
      content: [{ type: "text", text: "Moyai tool error: computer.handoff_pending\nA handoff is still waiting on the user, so the computer is unavailable until they finish or dismiss it in Moyai. Retrying will not change that. If your own request_handoff call is still running, wait for its result. Otherwise tell the user what is needed and continue without the computer." }],
    })
    assert.deepEqual((await computer.state()).request, request)
    assert.equal(screenshot.mock.callCount(), outcome === "timed_out" ? 0 : 1)
    assert.equal(endPause.mock.callCount(), outcome === "timed_out" ? 0 : 1)

    await computer.action({ action: outcome === "timed_out" ? "confirm" : "cancel", requestId: request.id, clientId: "viewer" })
    assert.equal((await computer.state()).request, null)
    assert.equal((await inspect()).isError, undefined)
  }
  assert.deepEqual(endPause.mock.calls.map(call => call.arguments), [["resume"], ["stop"]])
  assert.equal(screenshot.mock.callCount(), 2)
})

// A page with one password field, reached through the same Playwright calls as a real one.
function loginPage(t: TestContext) {
  const login = { url: "http://localhost:4000/login", typed: "" }
  const frame = { url: () => login.url, isDetached: () => false, locator: () => ({
    evaluateAll: async (check: (fields: { value: string }[], approved: readonly string[]) => boolean, approved: readonly string[]) =>
      check([{ value: login.typed }], approved),
  }) }
  const field = { ownerFrame: async () => frame, fill: async (value: string) => { login.typed = value } }
  const page = {
    context: () => ({ pages: () => [page] }), frames: () => [frame], mainFrame: () => frame, title: async () => "Demo",
    ariaSnapshot: async () => "- heading Demo",
    getByRef: () => ({ getAttribute: async () => "password", elementHandle: async () => field }),
  }
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {}, page: async () => page }))
  return login
}

it("types a password only on a sandbox site and only after a person approves that value", async t => {
  const computer = new Computer()
  const asked: string[][] = []
  let answer: "approved" | "denied" | "expired" = "denied"
  const secrets = new Set<string>()
  const server = computerMcp(computer, new AbortController().signal, {
    isSecret: password => secrets.has(password),
    async ask(...[site, password]) {
      // The desktop stays free while a person decides.
      assert.equal(computer.busy, false)
      asked.push([site, password])
      return answer
    },
  })
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })
  const login = loginPage(t)
  const fill = async (value: string) => {
    const { content, isError } = await client.callTool({ name: "browser", arguments: { action: "fill", ref: "e1", value } })
    return { text: (content as { text: string }[])[0].text, isError }
  }

  for (const [outcome, message, isError] of [
    ["denied", /did not approve this password/, true],
    ["expired", /Nobody answered/, undefined],
  ] as const) {
    answer = outcome
    const refused = await fill("fake-1")
    assert.match(refused.text, message)
    assert.equal(refused.isError, isError)
    assert.equal(login.typed, "")
  }
  answer = "approved"
  asked.length = 0
  assert.match((await fill("fake-1")).text, /heading Demo/)
  assert.equal(login.typed, "fake-1")
  assert.match((await fill("fake-1")).text, /heading Demo/)
  assert.deepEqual(asked, [["http://localhost:4000", "fake-1"]], "the same password on the same site is asked once")

  // The approval lasts across turns, so the value can become a saved secret after it.
  const look = async () => {
    const { content } = await client.callTool({ name: "browser", arguments: { action: "snapshot" } })
    return (content as { text: string }[])[0].text
  }
  assert.match(await look(), /heading Demo/)
  secrets.add("fake-1")
  assert.match(await look(), /Sign-in is still open/, "a page still holding that value is hidden too")
  login.typed = ""
  assert.match((await fill("fake-1")).text, /matches a saved secret.*Request a private sign-in/)
  assert.equal(login.typed, "")
  secrets.clear()

  // Another value, or the same value on another site, is a new question.
  await fill("fake-2")
  login.url = "http://127.0.0.1:5000/"
  await fill("fake-1")
  assert.deepEqual(asked.slice(1), [["http://localhost:4000", "fake-2"], ["http://127.0.0.1:5000", "fake-1"]])

  // A password someone typed by hand still hides the page.
  login.typed = "typed-by-hand"
  assert.match(await look(), /Sign-in is still open/)

  login.typed = ""
  asked.length = 0
  for (login.url of ["https://example.com/", "http://localhost.example.com/", "http://127.0.0.1.example.com/", "http://localhost@example.com/",
    "http://10.0.0.5/", "about:srcdoc", "file:///login.html", ""]) {
    assert.equal((await fill("fake-1")).text, "Request a private sign-in.", login.url)
    assert.equal(login.typed, "")
  }
  login.url = "http://localhost:4000/"
  assert.equal((await fill("")).text, "Request a private sign-in.")
  assert.deepEqual(asked, [])
})

it("takes the answer to a test password only from the control plane and never asks about a saved secret", async t => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-test-password-"))
  const app = createRunnerApp({ workspaceDir, computer: true })
  t.after(async () => { await app.close(); await rm(workspaceDir, { recursive: true, force: true }) })
  const login = loginPage(t)
  t.mock.method(AcpBridge.prototype, "runTurn", async (...[turn, , , emit]: Parameters<AcpBridge["runTurn"]>) => {
    const client = new Client({ name: "test-client", version: "1" })
    await client.connect(new StreamableHTTPClientTransport(new URL(turn.computer!.url), {
      requestInit: { headers: { authorization: "Bearer " + turn.computer!.token } },
    }))
    const { content } = await client.callTool({ name: "browser", arguments: { action: "fill", ref: "e1", value: turn.prompt } })
    await client.close()
    emit({ type: "complete", text: (content as { text: string }[])[0].text })
  })
  const base = await app.listen({ port: 0, host: "127.0.0.1" })
  const statuses: number[] = []
  const run = async (runId: string, prompt: string, env?: Record<string, string>) => {
    const response = await fetch(base + "/turns", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...req, runId, prompt, ...(env && { env }) }),
      signal: AbortSignal.timeout(10_000),
    })
    const events: RunnerStreamEvent[] = []
    let buffer = ""
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split("\n")
      buffer = lines.pop()!
      for (const line of lines.filter(Boolean)) {
        const event = JSON.parse(line) as RunnerStreamEvent
        events.push(event)
        if (event.type !== "approval_request") continue
        for (const key of [undefined, "guess", req.computerKey]) {
          assert.equal(login.typed, "")
          const { statusCode } = await app.inject({ method: "POST", url: `/approvals/${event.approvalId}/decide`,
            headers: key ? { "x-moyai-computer": key } : {}, payload: { approved: true } })
          statuses.push(statusCode)
        }
      }
    }
    return events
  }
  const asked = await run("fake", "made-up")
  assert.deepEqual(statuses, [403, 403, 200])
  assert.equal(login.typed, "made-up")
  const request = asked.find(event => event.type === "approval_request")
  assert.equal(request?.toolName, TEST_PASSWORD_TOOL)
  assert.match(request!.summary, /"made-up".*http:\/\/localhost:4000\./)

  // Built here so no credential-shaped value sits in the file.
  const inUrl = "@" + randomUUID(), inJson = '"' + randomUUID()
  const database = Object.assign(new URL("postgres://db.example.test/app"), { username: "app", password: inUrl })
  login.typed = ""
  const reused = await run("reused", "made-up", { SERVICE_PASSWORD: "made-up" })
  assert.match((reused.at(-1) as { text: string }).text, /matches a saved secret/, "an earlier approval never outranks a secret saved since")
  assert.equal(login.typed, "")

  const env = { DATABASE_URL: database.href, SERVICE_CREDENTIAL: JSON.stringify({ password: inJson }) }
  for (const [index, secret] of [req.gatewayApiKey!, inUrl, database.password, inJson].entries()) {
    login.typed = ""
    const refused = await run("secret-" + index, secret, env)
    assert.ok(!refused.some(event => event.type === "approval_request"), secret)
    assert.match((refused.at(-1) as { text: string }).text, /matches a saved secret/)
    assert.equal(login.typed, "")
  }
  // A short made-up value that happens to appear inside a secret can still be approved.
  assert.ok((await run("short", "app", env)).some(event => event.type === "approval_request"))
  assert.equal(login.typed, "app")
})

it("bounds a stalled browser call without running a late fill or releasing desktop control early", async t => {
  const computer = new Computer()
  const server = computerMcp(computer, new AbortController().signal)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })

  let enter!: () => void
  let release!: (value: string) => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const attribute = new Promise<string>(resolve => { release = resolve })
  let fills = 0
  const page = {
    context: () => ({ pages: () => [page] }),
    frames: () => [],
    title: async () => "Demo",
    ariaSnapshot: async () => "- heading Demo",
    getByRef: () => ({
      getAttribute: () => { enter(); return attribute },
      fill: async () => { fills++ },
    }),
  }
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {}, page: async () => page }))
  t.mock.timers.enable({ apis: ["setTimeout"] })

  const fill = client.callTool({ name: "browser", arguments: { action: "fill", ref: "e1" } })
  await entered
  try {
    t.mock.timers.tick(25_000)
    const result = await Promise.race([fill, new Promise<void>(resolve => setImmediate(resolve))])
    assert.deepEqual(result, { content: [{ type: "text", text: "Moyai tool error: computer.browser_timeout\nBrowser operation timed out." +
      "\nBrowser failure: locator.getAttribute (BrowserDeadlineError)" }], isError: true })
    assert.equal(computer.busy, true)
  } finally {
    release("text")
    await fill
  }
  const next = await client.callTool({ name: "browser", arguments: { action: "snapshot" } })
  assert.equal(next.isError, undefined)
  assert.equal(fills, 0)
})

it("bounds switch_tab when Playwright bringToFront stalls", async t => {
  const computer = new Computer()
  const server = computerMcp(computer, new AbortController().signal)
  const client = new Client({ name: "test-client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close(); await computer.close() })

  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const foreground = new Promise<void>(resolve => { release = resolve })
  let tabSnapshots = 0
  const view = { frames: () => [], title: async () => "Demo", ariaSnapshot: async () => "- heading Demo" }
  const tab = {
    ...view,
    bringToFront: () => { enter(); return foreground },
    ariaSnapshot: async () => { tabSnapshots++; return "- heading Second tab" },
  }
  const page = { ...view, context: () => ({ pages: () => [page, tab] }) }
  t.mock.method(Display, "start", async () => ({ dir: tmpdir(), close: async () => {}, page: async () => page }))
  t.mock.timers.enable({ apis: ["setTimeout"] })

  const switched = client.callTool({ name: "browser", arguments: { action: "switch_tab", tab: 2 } })
  await entered
  try {
    t.mock.timers.tick(25_000)
    const result = await Promise.race([switched, new Promise<void>(resolve => setImmediate(resolve))])
    assert.deepEqual(result, { content: [{ type: "text", text: "Moyai tool error: computer.browser_timeout\nBrowser operation timed out." +
      "\nBrowser failure: page.bringToFront (BrowserDeadlineError)" }], isError: true })
    assert.equal(computer.busy, true)
  } finally {
    release()
    await switched
  }
  const next = await client.callTool({ name: "browser", arguments: { action: "snapshot" } })
  assert.equal(next.isError, undefined)
  assert.equal(tabSnapshots, 0)
})

it("only a turn with computer access can attach a published desktop capture", async t => {
  const dir = await mkdtemp(join(tmpdir(), "desktop-attachment-"))
  const app = Fastify()
  const desktop = registerComputer(app)
  await app.listen({ port: 0 })
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  t.mock.method(Display, "start", async () => ({ dir, close: async () => {} }))
  let path = ""
  t.mock.method(Capture.prototype, "screenshot", async function (this: Capture) {
    const data = Buffer.from("captured")
    path = await this.files.save("screenshot", file => writeFile(file, data))
    return { data, path }
  })
  const first = desktop.begin(req, new AbortController().signal)!
  const capture = await app.inject({ method: "POST", url: "/computer", headers: { "x-moyai-computer": req.computerKey! },
    payload: { action: "screenshot" } })
  assert.equal(capture.statusCode, 200)
  await desktop.end()
  assert.equal(desktop.begin({ ...req, runId: "second", computerKey: undefined }, new AbortController().signal), undefined)
  const probe = await app.inject({ method: "POST", url: "/computer/mcp",
    headers: { authorization: "Bearer " + first.token }, payload: {} })
  assert.equal(probe.statusCode, 403)
  const attach = () => openAttachment(join(dir, "workspace"), path, desktop.readCapture)
  await assert.rejects(attach)
  const next = new AbortController()
  assert.ok(desktop.begin({ ...req, runId: "third" }, next.signal))
  const file = await attach()
  try { assert.equal(await file.handle.readFile("utf8"), "captured") }
  finally { await file.handle.close() }
  next.abort()
  await assert.rejects(attach)
  await desktop.end()
  await desktop.reset()
  assert.ok(desktop.begin({ ...req, runId: "fresh" }, new AbortController().signal))
  await assert.rejects(attach)
  await desktop.end()
})

it("keeps benchmark captures until removed and never serves a replacement symlink", async t => {
  const dir = await mkdtemp(join(tmpdir(), "captures-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = new CaptureFiles(dir)
  const paths = []
  for (let i = 0; i < 100; i++) {
    paths.push(await files.save("screenshot", path => writeFile(path, String(i))))
  }
  const saved = await files.list()
  assert.equal(saved.length, 100)
  assert.equal(await readFile(paths[0], "utf8"), "0")
  await rm(paths[0])
  await rm(paths[1])
  await symlink(paths[2], paths[1])
  assert.equal(await files.read(saved[0].id), undefined)
  assert.equal(await files.read(saved[1].id), undefined)
  assert.deepEqual(await files.list(), saved.slice(2))
})

it("cleans partial captures after a write failure without losing earlier work", async t => {
  const dir = await mkdtemp(join(tmpdir(), "captures-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = new CaptureFiles(dir)
  await files.save("screenshot", path => writeFile(path, "saved"))
  const before = await readdir(dir)
  await assert.rejects(files.save("screenshot", async path => {
    await writeFile(path, "partial")
    throw new Error("Disk full")
  }), /Disk full/)
  assert.deepEqual(await readdir(dir), before)
  assert.equal((await files.list()).length, 1)
})

it("finishes an unrelated turn while the desktop is still starting", async t => {
  const computer = new Computer()
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  t.mock.method(Display, "start", async () => {
    await pending
    throw new Error("Display unavailable")
  })
  const opening = assert.rejects(computer.action({ action: "open" }), /Display unavailable/)
  const done = computer.finishTurn().then(() => true)
  const immediate = await Promise.race([done, new Promise(resolve => setImmediate(resolve, false))])
  release()
  await opening
  assert.equal(immediate, true)
  assert.equal(computer.busy, false)
})

it("reports a recording failure without replacing the adapter result", async t => {
  const app = createRunnerApp({ computer: true })
  await app.listen({ port: 0, host: "localhost" })
  t.after(() => app.close())
  t.mock.method(Computer.prototype, "finishTurn", async () => { throw new Error("encoder failed") })
  const results: RunnerStreamEvent[] = [{ type: "complete", text: "Done" }, { type: "error", message: "Agent error" }]
  t.mock.method(AcpBridge.prototype, "runTurn", async (...[turn, , , emit]: Parameters<AcpBridge["runTurn"]>) => {
    emit(results.find(result => result.type === turn.runId)!)
  })
  for (const result of results) {
    const response = await app.inject({ method: "POST", url: "/turns", payload: { ...req, runId: result.type } })
    const events = response.body.trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(events.at(-1), result)
    assert.equal(events[0].type, "status")
    assert.match(events[0].message, /recording/)
  }
})

it("removes raw screen data and keyboard input from ACP events but preserves other tools", () => {
  const events: RunnerStreamEvent[] = []
  const emit = computerEvents(e => events.push(e))
  const input = { action: "fill", value: "private example" }
  emit({ type: "tool_call", callId: "1", name: "computer: browser", input })
  emit({ type: "tool_call", callId: "2", name: "Guardian Review", input: { action: { server: "computer", input } } })
  emit({ type: "tool_result", callId: "2", output: "private review", isError: false })
  emit({ type: "tool_result", callId: "1", output: "private screen", isError: false })
  emit({ type: "approval_request", approvalId: "3", toolName: "mcp__computer__desktop", input, summary: "edit" })
  emit({ type: "tool_call", callId: "5", name: "computer_browser", input })
  emit({ type: "tool_result", callId: "5", output: "private browser content", isError: false })
  const other = { type: "tool_result", callId: "4", output: "lint passed", isError: false } as const
  emit(other)
  assert.equal(events.length, 8)
  assert.ok(!JSON.stringify(events).includes("private"))
  assert.deepEqual(events.at(-1), other)
})
